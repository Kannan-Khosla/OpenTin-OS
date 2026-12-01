import { spawnSync } from "node:child_process";
import { createApp } from "../server/index.mjs";
import { backend, inventoryEnvironment,analyticsRoot,analyticsEnvironment,crmRoot,crmEnvironment } from "./os-environment.mjs";
import {randomBytes} from 'node:crypto';

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for an OpenTin OS release.");
let app;
try {
  // Books preserves its three existing schemas; Inventory migrates only its own schema.
  app = await createApp();
  await app.close(); app = null;
  const migration = spawnSync(process.env.OPENTIN_PYTHON || "python", ["-m", "alembic", "upgrade", "head"], { cwd: backend, env: inventoryEnvironment(), stdio: "inherit" });
  if (migration.error || migration.status !== 0) throw new Error("Inventory migration failed.");
  const analytics=spawnSync(process.env.OPENTIN_PYTHON || 'python',['migrate.py'],{cwd:analyticsRoot,
    env:analyticsEnvironment(randomBytes(32).toString('base64url')),stdio:'inherit'});
  if(analytics.error||analytics.status!==0)throw Error('Analytics migration failed.');
  const crm=spawnSync(process.env.OPENTIN_PYTHON || 'python',['migrate.py'],{cwd:crmRoot,
    env:{...analyticsEnvironment(randomBytes(32).toString('base64url')),...crmEnvironment(randomBytes(32).toString('base64url'))},stdio:'inherit'});
  if(crm.error||crm.status!==0)throw Error('CRM migration failed.');
  console.log("OpenTin OS database migrations are ready.");
} catch (error) {
  console.error("OpenTin OS release failed:", error.code || error.name);
  process.exitCode = 1;
} finally { await app?.close(); }
