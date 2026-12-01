import {createHash,createHmac,timingSafeEqual} from 'node:crypto';

const path='/api/commerce/website/reserve';
const authError=()=>Object.assign(new Error('Website bridge authentication required.'),{status:401});

export async function createWebsiteBridge({database,key='',client,enabled=false}) {
  if(enabled && (typeof key!=='string' || Buffer.byteLength(key)<32 || Buffer.byteLength(key)>1024 || !client))
    throw new Error('Website bridge requires a private signing key and Inventory service.');
  if(enabled) await database.exec('CREATE TABLE IF NOT EXISTS website_bridge_nonces(nonce TEXT PRIMARY KEY,expires_at INTEGER NOT NULL)');
  return async function websiteBridge(request,url,send) {
    if(url.pathname!==path)return false;
    if(!enabled)throw Object.assign(new Error('Website checkout is disabled.'),{status:503});
    const signature=request.headers['x-opentin-website-signature'];
    if(request.method!=='POST' || url.search || request.headers.origin || request.headers.cookie || request.headers['content-encoding']
      || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers['content-type']||'')
      || typeof signature!=='string' || !/^\d{10}:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:[0-9a-f]{64}$/.test(signature))throw authError();
    const [timestamp,nonce,mac]=signature.split(':');
    const current=()=>Math.floor(Date.now()/1000);
    const validTime=()=>Number(timestamp)<=current()+5 && Number(timestamp)>current()-30;
    if(!validTime())throw authError();
    const chunks=[];let size=0;
    const deadline=setTimeout(()=>request.destroy(authError()),5000);deadline.unref();
    try {
      for await(const chunk of request){size+=Buffer.byteLength(chunk);if(size>65536)throw authError();chunks.push(Buffer.from(chunk));}
    } finally {clearTimeout(deadline);}
    const raw=Buffer.concat(chunks);
    const message=`opentin-website:v1\n${timestamp}\n${nonce}\nPOST\n${path}\n${createHash('sha256').update(raw).digest('hex')}`;
    const expected=createHmac('sha256',key).update(message).digest();
    if(!validTime() || !timingSafeEqual(expected,Buffer.from(mac,'hex')))throw authError();
    let body;
    try {body=JSON.parse(raw.toString('utf8'));if(!body || Array.isArray(body) || typeof body!=='object')throw authError();}
    catch {throw authError();}
    await database.prepare('DELETE FROM website_bridge_nonces WHERE expires_at<=?').run(current());
    const inserted=await database.prepare('INSERT INTO website_bridge_nonces(nonce,expires_at) VALUES(?,?) ON CONFLICT(nonce) DO NOTHING').run(nonce,Number(timestamp)+30);
    if(!inserted.changes)throw authError();
    const proof=await client.reserveWebsite(body);
    send(200,proof);
    return true;
  };
}
