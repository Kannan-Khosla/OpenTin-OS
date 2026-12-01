import { createHash } from 'node:crypto';
import { fail } from './ledger.mjs';

const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);

// Sale operations are serialized by StoreLedger; persist each command before sending it.
export async function initializeInventoryCheckout(db) {
  await db.exec('CREATE TABLE IF NOT EXISTS inventory_checkout_commands(sale_id TEXT NOT NULL,phase TEXT NOT NULL,actor_id TEXT NOT NULL,body_json TEXT NOT NULL,proof_json TEXT,PRIMARY KEY(sale_id,phase))');
}

export async function createInventoryCheckout({ database: db, merchant, clientForActor, catalogueActorId }) {
  await initializeInventoryCheckout(db);
  const read = (id, phase) => db.prepare('SELECT * FROM inventory_checkout_commands WHERE sale_id=? AND phase=?').get(id, phase);
  async function saved(id, phase, actorId, build) {
    const prior = await read(id, phase);
    if (prior) return { actorId: prior.actor_id, body: JSON.parse(prior.body_json), proof: prior.proof_json && JSON.parse(prior.proof_json) };
    const body = await build();
    await db.prepare('INSERT INTO inventory_checkout_commands(sale_id,phase,actor_id,body_json) VALUES(?,?,?,?) ON CONFLICT(sale_id,phase) DO NOTHING').run(id, phase, actorId, canonical(body));
    return saved(id, phase, actorId, build);
  }
  async function send(id, phase, actorId, build, method) {
    const command = await saved(id, phase, actorId, build);
    if (command.proof) return command;
    const proof = await clientForActor(command.actorId)[method](command.body);
    await db.prepare('UPDATE inventory_checkout_commands SET proof_json=? WHERE sale_id=? AND phase=?').run(JSON.stringify(proof), id, phase);
    return { ...command, proof };
  }
  async function createSale(request, { actorId } = {}) {
    const intent = await saved(request.saleId, 'intent', actorId, () => request);
    if (canonical(intent.body) !== canonical(request)) fail('This request already belongs to different sale details.', 409);
    if (!intent.actorId) fail('A signed-in staff member is required for this sale.', 403);
    const reservation = await send(request.saleId, 'reserve', intent.actorId, async () => {
      const snapshot = await clientForActor(intent.actorId).catalogue();
      return { contract: 'opentin.checkout-stock', version: 2, saleId: request.saleId,
        expectedAuthority: snapshot.authority, commerceInstanceId: snapshot.commerceInstanceId, environment: snapshot.environment,
        lines: request.items.map((line, index) => {
          const product = snapshot.products.find(product => product.productId === line.productId);
          const location = product?.locations.find(location => location.id === line.locationId);
          if (!product || !location || location.available < line.quantity) fail('The selected Inventory location no longer has enough stock. Refresh the catalogue.', 409);
          return { saleLineId: 'line-' + (index + 1), inventoryItemId: product.inventoryItemId,
            wooProductId: product.wooProductId, wooVariationId: product.wooVariationId, wooStockOwnerId: product.wooStockOwnerId,
            quantity: line.quantity, segments: [{ inventoryItemLocationId: location.id, quantity: line.quantity }] };
        }) };
    }, 'reserve');
    const attachment = await send(request.saleId, 'attach', intent.actorId, async () => {
      const { commerce } = await merchant.prepareSale(request, reservation.proof);
      return { contract: 'opentin.checkout-attachment', version: 2, commerce,
        commerceManifestHash: createHash('sha256').update('opentin.checkout-commerce:v2\n' + canonical(commerce)).digest('hex') };
    }, 'attach');
    return merchant.admitSale(request.saleId, attachment.proof);
  }
  async function getSale(id) {
    const intent = await read(id, 'intent');
    if (intent && !(await read(id, 'attach'))?.proof_json) return createSale(JSON.parse(intent.body_json), { actorId: intent.actor_id });
    const handoff = await read(id, 'handoff');
    if (handoff?.proof_json) return merchant.completeCommerce(id, JSON.parse(handoff.proof_json));
    const current = await merchant.getSale(id);
    if (intent && current.paymentStatus === 'cancelled') {
      if (!(await read(id,'release'))?.proof_json) return cancelSale(id);
      return {...current,fulfillmentStatus:'unallocated',paymentUrl:null};
    }
    if (intent && current.fulfillmentStatus === 'completed') fail('Inventory has not confirmed this handoff. Recover the existing sale first.', 409);
    return current;
  }
  async function completeSale(id) {
    const intent = await read(id, 'intent');
    const attachment = await read(id, 'attach');
    if (!intent || !attachment?.proof_json) fail('This sale has no confirmed Inventory attachment. Recover the existing sale first.', 409);
    const { commerce, commerceManifestHash } = JSON.parse(attachment.body_json);
    const handoff = await send(id, 'handoff', intent.actor_id, async () => ({ saleId: id, expectedAuthority: commerce.authority,
      commerceInstanceId: commerce.commerceInstanceId, environment: commerce.environment, commerceManifestHash,
      payment: await merchant.paymentEvidence(id) }), 'handoff');
    return merchant.completeCommerce(id, handoff.proof);
  }
  async function cancelSale(id) {
    const intent=await read(id,'intent'),attachment=await read(id,'attach');
    if(!intent || !attachment?.proof_json)fail('Recover the existing sale before cancelling its reservation.',409);
    const {commerce,commerceManifestHash}=JSON.parse(attachment.body_json);
    const release=await send(id,'release',intent.actor_id,async()=>{
      const result=await merchant.cancelCommerceSale(id);
      return {saleId:id,expectedAuthority:commerce.authority,commerceInstanceId:commerce.commerceInstanceId,
        environment:commerce.environment,commerceManifestHash,cancellation:result.cancellation};
    },'release');
    if(release.proof.state!=='cancelled')fail('Inventory has not confirmed the cancellation. Retain the existing sale.',409);
    return {...await merchant.getSale(id),fulfillmentStatus:'unallocated',paymentUrl:null};
  }
  async function catalogue() {
    const actorId = typeof catalogueActorId === 'function' ? await catalogueActorId() : catalogueActorId;
    const [native, inventory] = await Promise.all([merchant.catalogue(), clientForActor(actorId).catalogue()]);
    return { ...native, products: native.products.flatMap(product => {
      const item = inventory.products.find(item => item.productId === product.id);
      if (!item) return [];
      const locations = item.locations.map(location => ({ id: location.id, name: location.name, available: location.available }));
      return [{ ...product, selectionMode: 'location', stock: locations.reduce((sum, location) => sum + location.available, 0), locations, buckets: [] }];
    }) };
  }
  return { ...merchant, catalogue, createSale, getSale, completeSale, cancelSale };
}
