import { createHash } from 'node:crypto';
import XLSX from 'xlsx';
import { SOURCE_PREFIXES, validDate, inspectDay, withSourceContext, downloadBlobObject, createContainer } from './source-io.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const digest = value => sha(JSON.stringify(value));
const schema = 'sales_raw_mirror_v01';
const format = 1;
const lock = "SELECT pg_advisory_xact_lock(hashtext('sales_raw_mirror_v01'))";

// Same manifest shape as inspectDay. Include legacy compact names and intraday
// sequences; never select Sin_Dealers or infer a snapshot for an absent day.
export function identifyMirrorSource(key) {
  const prefix = SOURCE_PREFIXES.find(p => key.startsWith(p));
  if (!prefix) return null;
  const suffix = key.slice(prefix.length);
  const m = suffix.match(/^(\d{4})_(\d{2})_(\d{2})(?:_([1-9]\d*))?\.xlsx$/)
    ?? suffix.match(/^(\d{4})(\d{2})(\d{2})\.xlsx$/);
  if (!m) return null;
  const date = m.slice(1, 4).join('-');
  return validDate(date) ? { prefix, date } : null;
}

export async function mirrorManifest(container, { dates, from, to }) {
  if (dates) {
    if (!dates.length || dates.some(d => !validDate(d)) || new Set(dates).size !== dates.length || from || to)
      throw Error('INVALID_MIRROR_DATES');
    const files = [];
    for (const date of [...dates].sort())
      for (const file of await inspectDay(container, date)) files.push({ ...file, date });
    return files;
  }
  if (!validDate(from) || !validDate(to) || from > to) throw Error('INVALID_MIRROR_RANGE');
  const files = [];
  for (const prefix of SOURCE_PREFIXES) {
    for await (const blob of container.listBlobsFlat({ prefix })) {
      const source = identifyMirrorSource(blob.name);
      if (!source || source.date < from || source.date > to) continue;
      const p = await container.getBlobClient(blob.name).getProperties();
      if (!p.etag || !p.contentLength) throw Error('INVALID_MIRROR_SOURCE');
      files.push({ Key: blob.name, ETag: p.etag, LastModified: p.lastModified,
        size: p.contentLength, ...source });
    }
  }
  if (!files.length) throw Error('NO_MIRROR_SOURCES');
  return files.sort((a, b) => a.date.localeCompare(b.date) || a.Key.localeCompare(b.Key));
}

// Store actual cells by 1-based column, without header normalization, coercion,
// business filters, or duplicate removal. Empty rows are explicit. Blob is
// the byte-exact source for workbook features outside the tabular contract.
export function parseMirrorWorkbook(buffer) {
  if (buffer.subarray(0, 4).toString('hex') !== '504b0304') throw Error('MIRROR_NOT_XLSX');
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: false,
    cellFormula: true, cellNF: true, cellText: true, sheetStubs: true });
  const sheets = workbook.SheetNames.map((name, index) => {
    const sheet = workbook.Sheets[name];
    if (!sheet) throw Error('MIRROR_SHEET_UNREADABLE');
    const ref = sheet['!ref'] ?? null;
    const range = ref ? XLSX.utils.decode_range(ref) : null;
    const rows = range ? Array.from({ length: range.e.r - range.s.r + 1 }, () => []) : [];
    // Iterate actual cells, not the Cartesian product of an Excel used range.
    for (const address of Object.keys(sheet)) {
      if (address.startsWith('!')) continue;
      const { r, c } = XLSX.utils.decode_cell(address);
      if (!range || r < range.s.r || r > range.e.r || c < range.s.c || c > range.e.c)
        throw Error('MIRROR_CELL_OUTSIDE_RANGE');
      const cell = sheet[address];
      const value = {};
      for (const field of ['t', 'v', 'w', 'z', 'f', 'F', 'D'])
        if (cell[field] !== undefined) value[field] = cell[field];
      rows[r - range.s.r].push([c + 1, value]);
    }
    for (const row of rows) row.sort((a, b) => a[0] - b[0]);
    return { index: index + 1, name, ref, firstRow: range ? range.s.r + 1 : 1,
      hidden: workbook.Workbook?.Sheets?.[index]?.Hidden ?? 0, rows };
  });
  if (!sheets.length) throw Error('MIRROR_WORKBOOK_EMPTY');
  return { date1904: !!workbook.Workbook?.WBProps?.date1904, sheets };
}

// No grants to the existing RAW/MCP roles. Run as a dedicated, non-shared
// owner. Reject inherited default ACL grants instead of silently exposing PII.
export async function initializeMirror(client) {
  await client.query('BEGIN');
  try {
    await client.query(lock);
    const { rows: [namespace] } = await client.query(
      'SELECT nspowner=(SELECT oid FROM pg_roles WHERE rolname=current_user) owned FROM pg_namespace WHERE nspname=$1', [schema]);
    if (namespace && !namespace.owned) throw Error('MIRROR_ACCESS_NOT_PRIVATE');
    if (!namespace) await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${schema}.workbook (
        hash text NOT NULL, format smallint NOT NULL, date1904 boolean NOT NULL,
        PRIMARY KEY(hash,format)
      );
      CREATE TABLE IF NOT EXISTS ${schema}.row_payload (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        hash text UNIQUE NOT NULL, cells jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ${schema}.sheet (
        workbook_hash text NOT NULL, format smallint NOT NULL,
        sheet_index integer NOT NULL, sheet_name text NOT NULL, used_range text,
        first_row integer NOT NULL, hidden smallint NOT NULL,
        row_ids bigint[] NOT NULL,
        PRIMARY KEY(workbook_hash,format,sheet_index),
        FOREIGN KEY(workbook_hash,format) REFERENCES ${schema}.workbook(hash,format)
      );
      CREATE TABLE IF NOT EXISTS ${schema}.manifest (
        account text NOT NULL, container text NOT NULL, blob_key text NOT NULL,
        etag text NOT NULL, source_date date NOT NULL, source_prefix text NOT NULL,
        last_modified timestamptz NOT NULL, bytes bigint NOT NULL,
        workbook_hash text NOT NULL, format smallint NOT NULL,
        imported_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(account,container,blob_key,etag,format),
        FOREIGN KEY(workbook_hash,format) REFERENCES ${schema}.workbook(hash,format)
      );
      CREATE OR REPLACE VIEW ${schema}.source_rows WITH (security_invoker=true) AS
        SELECT m.*, w.date1904, s.sheet_index, s.sheet_name, s.used_range, s.hidden,
          (s.first_row + r.ordinality - 1) AS row_number, p.cells
        FROM ${schema}.manifest m
        JOIN ${schema}.workbook w ON (m.workbook_hash,m.format)=(w.hash,w.format)
        JOIN ${schema}.sheet s ON (m.workbook_hash,m.format)=(s.workbook_hash,s.format)
        CROSS JOIN LATERAL unnest(s.row_ids) WITH ORDINALITY r(id,ordinality)
        JOIN ${schema}.row_payload p ON p.id=r.id;
      REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM PUBLIC;
      REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${schema} FROM PUBLIC;
    `);
    const { rows: [access] } = await client.query(`
      WITH objects AS (
        SELECT nspowner owner, coalesce(nspacl, acldefault('n',nspowner)) acl
        FROM pg_namespace WHERE nspname=$1
        UNION ALL
        SELECT relowner, coalesce(relacl,acldefault(
          CASE WHEN relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,relowner))
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND relkind IN ('r','v','S')
      )
      SELECT bool_and(owner=(SELECT oid FROM pg_roles WHERE rolname=current_user)
        AND NOT EXISTS(SELECT 1 FROM aclexplode(acl) a WHERE a.grantee<>owner)) AS private
      FROM objects`, [schema]);
    if (!access?.private) throw Error('MIRROR_ACCESS_NOT_PRIVATE');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function storeSheet(client, hash, sheet) {
  const ids = [];
  // Bounded batches; no repeated cell values in PostgreSQL, even when different
  // files or positions share them. Identical rows still have distinct ordinals.
  for (let offset = 0; offset < sheet.rows.length; offset += 500) {
    const batch = sheet.rows.slice(offset, offset + 500).map(cells => ({ hash: digest(cells), cells }));
    const unique = [...new Map(batch.map(row => [row.hash, row])).values()];
    const input = JSON.stringify(unique);
    await client.query(`INSERT INTO ${schema}.row_payload(hash,cells)
      SELECT i.hash,i.cells FROM jsonb_to_recordset($1::jsonb) AS i(hash text,cells jsonb)
      WHERE NOT EXISTS (SELECT 1 FROM ${schema}.row_payload p WHERE p.hash=i.hash)
      ON CONFLICT(hash) DO NOTHING`, [input]);
    const { rows } = await client.query(`SELECT p.id::text,p.hash
      FROM jsonb_to_recordset($1::jsonb) AS i(hash text,cells jsonb)
      JOIN ${schema}.row_payload p ON p.hash=i.hash AND p.cells=i.cells`, [input]);
    if (rows.length !== unique.length) throw Error('MIRROR_ROW_PARITY_FAILED');
    const byHash = new Map(rows.map(row => [row.hash, row.id]));
    ids.push(...batch.map(row => byHash.get(row.hash)));
  }
  await client.query(`INSERT INTO ${schema}.sheet
    (workbook_hash,format,sheet_index,sheet_name,used_range,first_row,hidden,row_ids)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::bigint[])`,
  [hash, format, sheet.index, sheet.name, sheet.ref, sheet.firstRow, sheet.hidden, ids]);
}

export async function mirrorFile(client, container, file) {
  const source = identifyMirrorSource(file.Key);
  if (!source || source.date !== file.date || source.prefix !== file.prefix ||
      !file.ETag || !Number.isSafeInteger(file.size) || file.size <= 0 ||
      !file.LastModified || !container.containerName) throw Error('INVALID_MIRROR_MANIFEST');
  const account = new URL(container.url).hostname;
  const identity = [account, container.containerName, file.Key, file.ETag, format];
  await client.query('BEGIN');
  try {
    await client.query(lock);
    const { rows: [previous] } = await client.query(`SELECT bytes::text FROM ${schema}.manifest
      WHERE (account,container,blob_key,etag,format)=($1,$2,$3,$4,$5)`, identity);
    if (previous) {
      if (Number(previous.bytes) !== file.size) throw Error('MIRROR_MANIFEST_CONFLICT');
      await client.query('COMMIT');
      return { status: 'ALREADY_MIRRORED' };
    }
    const buffer = await withSourceContext({ container, files: [file], date: source.date },
      () => downloadBlobObject(file.Key));
    if (buffer.length !== file.size) throw Error('MIRROR_SIZE_MISMATCH');
    const hash = sha(buffer);
    const { rows: existing } = await client.query(`SELECT 1 FROM ${schema}.workbook
      WHERE hash=$1 AND format=$2`, [hash, format]);
    if (!existing.length) {
      const workbook = parseMirrorWorkbook(buffer);
      await client.query(`INSERT INTO ${schema}.workbook VALUES($1,$2,$3)`, [hash, format, workbook.date1904]);
      for (const sheet of workbook.sheets) await storeSheet(client, hash, sheet);
    }
    await client.query(`INSERT INTO ${schema}.manifest
      (account,container,blob_key,etag,format,source_date,source_prefix,last_modified,bytes,workbook_hash)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [...identity, source.date, source.prefix, file.LastModified, file.size, hash]);
    await client.query('COMMIT');
    return { status: existing.length ? 'CONTENT_REUSED' : 'MIRRORED' };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function runSalesRawMirror({ client, container, files, log = () => {}, initialize = true }) {
  if (initialize) await initializeMirror(client);
  const result = {};
  for (const file of files) {
    const { status } = await mirrorFile(client, container, file);
    result[status] = (result[status] ?? 0) + 1;
    log({ date: file.date, source: file.prefix, status });
  }
  return result;
}


/** Daily discovery: list metadata only, compare once against the existing manifest.
 * A late historical file or correction is eligible; there is no date watermark
 * that could lose it. Already loaded ETags never trigger a HEAD or XLS download.
 */
export async function incrementalMirrorManifest(client, container) {
  const account = new URL(container.url).hostname;
  const { rows } = await client.query(`SELECT blob_key,etag,bytes::text
    FROM ${schema}.manifest WHERE account=$1 AND container=$2 AND format=$3`,
    [account, container.containerName, format]);
  // Azure LIST may omit the surrounding quotes returned by GET Properties.
  const etagKey = etag => etag.replace(/^"|"$/g, '');
  const known = new Map(rows.map(r => [JSON.stringify([r.blob_key,etagKey(r.etag)]), Number(r.bytes)]));
  const files = [];
  let observed = 0;
  for (const prefix of SOURCE_PREFIXES) {
    for await (const blob of container.listBlobsFlat({ prefix })) {
      const source = identifyMirrorSource(blob.name);
      if (!source) continue;
      const p = blob.properties;
      if (!p?.etag || !Number.isSafeInteger(p.contentLength) || p.contentLength <= 0 || !p.lastModified)
        throw Error('INVALID_MIRROR_SOURCE_METADATA');
      observed++;
      const identity = JSON.stringify([blob.name,etagKey(p.etag)]);
      if (known.has(identity)) {
        if (known.get(identity) !== p.contentLength) throw Error('MIRROR_MANIFEST_CONFLICT');
        continue;
      }
      // Only changed/new files need the authoritative properties/ETag used
      // by the existing conditional downloader and historical manifest.
      const latest = await container.getBlobClient(blob.name).getProperties();
      if (!latest.etag || etagKey(latest.etag) !== etagKey(p.etag) ||
          latest.contentLength !== p.contentLength || !latest.lastModified)
        throw Error('MIRROR_SOURCE_CHANGED_DURING_LIST');
      files.push({ Key: blob.name, ETag: latest.etag, LastModified: latest.lastModified,
        size: latest.contentLength, ...source });
    }
  }
  if (!observed) throw Error('NO_MIRROR_SOURCES');
  files.sort((a,b) => a.date.localeCompare(b.date) || a.Key.localeCompare(b.Key));
  return { files, observed, unchanged: observed-files.length };
}

/** Existing Job connection, switched only on a separate disposable client.
 * This automatic path requires the provisioned owner/schema; no DDL or grants.
 */
export async function refreshIncrementalSalesRawMirror({ pool, container = createContainer(), log = () => {} }) {
  const client = await pool.connect();
  try {
    await client.query('SET ROLE sales_raw_mirror_owner');
    const { rows: [access] } = await client.query(
      `SELECT r.rolname='sales_raw_mirror_owner' AND n.nspowner=r.oid
        AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls
          OR pg_has_role(r.oid,'pg_read_all_data','MEMBER')
          OR pg_has_role(r.oid,'pg_write_all_data','MEMBER')) AS allowed
        FROM pg_roles r JOIN pg_namespace n ON n.nspname=$1 WHERE r.rolname=current_user`, [schema]);
    if (!access?.allowed) throw Error('MIRROR_OWNER_REQUIRED');
    const { files, observed, unchanged } = await incrementalMirrorManifest(client, container);
    log({ status: 'MANIFEST', observed, unchanged, pending: files.length });
    const result = await runSalesRawMirror({ client, container, files, log, initialize: false });
    return { observed, unchanged, pending: files.length, ...result };
  } finally {
    // Never return a connection with changed role (or failed transaction) to the pool.
    client.release(true);
  }
}
