import { pool } from "./db";
import { SCHEMA_SQL } from "./schema";

async function main(): Promise<void> {
  await pool.query(SCHEMA_SQL);
  await pool.query(`DELETE FROM tenants WHERE name = 'Demo Shop'`);
  const tenant = await pool.query(
    `INSERT INTO tenants (name, rate_limit_per_minute) VALUES ('Demo Shop', 100)
     RETURNING id`,
  );
  const tenantId = tenant.rows[0].id;
  await pool.query(
    `INSERT INTO templates (tenant_id, key, channel, subject, body)
     VALUES ($1, 'order_shipped', 'sms', NULL,
             'Hi {{name}}, your order {{orderId}} has shipped.')
     ON CONFLICT (tenant_id, key, channel) DO NOTHING`,
    [tenantId],
  );
  await pool.query(
    `INSERT INTO templates (tenant_id, key, channel, subject, body)
     VALUES ($1, 'order_shipped', 'email', 'Order {{orderId}} shipped',
             'Hi {{name}}, your order {{orderId}} has shipped. Track it any time in your account.')
     ON CONFLICT (tenant_id, key, channel) DO NOTHING`,
    [tenantId],
  );
  console.log(`seeded tenant ${tenantId} with order_shipped templates`);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
