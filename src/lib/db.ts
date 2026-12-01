import { Pool } from "pg";

const connectionString =
  process.env.DATABASE_URL ??
  "postgres://root@/relaypost_dev?host=/var/run/postgresql";

export const pool = new Pool({ connectionString, max: 10 });

export async function closePool(): Promise<void> {
  await pool.end();
}
