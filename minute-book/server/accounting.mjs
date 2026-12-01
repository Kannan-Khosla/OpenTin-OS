import { createHash, randomUUID } from "node:crypto";
import { initializeQuickBooks } from "./quickbooks.mjs";
import { initializeERPNext } from "./erpnext.mjs";
import { buildERPNextPreview } from "./erpnext-preview.mjs";

const kinds = ["expense", "bill", "invoice", "sale", "refund", "journal"];
const expenseAccountTypes = new Set(["Expense", "Other Expense", "Cost of Goods Sold", "Other Current Asset", "Fixed Asset", "Other Asset"]);
const journalAccountTypes = new Set([...expenseAccountTypes, "Bank", "Credit Card", "Other Current Liability", "Long Term Liability", "Equity", "Income", "Other Income"]);
const statuses = ["draft", "ready", "posted", "attention"];
const mappingKeys = ["expenseAccountId", "paymentAccountId", "salesItemId", "customerId", "vendorId", "taxCodeId", "inventoryAccountId", "costOfGoodsAccountId"];
const entities = { expense: "Purchase", bill: "Bill", invoice: "Invoice", sale: "SalesReceipt", refund: "RefundReceipt", journal: "JournalEntry" };
const stable = value => JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const hash = value => createHash("sha256").update(stable(value)).digest("hex");
function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
function fields(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) fail("The request contains unsupported fields.");
}
function text(value, label, max = 2000, required = false) {
  if (value === undefined && !required) return "";
  if (typeof value !== "string" || value.length > max || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value) || required && !value.trim()) fail(`${label} must be ${required ? "nonempty " : ""}text up to ${max} characters.`);
  return value.trim();
}
function id(value, label = "Reference") {
  const result = text(value, label, 100);
  if (result && !/^[A-Za-z0-9_-]+$/.test(result)) fail(`${label} is invalid.`);
  return result;
}
function integer(value, label, min = 0, max = 100000000) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(`${label} must be a whole number between ${min} and ${max}.`);
  return value;
}
function date(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "1900-01-01" || value > "9999-12-31") fail("Choose a real accounting date.");
  const parsed = new Date(value + "T12:00:00Z");
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) fail("Choose a real accounting date.");
  return value;
}
function workspace(value) { if (!["demo", "store"].includes(value)) fail("Choose a valid accounting workspace."); return value; }
function pageNumber(value = 1) { if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value); return integer(value, "Page", 1, 1000000); }
function actorRole(actor, owner = false) {
  if (!actor || ![...(owner ? [] : ["bookkeeper"]), "owner"].includes(actor.role) || !actor.id) fail("Accounting access is not permitted.", 403);
}
function reviewed(value, label) { if (value !== undefined && typeof value !== "boolean") fail(`${label} must be true or false.`); return value === true; }
function sourceWarnings(record) {
  const warnings = ["The source total does not verify tax or accounting classification. Review both before approval."];
  if (record.receivingId || record.category === "Inventory & supplies") warnings.push("Stock-related spending requires review as an inventory asset versus an operating expense.");
  if (record.type === "sale" || record.type === "refund") warnings.push("Historical inventory cost is not available here. No cost-of-goods or stock entry will be created.");
  if (record.type === "expense_reversal" || record.reversedBy) warnings.push("This source is a reversal or has been reversed. Reconcile the related entry in the accounting system.");
  return warnings;
}
function publicDocument(document) {
  const { approval, requestId, postAttempt, sourceFingerprint, ...result } = document;
  result.warnings = document.sourceSnapshot ? sourceWarnings(document.sourceSnapshot) : [];
  if (postAttempt === "sending") result.issues = [...result.issues, "A posting attempt is in progress or was interrupted. Reconcile it in the accounting system before further action; automatic retries are blocked."];
  if (document.provider === "erpnext" && approval && ["sending","uncertain"].includes(postAttempt)) result.postingUncertain = true;
  return result;
}

export async function initializeAccounting(database) {
  await initializeQuickBooks(database);
  await initializeERPNext(database);
  for (const prefix of ["accounting", "erpnext"]) await database.transaction(async () => database.exec(`
    CREATE TABLE IF NOT EXISTS ${prefix}_mappings (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, mappings_json TEXT NOT NULL,
      realm_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${prefix}_documents (
      id TEXT PRIMARY KEY, workspace TEXT NOT NULL CHECK(workspace IN ('demo','store')), source_id TEXT,
      kind TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('draft','ready','posted','attention')),
      revision INTEGER NOT NULL, document_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(workspace,source_id)
    );
    CREATE INDEX IF NOT EXISTS ${prefix}_document_recent ON ${prefix}_documents(workspace,updated_at DESC,id);
  `));
}

export async function createAccounting({ database, quickbooks, books, audit = async () => {} }) {
  await initializeAccounting(database);
  const db = database;
  const erpnext = quickbooks.provider === "erpnext";
  const provider = erpnext ? "erpnext" : "quickbooks";
  const providerLabel = erpnext ? "ERPNext" : "QuickBooks";
  const documentTable = erpnext ? "erpnext_documents" : "accounting_documents";
  const mappingTable = erpnext ? "erpnext_mappings" : "accounting_mappings";
  const activeMappingKeys = erpnext ? [...mappingKeys, "purchaseItemId"] : mappingKeys;
  function referenceId(value, label = "Reference") {
    if (!erpnext) return id(value, label);
    if (value === undefined || value === "") return "";
    const name = typeof value === "string" ? value.replace(/^(?:purchase|sales):/, "") : "";
    if (!name || Array.from(name).length > 140 || /[\p{Cc}]/u.test(value) || name === "." || name === "..") fail(`${label} must be an ERPNext name of up to 140 characters.`);
    return value;
  }
  const get = async documentId => {
    const row = await db.prepare(`SELECT document_json FROM ${documentTable} WHERE id=?`).get(id(documentId, "Document ID"));
    if (!row) fail("Accounting draft not found.", 404);
    return JSON.parse(row.document_json);
  };
  const persist = async document => {
    await db.prepare(`INSERT INTO ${documentTable}(id,workspace,source_id,kind,status,revision,document_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,revision=excluded.revision,
      document_json=excluded.document_json,updated_at=excluded.updated_at`).run(document.id, document.workspace, document.sourceId || null,
      document.kind, document.status, document.revision, JSON.stringify(document), document.createdAt, document.updatedAt);
  };
  async function mappings() {
    const row = await db.prepare(`SELECT * FROM ${mappingTable} WHERE id=?`).get(provider);
    return { ...Object.fromEntries(activeMappingKeys.map(key => [key, ""])), ...(row ? JSON.parse(row.mappings_json) : {}), revision: row?.revision || 0, realmId: row?.realm_id || "", updatedAt: row?.updated_at || null };
  }
  async function reference(entity, refId) {
    if (!refId) return null;
    try {
      const found = await quickbooks.read(entity, refId);
      return found?.Active === false ? null : found;
    } catch (error) {
      if (error.status === 404 || erpnext && error.status === 422) return null;
      throw error;
    }
  }
  const currencyOkay = ref => !ref?.CurrencyRef?.value || ref.CurrencyRef.value === "CAD";
  async function mappingIssues(map, connection) {
    const issues = [];
    if (!connection.connected) return [`Connect ${providerLabel} before validating financial references.`];
    if (connection.companyCurrency && connection.companyCurrency !== "CAD") issues.push(`Only CAD ${providerLabel} companies are supported.`);
    if (map.realmId && (map.realmId !== connection.realmId || map.environment !== connection.environment)) return [`The ${providerLabel} company changed. Review and save the account mappings again.`];
    for (const key of activeMappingKeys) {
      if (!map[key]) continue;
      const entity = ["salesItemId", "purchaseItemId"].includes(key) ? "Item" : key === "customerId" ? "Customer" : key === "vendorId" ? "Vendor" : key === "taxCodeId" ? "TaxCode" : "Account";
      const ref = await reference(entity, map[key]);
      if (!ref || !currencyOkay(ref)) issues.push(`${key} must identify an active CAD ${entity} reference.`);
      else if (["salesItemId", "purchaseItemId"].includes(key) && !["Service", "NonInventory"].includes(ref.Type)) issues.push("The sales item must be Service or NonInventory; Inventory items would change stock.");
      else if (key === "expenseAccountId" && !expenseAccountTypes.has(ref.AccountType)) issues.push("The expense account must be an expense, cost of goods or asset account.");
      else if (key === "paymentAccountId" && !["Bank", "Credit Card"].includes(ref.AccountType)) issues.push("The payment account must be a bank or credit card account.");
      else if (key === "inventoryAccountId" && !["Other Current Asset", "Fixed Asset", "Other Asset"].includes(ref.AccountType)) issues.push("The inventory account must be an asset account.");
      else if (key === "costOfGoodsAccountId" && ref.AccountType !== "Cost of Goods Sold") issues.push("The cost of goods account must be a Cost of Goods Sold account.");
    }
    return issues;
  }
  async function saveMappings(body, actor) {
    actorRole(actor, true);
    fields(body, ["revision", ...activeMappingKeys]);
    integer(body.revision, "Mapping revision");
    const connection = await quickbooks.status();
    const next = Object.fromEntries(activeMappingKeys.map(key => [key, referenceId(body[key], key)]));
    const issues = await mappingIssues({ ...next, realmId: connection.realmId, environment: connection.environment }, connection);
    if (issues.length) fail(issues.join(" "), 422);
    return db.transaction(async () => {
      const currentConnection = await quickbooks.status();
      if (!currentConnection.connected || currentConnection.realmId !== connection.realmId || currentConnection.environment !== connection.environment) fail(`The ${providerLabel} connection changed during mapping review.`, 409);
      const old = await mappings();
      if (old.revision !== body.revision) fail("Account mappings changed. Reload before saving.", 409);
      const updatedAt = new Date().toISOString();
      await db.prepare(`INSERT INTO ${mappingTable}(id,revision,mappings_json,realm_id,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,mappings_json=excluded.mappings_json,realm_id=excluded.realm_id,updated_at=excluded.updated_at`)
        .run(provider, old.revision + 1, JSON.stringify({ ...next, environment: connection.environment }), connection.realmId, updatedAt);
      await audit(actor, "accounting.mappings.save", "system", provider, { revision: old.revision + 1 });
      return mappings();
    });
  }
  function normalize(body) {
    fields(body, ["id", "revision", "workspace", "kind", "currency", "date", "description", "partyId", "paymentAccountId", "taxCodeId", "netCents", "taxCents", "lines", "classificationReviewed", "taxReviewed"]);
    if (!kinds.includes(body.kind)) fail("Choose a valid accounting document kind.");
    if (body.currency !== undefined && body.currency !== "CAD") fail("Only CAD drafts are supported.");
    const result = { workspace: workspace(body.workspace), kind: body.kind, currency: "CAD", date: date(body.date), description: text(body.description, "Description", 2000, true),
      partyId: referenceId(body.partyId), paymentAccountId: referenceId(body.paymentAccountId), taxCodeId: referenceId(body.taxCodeId),
      classificationReviewed: reviewed(body.classificationReviewed, "Classification review"), taxReviewed: reviewed(body.taxReviewed, "Tax review") };
    const lines = body.lines ?? [];
    if (!Array.isArray(lines) || lines.length > 100) fail("Use at most 100 accounting lines.");
    if (body.kind === "journal") {
      if (lines.length < 2) fail("A journal needs at least two lines.");
      result.lines = lines.map(line => {
        fields(line, ["accountId", "side", "amountCents", "description"]);
        if (!["debit", "credit"].includes(line.side)) fail("Journal side must be debit or credit.");
        return { accountId: referenceId(line.accountId), side: line.side, amountCents: integer(line.amountCents, "Journal amount", 1), description: text(line.description, "Line description", 1000) };
      });
      const sum = side => result.lines.filter(line => line.side === side).reduce((total, line) => total + line.amountCents, 0);
      if (sum("debit") !== sum("credit")) fail("Journal debits and credits must balance.");
      result.netCents = integer(sum("debit"), "Journal total", 1); result.taxCents = 0;
      if (body.taxCents && body.taxCents !== 0 || body.netCents !== undefined && body.netCents !== result.netCents) fail("Journal header totals must match its balanced lines.");
    } else {
      result.netCents = integer(body.netCents, "Net amount", 1); result.taxCents = integer(body.taxCents, "Tax amount");
      result.lines = lines.map(line => {
        fields(line, ["accountId", "itemId", "description", "amountCents"]);
        if (["expense", "bill"].includes(body.kind) ? line.itemId : line.accountId) fail("Use an account for expense lines and a non-stock item for sales lines.");
        return { ...(["expense", "bill"].includes(body.kind) ? { accountId: referenceId(line.accountId) } : { itemId: referenceId(line.itemId) }), description: text(line.description, "Line description", 1000), amountCents: integer(line.amountCents, "Line amount", 1) };
      });
      if (result.lines.length && result.lines.reduce((sum, line) => sum + line.amountCents, 0) !== result.netCents) fail("Line amounts must equal the net amount.");
    }
    result.amountCents = integer(result.netCents + result.taxCents, "Total amount", 1);
    return result;
  }
  function mutable(document) {
    if (document.status === "posted" || ["sending", "uncertain", "posted"].includes(document.postAttempt)) fail(`A posted or uncertain accounting entry cannot be changed. Reconcile it in ${providerLabel}.`, 409);
  }
  async function saveDocument(body, actor) {
    actorRole(actor);
    const normalized = normalize(body);
    return db.transaction(async () => {
      let old;
      if (body.id) {
        old = await get(body.id); mutable(old);
        if (integer(body.revision, "Draft revision", 1) !== old.revision) fail("This draft changed. Reload before saving.", 409);
        if (old.workspace !== normalized.workspace || old.kind !== normalized.kind) fail("An existing draft cannot change workspace or kind.", 409);
      } else if (body.revision !== undefined) fail("A new draft must not supply a revision.");
      const now = new Date().toISOString();
      const document = { ...old, ...normalized, ...(erpnext ? { provider } : {}), id: old?.id || randomUUID(), status: "draft", revision: (old?.revision || 0) + 1,
        sourceId: old?.sourceId || "", sourceSnapshot: old?.sourceSnapshot || null, sourceFingerprint: old?.sourceFingerprint || "",
        requestId: randomUUID(), postAttempt: "idle", approval: null, issues: [], externalId: "", createdAt: old?.createdAt || now, updatedAt: now };
      await persist(document);
      await audit(actor, "accounting.draft.save", document.workspace, document.id, { revision: document.revision, kind: document.kind });
      return { document: publicDocument(document) };
    });
  }
  function sourceSummary(record) {
    const snapshot = Object.fromEntries(["id", "type", "date", "description", "amountCents", "currency", "method", "category", "status", "reference", "receivingId", "reversedBy", "originalTransactionId", "reversalOf", "wooOrderId", "wooOrderNumber", "subtotalCents", "taxCents", "roundingAdjustmentCents", "requiresReconciliation", "paymentVerified", "paymentStatus", "fulfillmentStatus", "refunds", "refundedCents", "externalEventId", "source", "channel", "items", "lines", "note"].filter(key => record[key] !== undefined).map(key => [key, record[key]]));
    const warnings = sourceWarnings(record);
    return { sourceId: record.id, type: record.type, date: record.date, description: record.description, amountCents: record.amountCents, method: record.method, fingerprint: hash(snapshot), warnings, sourceSnapshot: snapshot };
  }
  async function readSource(selectedWorkspace, sourceId) {
    const book = books?.[workspace(selectedWorkspace)];
    if (!book?.transaction) fail("This source workspace is unavailable.", 409);
    const record = await book.transaction(id(sourceId, "Source ID"));
    if (record.status !== "completed") fail("Only completed operational records can be prepared.", 409);
    return sourceSummary(record);
  }
  async function requireCurrentSource(document) {
    if (!document.sourceId) return;
    let current;
    try { current = await readSource(document.workspace, document.sourceId); }
    catch (error) { if (!error.status) throw error; fail("The operational source is no longer available or completed. Preview again.", 409); }
    if (current.fingerprint !== document.sourceFingerprint) fail("The operational source changed during review. Preview and review it again.", 409);
  }
  function reviewTransaction(document, operation) {
    const sourceDatabase = document.sourceId && books[document.workspace]?.database;
    // Backups and business writes use book → auth ordering; hold the source stable through approval.
    return sourceDatabase && sourceDatabase !== db ? sourceDatabase.transaction(() => db.transaction(operation)) : db.transaction(operation);
  }
  async function sources(input) {
    fields(input, ["workspace", "from", "to", "page"]);
    const selectedWorkspace = workspace(input.workspace), page = pageNumber(input.page);
    const range = {};
    if (input.from) range.from = date(input.from);
    if (input.to) range.to = date(input.to);
    if (range.from && range.to && range.from > range.to) fail("From date must be on or before the to date.");
    const result = await books[selectedWorkspace].history({ ...range, page, pageSize: 20, status: "completed" });
    return { items: result.transactions.map(sourceSummary), page, pageSize: 20, total: result.total };
  }
  async function prepareSource(body, actor) {
    actorRole(actor); fields(body, ["workspace", "sourceId"]);
    const selectedWorkspace = workspace(body.workspace), sourceId = id(body.sourceId, "Source ID");
    const source = await readSource(selectedWorkspace, sourceId);
    if (!entities[source.type] || source.sourceSnapshot.reversedBy) fail(`This source needs a correcting-entry review in ${providerLabel} and cannot be prepared automatically.`, 422);
    return db.transaction(async () => {
      const existing = await db.prepare(`SELECT id FROM ${documentTable} WHERE workspace=? AND source_id=?`).get(selectedWorkspace, sourceId);
      if (existing) return { document: publicDocument(await get(existing.id)) };
      const now = new Date().toISOString();
      const document = { ...(erpnext ? { provider } : {}), id: randomUUID(), workspace: selectedWorkspace, kind: source.type, currency: "CAD", date: source.date, description: source.description,
        netCents: null, taxCents: null, amountCents: source.amountCents, partyId: "", paymentAccountId: "", taxCodeId: "", lines: [],
        classificationReviewed: false, taxReviewed: false, status: "draft", revision: 1, sourceId, sourceSnapshot: source.sourceSnapshot,
        sourceFingerprint: source.fingerprint, requestId: randomUUID(), postAttempt: "idle", approval: null, issues: source.warnings, externalId: "", createdAt: now, updatedAt: now };
      await persist(document);
      await audit(actor, "accounting.source.prepare", selectedWorkspace, document.id, { sourceId });
      return { document: publicDocument(document) };
    });
  }
  async function buildPreview(document) {
    const issues = [], connection = await quickbooks.status(), map = await mappings();
    if (!connection.connected) issues.push(`Connect ${providerLabel} before validating financial references.`);
    else if (connection.companyCurrency !== "CAD") issues.push(`Verify that this ${providerLabel} company's home currency is CAD before approval.`);
    if (map.realmId && (map.realmId !== connection.realmId || map.environment !== connection.environment)) issues.push(`The ${providerLabel} company changed. Review and save the account mappings again.`);
    let valid = document;
    try {
      valid = normalize(Object.fromEntries(["workspace", "kind", "currency", "date", "description", "partyId", "paymentAccountId", "taxCodeId", "netCents", "taxCents", "lines", "classificationReviewed", "taxReviewed"].map(key => [key, document[key]])));
    } catch (error) { if (!error.status) throw error; issues.push(error.message); }
    if (!document.classificationReviewed) issues.push("Explicitly review the accounting classification.");
    if (document.kind !== "journal" && !document.taxReviewed) issues.push("Explicitly review the tax amount and code, including zero tax.");
    if (document.sourceId) {
      try {
        const current = await readSource(document.workspace, document.sourceId);
        if (current.fingerprint !== document.sourceFingerprint) issues.push("The operational source changed after this draft was prepared. Reconcile the source before continuing.");
        if (valid.amountCents !== current.amountCents) issues.push("The draft total must equal its operational source total.");
        if (current.sourceSnapshot.requiresReconciliation || current.sourceSnapshot.source === "woocommerce" && current.sourceSnapshot.paymentVerified !== true) issues.push("Reconcile and verify the source payment before accounting approval.");
        if (current.sourceSnapshot.reversedBy) issues.push(`The operational source was reversed. Reconcile it in ${providerLabel}.`);
        if (current.sourceSnapshot.currency && current.sourceSnapshot.currency !== "CAD") issues.push("The source is not CAD.");
      } catch (error) { if (!error.status) throw error; issues.push("The operational source is unavailable or no longer completed."); }
    }
    if (erpnext) {
      const native = await buildERPNextPreview({ document: valid, mappings: map, connection, read: reference });
      issues.push(...native.issues);
      const current = await quickbooks.status();
      if (current.connected !== connection.connected || current.realmId !== connection.realmId || current.environment !== connection.environment) issues.push("The ERPNext connection changed during reference review. Preview again.");
      return { document: publicDocument(document), entity: native.entity, payload: native.payload, warnings: [...(document.sourceSnapshot ? sourceWarnings(document.sourceSnapshot) : []), ...native.warnings], issues: [...new Set(issues)], ready: issues.length === 0, mappingRevision: map.revision, realmId: connection.realmId || "", environment: connection.environment };
    }
    const expense = ["expense", "bill"].includes(document.kind);
    const taxId = document.taxCodeId || map.taxCodeId;
    const paymentId = document.paymentAccountId || map.paymentAccountId;
    const partyId = document.partyId || map[expense ? "vendorId" : "customerId"];
    const lines = valid.lines?.length ? valid.lines : [{ ...(expense ? { accountId: map.expenseAccountId } : { itemId: map.salesItemId }), description: document.description, amountCents: valid.netCents }];
    const refs = new Map();
    async function check(entity, value, label, predicate = () => true) {
      if (!value) { issues.push(`${label} is required.`); return null; }
      if (!connection.connected) return null;
      const key = entity + ":" + value;
      if (!refs.has(key)) refs.set(key, await reference(entity, value));
      const ref = refs.get(key);
      if (!ref || !currencyOkay(ref) || !predicate(ref)) { issues.push(`${label} must identify an active compatible CAD ${entity} reference.`); return null; }
      return ref;
    }
    const payload = { TxnDate: document.date, CurrencyRef: { value: "CAD" }, PrivateNote: document.description };
    if (document.kind === "journal") {
      payload.Line = [];
      for (const line of lines) {
        const account = await check("Account", line.accountId, "Journal account");
        if (account && ["Accounts Receivable", "Accounts Payable"].includes(account.AccountType)) issues.push(`Receivable/payable journal entries require party context and must be prepared in ${providerLabel}.`);
        else if (account && !journalAccountTypes.has(account.AccountType)) issues.push("The journal account must have a supported posting account type.");
        payload.Line.push({ Amount: line.amountCents / 100, Description: line.description, DetailType: "JournalEntryLineDetail", JournalEntryLineDetail: { PostingType: line.side === "debit" ? "Debit" : "Credit", AccountRef: { value: line.accountId } } });
      }
    } else {
      await check("TaxCode", taxId, "Tax code");
      const payment = ["expense", "sale", "refund"].includes(document.kind) ? await check("Account", paymentId, "Payment account", ref => ["Bank", "Credit Card"].includes(ref.AccountType)) : null;
      const party = await check(expense ? "Vendor" : "Customer", partyId, expense ? "Vendor" : "Customer");
      payload.GlobalTaxCalculation = "TaxExcluded";
      payload.TxnTaxDetail = { TotalTax: Number.isSafeInteger(valid.taxCents) ? valid.taxCents / 100 : null };
      payload.Line = [];
      for (const line of lines) {
        if (expense) {
          await check("Account", line.accountId || map.expenseAccountId, "Expense or asset account", ref => expenseAccountTypes.has(ref.AccountType));
          payload.Line.push({ Amount: line.amountCents / 100, Description: line.description || document.description, DetailType: "AccountBasedExpenseLineDetail", AccountBasedExpenseLineDetail: { AccountRef: { value: line.accountId || map.expenseAccountId }, TaxCodeRef: { value: taxId } } });
        } else {
          await check("Item", line.itemId || map.salesItemId, "Sales item (Service or NonInventory)", ref => ["Service", "NonInventory"].includes(ref.Type));
          payload.Line.push({ Amount: line.amountCents / 100, Description: line.description || document.description, DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: line.itemId || map.salesItemId }, Qty: 1, UnitPrice: line.amountCents / 100, TaxCodeRef: { value: taxId } } });
        }
      }
      if (expense) {
        if (document.kind === "bill") payload.VendorRef = { value: partyId };
        else {
          payload.AccountRef = { value: paymentId };
          payload.PaymentType = payment?.AccountType === "Credit Card" ? "CreditCard" : "Cash";
          if (party) payload.EntityRef = { value: partyId, type: "Vendor" };
        }
      } else {
        payload.CustomerRef = { value: partyId };
        payload.EmailStatus = "NotSet";
        if (["sale", "refund"].includes(document.kind)) payload.DepositToAccountRef = { value: paymentId };
      }
    }
    const currentConnection = await quickbooks.status();
    if (currentConnection.connected !== connection.connected || currentConnection.realmId !== connection.realmId || currentConnection.environment !== connection.environment) issues.push(`The ${providerLabel} connection changed during reference review. Preview again.`);
    return { document: publicDocument(document), entity: entities[document.kind], payload, warnings: document.sourceSnapshot ? sourceWarnings(document.sourceSnapshot) : [], issues: [...new Set(issues)], ready: issues.length === 0, mappingRevision: map.revision, realmId: connection.realmId || "", environment: connection.environment };
  }
  async function preview(documentId) {
    const result = await buildPreview(await get(documentId));
    const { mappingRevision, realmId, environment, ...publicResult } = result;
    return publicResult;
  }
  async function approve(documentId, body, actor) {
    actorRole(actor, true); fields(body, ["revision"]);
    const candidate = await get(documentId); mutable(candidate);
    if (integer(body.revision, "Draft revision", 1) !== candidate.revision) fail("This draft changed. Reload before approving.", 409);
    const result = await buildPreview(candidate);
    if (!result.ready) fail(result.issues.join(" "), 422);
    return reviewTransaction(candidate, async () => {
      const current = await get(documentId); mutable(current);
      if (current.revision !== candidate.revision || (await mappings()).revision !== result.mappingRevision) fail("The draft or mappings changed during review. Preview again.", 409);
      const connection = await quickbooks.status();
      if (!connection.connected || connection.realmId !== result.realmId || connection.environment !== result.environment) fail(`The ${providerLabel} connection changed during review.`, 409);
      await requireCurrentSource(current);
      const document = { ...current, revision: current.revision + 1, status: "ready", issues: [], updatedAt: new Date().toISOString(), approval: { payload: result.payload, payloadHash: hash(result.payload), entity: result.entity, mappingRevision: result.mappingRevision, realmId: result.realmId, environment: result.environment, sourceFingerprint: current.sourceFingerprint, approvedBy: actor.id } };
      await persist(document);
      await audit(actor, "accounting.draft.approve", document.workspace, document.id, { revision: document.revision });
      return { document: publicDocument(document), preview: { ...result, document: publicDocument(document), mappingRevision: undefined, realmId: undefined, environment: undefined } };
    });
  }
  async function post(documentId, body, actor) {
    actorRole(actor, true); fields(body, ["revision"]);
    // The release controller also blocks this before reaching the domain service.
    if (!(await quickbooks.status()).financialWritesEnabled) fail("Financial posting is disabled. This release only prepares and reviews drafts.", 423);
    const candidate = await get(documentId);
    if (erpnext && candidate.workspace !== "store") fail("Only the store workspace may post to ERPNext. Sample drafts cannot create official entries.",409);
    integer(body.revision, "Draft revision", 1);
    if (candidate.status === "posted") {
      if (body.revision !== candidate.revision && body.revision !== candidate.revision - 1) fail("This entry changed. Reload before continuing.", 409);
      return { document: publicDocument(candidate) };
    }
    mutable(candidate);
    if (candidate.revision !== body.revision || candidate.status !== "ready" || !candidate.approval) fail("Approve the current draft before posting.", 409);
    const result = await buildPreview(candidate);
    if (!result.ready || candidate.approval.payloadHash !== hash(result.payload) || candidate.approval.mappingRevision !== result.mappingRevision || candidate.approval.realmId !== result.realmId || candidate.approval.environment !== result.environment || candidate.approval.sourceFingerprint !== candidate.sourceFingerprint) fail(`The source, mappings or ${providerLabel} company changed. Review and approve this entry again.`, 409);
    await reviewTransaction(candidate, async () => {
      const current = await get(documentId); mutable(current);
      if (current.revision !== candidate.revision || (await mappings()).revision !== result.mappingRevision) fail("This entry changed before posting.", 409);
      const connection = await quickbooks.status();
      if (!connection.financialWritesEnabled || !connection.connected || connection.realmId !== result.realmId || connection.environment !== result.environment) fail("The accounting connection changed before posting.", 409);
      await requireCurrentSource(current);
      await persist({ ...current, postAttempt: "sending", updatedAt: new Date().toISOString() });
    });
    let created;
    try {
      created = await quickbooks.create(result.entity, candidate.approval.payload, candidate.requestId, { realmId: candidate.approval.realmId, environment: candidate.approval.environment });
      if (!created?.id || created.entity !== result.entity || created.record?.CurrencyRef?.value && created.record.CurrencyRef.value !== "CAD" || documentTotalMismatch(created.record, candidate)) throw Object.assign(new Error(`${providerLabel} returned an unexpected accounting result.`), { uncertain: true });
    } catch (error) {
      await db.transaction(async () => {
        const current = await get(documentId);
        const uncertain = error.uncertain !== false && (!error.status || error.status >= 500 || error.uncertain === true);
        await persist({ ...current, status: "attention", postAttempt: uncertain ? "uncertain" : "idle", approval: erpnext && uncertain ? current.approval : null, revision: current.revision + 1,
          issues: [uncertain ? `The posting outcome is uncertain. Reconcile in ${providerLabel} before any further action; automatic retries are blocked.` : `${providerLabel} rejected this entry. Review the draft and approve it again.`], updatedAt: new Date().toISOString() });
        await audit(actor, "accounting.post.attention", current.workspace, current.id, { uncertain });
      });
      fail("Accounting posting needs review. Check its status before continuing.", 409);
    }
    return db.transaction(async () => {
      const current = await get(documentId);
      const document = { ...current, status: "posted", postAttempt: "posted", externalId: String(created.id), revision: current.revision + 1, updatedAt: new Date().toISOString(), issues: [] };
      await persist(document);
      await audit(actor, "accounting.post.complete", document.workspace, document.id, { externalId: document.externalId });
      return { document: publicDocument(document) };
    });
  }
  function documentTotalMismatch(record, document) {
    if (document.kind === "journal") return false;
    if (record?.TotalAmt === undefined) return true;
    if (typeof record.TotalAmt !== "number" && typeof record.TotalAmt !== "string") return true;
    const value = String(record.TotalAmt);
    if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return true;
    const [whole, fraction = ""] = value.split(".");
    return Number(whole) * 100 + Number(fraction.padEnd(2, "0")) !== document.amountCents;
  }
  async function reconcile(documentId,body,actor) {
    actorRole(actor,true);fields(body,["revision"]);
    if(!erpnext || typeof quickbooks.reconcile!=="function")fail("This provider does not support posting reconciliation.",409);
    const candidate=await get(documentId);
    if(integer(body.revision,"Draft revision",1)!==candidate.revision)fail("This entry changed. Reload before reconciling.",409);
    if(candidate.status==="posted")return {document:publicDocument(candidate)};
    if(!candidate.approval || !["sending","uncertain"].includes(candidate.postAttempt))fail("This entry has no uncertain posting to reconcile.",409);
    const approval=candidate.approval;
    const result=await quickbooks.reconcile(approval.entity,approval.payload,candidate.requestId,{realmId:approval.realmId,environment:approval.environment});
    if(!result?.id || result.entity!==approval.entity || documentTotalMismatch(result.record,candidate))fail("No matching submitted ERPNext entry was verified. No retry or new posting was sent; review the native draft or pending request in ERPNext.",409);
    return db.transaction(async()=>{
      const current=await get(documentId);
      if(current.revision!==candidate.revision || current.approval?.payloadHash!==approval.payloadHash)fail("The entry changed during reconciliation.",409);
      const document={...current,status:"posted",postAttempt:"posted",externalId:String(result.id),revision:current.revision+1,updatedAt:new Date().toISOString(),issues:[]};
      await persist(document);await audit(actor,"accounting.post.reconcile",document.workspace,document.id,{externalId:document.externalId});
      return {document:publicDocument(document)};
    });
  }
  async function documents(input) {
    fields(input, ["workspace", "page", "status"]);
    const selectedWorkspace = workspace(input.workspace), page = pageNumber(input.page), values = [selectedWorkspace];
    let where = "workspace=?";
    if (input.status && input.status !== "all") {
      if (!statuses.includes(input.status)) fail("Choose a valid accounting draft status.");
      where += " AND status=?"; values.push(input.status);
    }
    const total = (await db.prepare(`SELECT COUNT(*) AS n FROM ${documentTable} WHERE ` + where).get(...values)).n;
    const rows = await db.prepare(`SELECT document_json FROM ${documentTable} WHERE ` + where + " ORDER BY updated_at DESC,id DESC LIMIT ? OFFSET ?").all(...values, 20, (page - 1) * 20);
    return { items: rows.map(row => publicDocument(JSON.parse(row.document_json))), page, pageSize: 20, total };
  }
  async function state(selectedWorkspace) {
    workspace(selectedWorkspace);
    const counts = { draft: 0, ready: 0, posted: 0, attention: 0 };
    for (const row of await db.prepare(`SELECT status,COUNT(*) AS n FROM ${documentTable} WHERE workspace=? GROUP BY status`).all(selectedWorkspace)) counts[row.status] = row.n;
    const connection=await quickbooks.status(),posting=erpnext && connection.financialWritesEnabled && selectedWorkspace==="store";
    return { provider, providerLabel, capabilities: { connectionMode: "oauth", reportBases: ["Cash", "Accrual"], ...connection.capabilities }, mode: posting ? "posting_enabled" : "review_only", connection, mappings: await mappings(), counts, financialWritesEnabled: posting,
      limitations: [posting ? "Only an owner can post an explicitly approved store draft. Bank transfers and stock changes are not executed." : "Financial posting is disabled for this workspace. Draft approval does not create an official accounting entry.", `Bank matching, tax filing, payroll and official period closing remain in ${providerLabel}.`, "Source totals do not establish tax treatment or historical inventory costs. No stock or cost-of-goods entries are inferred.", "Provider records and reports belong to the connected company and are shared across local demo/store views."], externalUrl: erpnext ? quickbooks.externalUrl || "" : "https://qbo.intuit.com/" };
  }
  return { state, mappings, saveMappings, documents, saveDocument, sources, prepareSource, preview, approve, post, reconcile };
}
