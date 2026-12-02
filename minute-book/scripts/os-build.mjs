import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {copyFileSync} from 'node:fs';
import { root, inventoryRoot } from "./os-environment.mjs";

function run(args, cwd, env = process.env) {
  // On Windows npm is npm.cmd, which Node only starts through a shell (the arguments here are fixed strings).
  const result = spawnSync("npm", args, { cwd, env, stdio: "inherit", shell: process.platform === "win32" });
  if (result.error || result.status !== 0) process.exit(result.status || 1);
}
run(["run", "build:books"], root);
copyFileSync(join(root,'src/os/OSChrome.css'),join(root,'analytics/dashboard/static/os-chrome.css'));
copyFileSync(join(root,'src/os/OSChrome.css'),join(root,'crm/crm/static/os-chrome.css'));
copyFileSync(join(root,'src/os/PathworksTheme.css'),join(root,'analytics/dashboard/static/pathworks-theme.css'));
copyFileSync(join(root,'src/os/PathworksTheme.css'),join(root,'crm/crm/static/pathworks-theme.css'));
run(["ci", "--include=dev"], join(inventoryRoot, "frontend"));
run(["run", "build", "--", "--base", "/inventory/"], join(inventoryRoot, "frontend"), { ...process.env, VITE_OPENTIN_OS_MODE: "true", OPENTIN_OS_UI_ROOT: join(root, "src/os") });
