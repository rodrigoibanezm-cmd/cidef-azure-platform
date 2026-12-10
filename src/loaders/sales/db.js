import { randomUUID } from 'node:crypto';
import { azureCompatibleSql } from '../../../lib/azure-postgres.js';
import { sourceContext } from './source-io.js';

const RAW_TABLES = new Set(['vehiculos_raw', 'ventas_raw', 'notas_venta_raw', 'notas_credito_raw']);
export const quoteIdent = value => '"' + String(value).replaceAll('"', '""') + '"';

export async function queryDb(sql, params = []) {
  // Never retry individual statements inside a transaction (especially append-only inserts).
  return (await sourceContext().client.query(azureCompatibleSql(sql), params)).rows;
}

async function columns(table) {
  return queryDb(`SELECT a.attname AS name, format_type(a.atttypid,a.atttypmod) AS type
    FROM pg_attribute a WHERE a.attrelid=to_regclass($1) AND a.attnum>0 AND NOT a.attisdropped
    ORDER BY a.attnum`, ['public.' + table]);
}

export async function beginTableSnapshot(tableName, names) {
  if (!RAW_TABLES.has(tableName) || !names.length) throw new Error('Invalid SALES RAW target/columns');
  const staging = tableName + '__loading_' + randomUUID().replaceAll('-', '');
  await queryDb(`CREATE TABLE ${quoteIdent(staging)} (${names.map(n => quoteIdent(n) + ' text').join(',')})`);
  return { tableName, staging, columns: names };
}

export async function appendTableRows(snapshot, rows) {
  const batchSize = Math.max(1, Math.min(500, Math.floor(8000 / snapshot.columns.length)));
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    const values = batch.flat();
    const tuples = batch.map((row, i) => '(' + row.map((_, j) => '$' + (i * snapshot.columns.length + j + 1)).join(',') + ')');
    await queryDb(`INSERT INTO ${quoteIdent(snapshot.staging)} (${snapshot.columns.map(quoteIdent).join(',')}) VALUES ${tuples.join(',')}`, values);
  }
  return { rowsLoaded: rows.length, batchSize };
}

export async function commitTableSnapshot(snapshot) {
  const target = await columns(snapshot.tableName);
  const stage = await columns(snapshot.staging);
  if (!target.length) throw new Error('Required Azure RAW table missing: ' + snapshot.tableName);
  const types = new Map(target.map(c => [c.name, c.type]));
  const missing = stage.filter(c => !types.has(c.name));
  if (missing.length) throw new Error('Azure RAW schema mismatch: ' + missing.map(c => c.name).join(','));
  const names = stage.map(c => c.name);
  // A reduced SALES workbook is a partial refresh, not a complete historical snapshot.
  if (snapshot.tableName === 'ventas_raw') {
    if (!names.includes('id')) throw new Error('SALES merge requires source id');
    const [source] = await queryDb(`SELECT count(*)::int AS total, count(DISTINCT id)::int AS unique_ids
      FROM ${quoteIdent(snapshot.staging)} WHERE id IS NOT NULL AND btrim(id) <> ''`);
    const [all] = await queryDb(`SELECT count(*)::int AS total FROM ${quoteIdent(snapshot.staging)}`);
    const [existing] = await queryDb(`SELECT count(*)::int AS total, count(DISTINCT id)::int AS unique_ids
      FROM public.ventas_raw WHERE id IS NOT NULL AND btrim(id::text) <> ''`);
    const [current] = await queryDb('SELECT count(*)::int AS total FROM public.ventas_raw');
    if (source.total !== all.total || source.unique_ids !== all.total ||
        existing.total !== current.total || existing.unique_ids !== current.total) {
      throw new Error('SALES merge blocked: null or duplicate source id');
    }
    const mutable = names.filter(n => n !== 'id');
    const updates = mutable.map(n => `${quoteIdent(n)} = s.${quoteIdent(n)}::${types.get(n)}`).join(',');
    const changed = mutable.map(n => `t.${quoteIdent(n)} IS DISTINCT FROM s.${quoteIdent(n)}::${types.get(n)}`).join(' OR ');
    if (mutable.length) await queryDb(`UPDATE public.ventas_raw AS t SET ${updates}
      FROM ${quoteIdent(snapshot.staging)} AS s
      WHERE t.id::text = s.id AND (${changed})`);
    await queryDb(`INSERT INTO public.ventas_raw (${names.map(quoteIdent).join(',')})
      SELECT ${names.map(n => `s.${quoteIdent(n)}::${types.get(n)}`).join(',')}
      FROM ${quoteIdent(snapshot.staging)} AS s
      WHERE NOT EXISTS (SELECT 1 FROM public.ventas_raw AS t WHERE t.id::text = s.id)`);
  } else if (snapshot.tableName === 'vehiculos_raw' &&
             names.includes('vin_chasis') && target.every(field => names.includes(field.name))) {
    // The staging inventory already includes historical VINs and preserved RVM columns.
    // If VIN identities are ambiguous, use the existing full-snapshot semantics.
    const stage = quoteIdent(snapshot.staging);
    const targetTable = 'public.vehiculos_raw';
    const [integrity] = await queryDb(`
      SELECT
        (SELECT count(*)-count(DISTINCT upper(btrim(vin_chasis)))
           FROM ${stage} WHERE nullif(btrim(vin_chasis),'') IS NOT NULL) AS stage_duplicates,
        (SELECT count(*)-count(DISTINCT upper(btrim(vin_chasis)))
           FROM ${targetTable} WHERE nullif(btrim(vin_chasis),'') IS NOT NULL) AS target_duplicates
    `);
    if (Number(integrity.stage_duplicates) || Number(integrity.target_duplicates)) {
      await queryDb(`DELETE FROM ${targetTable}`);
      await queryDb(`INSERT INTO ${targetTable} (${names.map(quoteIdent).join(',')})
        SELECT ${names.map(n => `s.${quoteIdent(n)}::${types.get(n)}`).join(',')} FROM ${stage} s`);
    } else {
      const mutable = names.map(n => `${quoteIdent(n)} = s.${quoteIdent(n)}::${types.get(n)}`).join(',');
      const changed = names.map(n => `t.${quoteIdent(n)} IS DISTINCT FROM s.${quoteIdent(n)}::${types.get(n)}`).join(' OR ');
      await queryDb(`UPDATE ${targetTable} t SET ${mutable}
        FROM ${stage} s
        WHERE nullif(btrim(s.vin_chasis),'') IS NOT NULL
          AND upper(btrim(t.vin_chasis)) = upper(btrim(s.vin_chasis))
          AND (${changed})`);
      await queryDb(`INSERT INTO ${targetTable} (${names.map(quoteIdent).join(',')})
        SELECT ${names.map(n => `s.${quoteIdent(n)}::${types.get(n)}`).join(',')}
        FROM ${stage} s WHERE nullif(btrim(s.vin_chasis),'') IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM ${targetTable} t
            WHERE upper(btrim(t.vin_chasis)) = upper(btrim(s.vin_chasis)))`);
      // Rows without a VIN cannot be matched; preserve existing snapshot behavior for them.
      await queryDb(`DELETE FROM ${targetTable} WHERE nullif(btrim(vin_chasis),'') IS NULL`);
      await queryDb(`INSERT INTO ${targetTable} (${names.map(quoteIdent).join(',')})
        SELECT ${names.map(n => `s.${quoteIdent(n)}::${types.get(n)}`).join(',')}
        FROM ${stage} s WHERE nullif(btrim(s.vin_chasis),'') IS NULL`);
    }
  } else if (snapshot.tableName === 'notas_venta_raw') {
    // Replace the covered creation interval; retain only invoiced historical NV
    // groups outside that interval, never resurrect missing open notes.
    const table = 'public.notas_venta_raw', st = quoteIdent(snapshot.staging);
    const day = c => `CASE WHEN btrim(${c}) ~ '^[0-9]+([.][0-9]+)?
    await queryDb(`DELETE FROM public.${quoteIdent(snapshot.tableName)}`);
    await queryDb(`INSERT INTO public.${quoteIdent(snapshot.tableName)} (${names.map(quoteIdent).join(',')})
      SELECT ${names.map(n => `${quoteIdent(n)}::${types.get(n)}`).join(',')} FROM ${quoteIdent(snapshot.staging)}`);
  }
  await queryDb(`DROP TABLE ${quoteIdent(snapshot.staging)}`);
}

export async function abortTableSnapshot() {
  // The daily transaction owns staging lifecycle. Its rollback removes staging too.
}

export async function replaceTableSnapshot(tableName, names, rows) {
  if (!rows.length) throw new Error('Empty SALES snapshot blocked: ' + tableName);
  const snapshot = await beginTableSnapshot(tableName, names);
  const result = await appendTableRows(snapshot, rows);
  await commitTableSnapshot(snapshot);
  return result;
}

export async function appendTableData(tableName, names, rows) {
  if (tableName !== 'notas_credito_raw') throw new Error('Only credit notes permit historical append');
  const target = await columns(tableName);
  const types = new Map(target.map(c => [c.name, c.type]));
  if (!target.length || names.some(n => !types.has(n))) throw new Error('Credit-note RAW schema mismatch');
  const batchSize = Math.max(1, Math.min(500, Math.floor(8000 / names.length)));
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    const tuples = batch.map((row, i) => '(' + row.map((_, j) => '$' + (i * names.length + j + 1) + '::' + types.get(names[j])).join(',') + ')');
    await queryDb(`INSERT INTO public.${quoteIdent(tableName)} (${names.map(quoteIdent).join(',')}) VALUES ${tuples.join(',')}`, batch.flat());
  }
  return { rowsLoaded: rows.length, batchSize };
}
 THEN floor(btrim(${c})::numeric) END`;
    const [range] = await queryDb(`SELECT min(${day('fecha_creacion_nv')}) AS first_day,
      count(*) FILTER (WHERE ${day('fecha_creacion_nv')} IS NULL OR nullif(btrim(nota_de_venta),'') IS NULL) AS invalid
      FROM ${st}`);
    if (!range.first_day || Number(range.invalid)) throw Error('Invalid NV snapshot coverage');
    await queryDb(`DELETE FROM ${table} n WHERE EXISTS (
      SELECT 1 FROM ${st} s WHERE btrim(s.nota_de_venta)=btrim(n.nota_de_venta))
      OR btrim(n.nota_de_venta) IN (
        SELECT btrim(nota_de_venta) FROM ${table} GROUP BY 1
        HAVING max(coalesce(${day('fecha_creacion_nv')}, $1::numeric)) >= $1::numeric
        OR NOT bool_and(coalesce(${day('fecha_factura')},0)>0)
      )`, [range.first_day]);
    await queryDb(`INSERT INTO ${table} (${names.map(quoteIdent).join(',')})
      SELECT ${names.map(n => `${quoteIdent(n)}::${types.get(n)}`).join(',')} FROM ${st}`);
  } else {
    // Existing snapshot semantics remain unchanged for non-SALES tables.
    await queryDb(`DELETE FROM public.${quoteIdent(snapshot.tableName)}`);
    await queryDb(`INSERT INTO public.${quoteIdent(snapshot.tableName)} (${names.map(quoteIdent).join(',')})
      SELECT ${names.map(n => `${quoteIdent(n)}::${types.get(n)}`).join(',')} FROM ${quoteIdent(snapshot.staging)}`);
  }
  await queryDb(`DROP TABLE ${quoteIdent(snapshot.staging)}`);
}

export async function abortTableSnapshot() {
  // The daily transaction owns staging lifecycle. Its rollback removes staging too.
}

export async function replaceTableSnapshot(tableName, names, rows) {
  if (!rows.length) throw new Error('Empty SALES snapshot blocked: ' + tableName);
  const snapshot = await beginTableSnapshot(tableName, names);
  const result = await appendTableRows(snapshot, rows);
  await commitTableSnapshot(snapshot);
  return result;
}

export async function appendTableData(tableName, names, rows) {
  if (tableName !== 'notas_credito_raw') throw new Error('Only credit notes permit historical append');
  const target = await columns(tableName);
  const types = new Map(target.map(c => [c.name, c.type]));
  if (!target.length || names.some(n => !types.has(n))) throw new Error('Credit-note RAW schema mismatch');
  const batchSize = Math.max(1, Math.min(500, Math.floor(8000 / names.length)));
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    const tuples = batch.map((row, i) => '(' + row.map((_, j) => '$' + (i * names.length + j + 1) + '::' + types.get(names[j])).join(',') + ')');
    await queryDb(`INSERT INTO public.${quoteIdent(tableName)} (${names.map(quoteIdent).join(',')}) VALUES ${tuples.join(',')}`, batch.flat());
  }
  return { rowsLoaded: rows.length, batchSize };
}
