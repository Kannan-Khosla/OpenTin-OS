import { createApp } from "../server/index.mjs";
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for a Heroku release.");
try {
  const app = await createApp();
  await app.close();
  console.log("Minute Book database migrations are ready.");
} catch (error) {
  // Driver errors can contain connection details; keep deployment output private.
  console.error("Minute Book migration failed:", error.code || error.name);
  process.exitCode = 1;
}
