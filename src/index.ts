import { buildApp } from "./server";
import { LogProvider } from "./lib/providers";
import { pool } from "./lib/db";
import { SCHEMA_SQL } from "./lib/schema";
import { processDue } from "./lib/service";

async function main(): Promise<void> {
  await pool.query(SCHEMA_SQL);
  const provider = new LogProvider();
  const app = buildApp({
    provider,
    callbackSecret: process.env.CALLBACK_SECRET ?? "dev-secret",
  });
  const port = Number(process.env.PORT ?? 3200);
  await app.listen({ port, host: "0.0.0.0" });
  console.log(`relaypost listening on ${port}`);

  // Simple polling worker: claim and send due messages every 5 seconds.
  setInterval(() => {
    processDue(provider).catch((err) => console.error("worker error", err));
  }, 5000);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
