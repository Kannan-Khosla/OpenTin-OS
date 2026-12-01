import { readFileSync, lstatSync } from "node:fs";
import { restoreBackup } from "../server/backup.mjs";

// A protected file avoids putting the passphrase in shell history or process arguments.
const args = process.argv.slice(2);
const [archivePath, target, third, fourth] = args;
const postgres = target === "--postgres";
const passphraseFile = postgres ? fourth : third;
try {
  if (!archivePath || !target || !passphraseFile || args.length !== (postgres ? 4 : 3))
    throw new Error(
      "Usage: npm run restore -- backup.otmb /new/data/directory /private/passphrase-file\n" +
      "   or: npm run restore -- backup.otmb --postgres new_namespace_prefix /private/passphrase-file",
    );
  const archiveStat = lstatSync(archivePath);
  if (!archiveStat.isFile() || archiveStat.size > 180 * 1024 * 1024)
    throw new Error("Backup exceeds the supported size or is not a regular file.");
  const permissions = lstatSync(passphraseFile);
  if (!permissions.isFile() || (permissions.mode & 0o077) !== 0 || permissions.size > 1024)
    throw new Error("Passphrase file must be a private regular file (chmod 600) and no larger than 1 KB.");
  const password = readFileSync(passphraseFile, "utf8").replace(/\r?\n$/, "");
  const result = await restoreBackup({
    archive: readFileSync(archivePath), password,
    ...(postgres ? {
      databaseUrl: process.env.DATABASE_URL,
      namespacePrefix: third,
      settingsKey: process.env.MINUTE_BOOK_SETTINGS_KEY,
    } : { destination: target }),
  });
  if (postgres)
    console.log(`Restored three PostgreSQL schemas for namespace ${result.namespacePrefix}. Select MINUTE_BOOK_NAMESPACE=${result.namespacePrefix} only after stopping the old app. Keep the destination MINUTE_BOOK_SETTINGS_KEY, sign in again, test the Woo connection and refresh the catalogue.`);
  else
    console.log(`Restored ${result.files.length} files into ${result.directory}. Stop the server before selecting this data directory. Sign in again after restart.`);
} catch (error) {
  console.error(error.status || error.message?.startsWith("Usage:") ? error.message : "Restore failed. Check the backup, protected passphrase file and new destination.");
  process.exitCode = 1;
}
