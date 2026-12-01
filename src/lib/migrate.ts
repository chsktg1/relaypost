import { pool } from "./db";
import { SCHEMA_SQL } from "./schema";

async function main(): Promise<void> {
  await pool.query(SCHEMA_SQL);
  console.log("relaypost schema applied");
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
