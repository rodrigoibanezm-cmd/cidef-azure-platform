import { parseFechaFactura } from './parseFechaFactura.js';

// Operational configuration, not source data. Same JSON contract as RAW MCP.
export function parseCommercialDateAdjustments(value = process.env.SALES_COMMERCIAL_DATE_ADJUSTMENTS) {
  const entries = value ? JSON.parse(value) : [];
  if (!Array.isArray(entries)) throw new Error('INVALID_COMMERCIAL_DATE_ADJUSTMENTS');
  const keys = new Set();
  for (const e of entries) {
    if (!e || !/^[A-HJ-NPR-Z0-9]{17}$/.test(e.vin) ||
        ![e.from,e.to].every(d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) &&
          parseFechaFactura(d)?.date?.toISOString().slice(0,10) === d) ||
        keys.has(e.vin+'|'+e.from)) throw new Error('INVALID_COMMERCIAL_DATE_ADJUSTMENTS');
    keys.add(e.vin+'|'+e.from);
  }
  return entries;
}
export const commercialDateAdjustments = parseCommercialDateAdjustments();
const byKey = new Map(commercialDateAdjustments.map(e => [e.vin+'|'+e.from,e.to]));
export function parseCommercialSaleDate(row) {
  const parsed = parseFechaFactura(row?.fecha_factura);
  if (!parsed || parsed.error) return parsed;
  const date = parsed.date.toISOString().slice(0,10);
  const override = byKey.get(String(row?.nro_vin_chasis ?? '').trim().toUpperCase()+'|'+date);
  return override ? {...parseFechaFactura(override), commercial_date_adjusted: true} : parsed;
}
