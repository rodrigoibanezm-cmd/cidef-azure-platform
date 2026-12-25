import { createHash } from 'node:crypto';
import { parseFechaFactura } from '../../../lib/ventas/parseFechaFactura.js';
import { validDate } from './source-io.js';
import { queryDb } from './db.js';

const ENV = 'SALES_LOADER_COMMERCIAL_DATE_ADJUSTMENTS';
const nonempty = value => typeof value === 'string' && value.trim() === value && value.length > 0;
const identity = row => String(row.nro_vin_chasis ?? '').trim().toUpperCase();
const invoice = row => String(row.factura ?? '').trim();

export function readSalesDateAdjustments(value = process.env[ENV]) {
  if (!value) throw Error('Missing commercial date configuration: ' + ENV);
  const records = JSON.parse(value);
  if (!Array.isArray(records) || !records.length) throw Error('Invalid commercial date configuration');
  const ids = new Set(), invoices = new Set();
  const normalized = records.map((r, i) => {
    if (!r || !nonempty(r.id) || !/^[A-HJ-NPR-Z0-9]{17}$/.test(r.vin) ||
        !nonempty(r.factura) || !validDate(r.to) ||
        !(r.from === null || validDate(r.from)) || r.from === r.to ||
        ids.has(r.id) || invoices.has(r.vin + '|' + r.factura)) {
      throw Error('Invalid or duplicate commercial date rule at index ' + i);
    }
    ids.add(r.id);
    invoices.add(r.vin + '|' + r.factura);
    // from=null is reserved for historical invoice identity already reconciled
    // against the existing operational override; no original date is invented.
    return { id: r.id, vin: r.vin, factura: r.factura, from: r.from, to: r.to };
  });
  return normalized.sort((a, b) => a.id.localeCompare(b.id));
}

export function salesDateAdjustmentSignature(records) {
  return createHash('sha256').update(JSON.stringify(records)).digest('hex');
}

export function planCommercialDateAdjustments(records, rows) {
  const byId = new Map();
  for (const row of rows) {
    if (byId.has(String(row.id))) throw Error('Duplicate source ID in commercial date reconciliation');
    byId.set(String(row.id), row);
  }
  const changes = [];
  let alreadyCorrect = 0;
  for (const [i, rule] of records.entries()) {
    const row = byId.get(rule.id);
    if (!row || identity(row) !== rule.vin || invoice(row) !== rule.factura) {
      throw Error('Commercial date identity mismatch at rule ' + i);
    }
    const parsed = parseFechaFactura(row.fecha_factura);
    if (!parsed?.date || parsed.error) throw Error('Invalid commercial source date at rule ' + i);
    const day = parsed.date.toISOString().slice(0, 10);
    if (day === rule.to) { alreadyCorrect++; continue; }
    if (rule.from !== null && day !== rule.from) throw Error('Unexpected original date at rule ' + i);
    changes.push({ id: rule.id, vin: rule.vin, factura: rule.factura,
      previous: row.fecha_factura, corrected: rule.to + ' 00:00:00' });
  }
  return { changes, alreadyCorrect };
}

export async function applySalesDateAdjustments(records, execute = queryDb) {
  const rows = await execute(
    'SELECT id,nro_vin_chasis,factura,fecha_factura FROM public.ventas_raw WHERE id::text = ANY($1::text[])',
    [records.map(r => r.id)]);
  const { changes, alreadyCorrect } = planCommercialDateAdjustments(records, rows);
  if (changes.length) {
    const updated = await execute(
      "UPDATE public.ventas_raw AS t SET fecha_factura = p.corrected " +
      "FROM jsonb_to_recordset($1::jsonb) AS p(id text, vin text, factura text, previous text, corrected text) " +
      "WHERE t.id::text=p.id AND upper(btrim(t.nro_vin_chasis))=p.vin AND btrim(t.factura)=p.factura " +
      "AND t.fecha_factura IS NOT DISTINCT FROM p.previous RETURNING t.id::text AS id",
      [JSON.stringify(changes)]);
    const expected = new Set(changes.map(r => r.id));
    if (updated.length !== changes.length || updated.some(r => !expected.delete(r.id)) || expected.size) {
      throw Error('Commercial date reconciliation update mismatch');
    }
  }
  return { configured: records.length, changed: changes.length, alreadyCorrect,
    configSha256: salesDateAdjustmentSignature(records) };
}
