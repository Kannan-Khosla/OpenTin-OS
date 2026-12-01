import { randomBytes } from "node:crypto";
import { openDatabase } from "../server/database.mjs";
export function fixtureDatabase() {
  const databaseUrl = process.env.MINUTE_BOOK_TEST_DATABASE_URL;
  const namespacePrefix = `mbapi_${randomBytes(12).toString("hex")}`;
  return {
    options: {
      databaseUrl,
      namespacePrefix,
      settingsKey: randomBytes(32).toString("base64")
    },
    async cleanup() {
      if (!databaseUrl) return;
      const db = await openDatabase({
        databaseUrl,
        namespace: `${namespacePrefix}_demo`
      });
      try {
        for (const suffix of ["demo", "store", "auth"]) await db.exec(`DROP SCHEMA IF EXISTS "${namespacePrefix}_${suffix}" CASCADE`);
      } finally {
        await db.close();
      }
    }
  };
}
