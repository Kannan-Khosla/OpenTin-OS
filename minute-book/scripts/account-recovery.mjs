import { emitKeypressEvents } from "node:readline";
import { resolve } from "node:path";
import { recoverOwnerAccount } from "../server/auth.mjs";

async function hiddenPassword(label) {
  process.stdout.write(label);
  emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolvePassword, reject) => {
    let value = "";
    function finish(error) {
      process.stdin.off("keypress", onKey);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write("\n");
      if (error) reject(error);
      else resolvePassword(value);
    }
    function onKey(text, key = {}) {
      if (key.ctrl && key.name === "c")
        return finish(new Error("Recovery cancelled."));
      if (key.name === "return" || key.name === "enter") return finish();
      if (key.name === "backspace") {
        value = [...value].slice(0, -1).join("");
        return;
      }
      if (
        !key.ctrl &&
        !key.meta &&
        text &&
        !/[\u0000-\u001f\u007f]/u.test(text)
      ) {
        if (Buffer.byteLength(value + text) > 512)
          return finish(new Error("Password is too long."));
        value += text;
      }
    }
    process.stdin.on("keypress", onKey);
  });
}

try {
  const args = process.argv.slice(2);
  const target = args.length === 1 && process.env.DATABASE_URL
    ? { databaseUrl: process.env.DATABASE_URL, username: args[0] }
    : args.length === 2
      ? { dbPath: resolve(args[0]), username: args[1] }
      : null;
  if (!target)
    throw new Error(
      "Usage: node scripts/account-recovery.mjs username (with DATABASE_URL), or node scripts/account-recovery.mjs /absolute/path/accounts.sqlite username",
    );
  let password;
  if (process.stdin.isTTY) {
    password = await hiddenPassword("New owner password (hidden): ");
    if (password !== (await hiddenPassword("Confirm password (hidden): ")))
      throw new Error("Passwords do not match.");
  } else {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 514) throw new Error("Password input is too long.");
      chunks.push(chunk);
    }
    password = Buffer.concat(chunks)
      .toString("utf8")
      .replace(/\r?\n$/, "");
  }
  const user = await recoverOwnerAccount({
    ...target,
    password,
  });
  console.log(
    `Owner access restored for ${user.username}. All sessions were revoked; sign in with the new password.`,
  );
} catch (error) {
  console.error(
    error.status ||
      /^(Use a password|Enter a valid password|Password input|Passwords do not match|Recovery cancelled|Usage:|Choose an existing account database)/.test(error.message)
      ? error.message
      : "Recovery failed. Check the existing account database and its permissions.",
  );
  process.exitCode = 1;
}
