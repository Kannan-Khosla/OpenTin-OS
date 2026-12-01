import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { createApp } from "../server/index.mjs";
import { backend, inventoryRoot, inventoryEnvironment, analyticsRoot, analyticsEnvironment,crmEnvironment } from "./os-environment.mjs";

const port = Number(process.env.PORT || process.env.MINUTE_BOOK_PORT || 4318);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid port.");
const secret = randomBytes(32).toString("base64url");
const env = inventoryEnvironment(secret);
const analyticsSecret=randomBytes(32).toString('base64url');
const analyticsEnv=analyticsEnvironment(analyticsSecret);
const crmSecret=randomBytes(32).toString('base64url');
Object.assign(analyticsEnv,crmEnvironment(crmSecret));
const children = [];
let app;
let closing = false;
let failed = false;
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void stop(0));
async function stop(code) {
  if (closing) return;
  closing = true;
  for (const child of children) child.kill("SIGTERM");
  const deadline = setTimeout(() => { for (const child of children) child.kill("SIGKILL"); process.exit(code); }, 8000);
  deadline.unref();
  await app?.close().catch(() => {});
  await Promise.all(children.map(child => child.exitCode !== null || child.signalCode ? undefined : new Promise(resolve => child.once("exit", resolve))));
  clearTimeout(deadline);
  process.exitCode = code;
}
function start(args, label, options={}) {
  const child = spawn(process.env.OPENTIN_PYTHON || "python", args, { cwd: backend, env, ...options, stdio: ["ignore", "inherit", "inherit"] });
  children.push(child);
  const died = () => {
    if (closing) return;
    failed = true;
    console.error(`OpenTin OS ${label} stopped; restarting the complete workspace is required.`);
    void stop(1);
  };
  child.once("error", died); child.once("exit", died);
  return child;
}
async function privatePort(){
  const reservation = createServer();
  await new Promise((resolve, reject) => { reservation.once("error", reject); reservation.listen(0, "127.0.0.1", resolve); });
  const value = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  return value;
}
try {
  const [inventoryPort,analyticsPort]=await Promise.all([privatePort(),privatePort()]);
  const target = `http://127.0.0.1:${inventoryPort}`;
  const analyticsTarget=`http://127.0.0.1:${analyticsPort}`;
  start(["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", String(inventoryPort), "--no-access-log"], "Inventory API");
  start(['-m','uvicorn','asgi:app','--host','127.0.0.1','--port',String(analyticsPort),'--no-access-log'], 'Analytics', {cwd:analyticsRoot,env:analyticsEnv});
  const deadline = Date.now() + 45000;
  let ready = false;
  while (!failed && Date.now() < deadline) {
    try { ready = (await Promise.all([target,analyticsTarget].map(url=>fetch(url+'/health',{signal:AbortSignal.timeout(1000)})))).every(response=>response.ok); } catch { /* Private APIs are starting. */ }
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (!ready || failed) throw new Error("An OpenTin workspace did not start.");
  start(["-m", "app.workers.woocommerce"], "Inventory worker");
  const publicOrigin = process.env.MINUTE_BOOK_PUBLIC_ORIGIN || "";
  app = await createApp({ inventoryTarget: target, inventorySecret: secret, analyticsTarget,analyticsSecret,crmTarget:analyticsTarget,crmSecret,
    inventoryDirectory: join(inventoryRoot, "frontend/dist"), inventoryUrl: (publicOrigin || `http://127.0.0.1:${port}`) + "/inventory/" });
  const host = process.env.DYNO ? "0.0.0.0" : "127.0.0.1";
  if (failed || closing) { await app.close(); throw new Error("Inventory stopped during startup."); }
  await new Promise((resolve, reject) => { app.server.once("error", reject); app.server.listen(port, host, resolve); });
  console.log(`OpenTin OS ready: ${publicOrigin || `http://127.0.0.1:${port}`} (Minute Book + Inventory + Analytics + CRM)`);
} catch (error) {
  console.error("OpenTin OS startup failed:", error.code || error.name);
  await stop(1);
}
