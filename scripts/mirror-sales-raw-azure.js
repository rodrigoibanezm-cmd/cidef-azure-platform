import { parseArgs } from 'node:util';
import pg from 'pg';
import { createContainer } from '../src/loaders/sales/source-io.js';
import { mirrorManifest, runSalesRawMirror } from '../src/loaders/sales/raw-mirror.js';

async function main() {
  const { values } = parseArgs({ options: {
    dates: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
    apply: { type: 'boolean', default: false },
  } });
  const container = createContainer();
  const files = await mirrorManifest(container, { dates: values.dates?.split(','), from: values.from, to: values.to });
  // Dry-run lists only metadata. Do not connect to PostgreSQL or download rows.
  console.log(JSON.stringify({ status: 'MANIFEST', files: files.map(f => ({
    key: f.Key, etag: f.ETag, date: f.date, bytes: f.size,
  })) }));
  if (!values.apply) return;
  const connection = process.env.SALES_RAW_MIRROR_DATABASE_URL;
  if (!connection || !new URL(connection).hostname.endsWith('.postgres.database.azure.com'))
    throw Error('DEDICATED_MIRROR_DATABASE_URL_REQUIRED');
  // Separate credentials: never fall back to the shared SALES/P1 database role.
  const client = new pg.Client({ connectionString: connection, ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 10000, statement_timeout: 120000 });
  await client.connect();
  try {
    const {rows:[role]} = await client.query(`SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls
      OR pg_has_role(current_user,'pg_read_all_data','MEMBER')
      OR pg_has_role(current_user,'pg_write_all_data','MEMBER') AS privileged
      FROM pg_roles WHERE rolname=current_user`);
    if (!role || role.privileged) throw Error('DEDICATED_UNPRIVILEGED_MIRROR_ROLE_REQUIRED');
    const result = await runSalesRawMirror({ client, container, files, log: x => console.log(JSON.stringify(x)) });
    console.log(JSON.stringify({ status: 'COMPLETED', ...result }));
  } finally { await client.end(); }
}
main().catch(error => {
  // Provider/SQL/parser details can contain personal data or secrets.
  console.error(JSON.stringify({ status: 'FAILED', code: error.code ?? (/^[A-Z_]+$/.test(error.message ?? '') ? error.message : error.name) }));
  process.exitCode = 1;
});
