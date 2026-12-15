export const PRICE_FIELDS = [
  'precio_neto','precio_lista','precio_con_iva','bono_cidef','bono_forum','bono_mes',
  'precio_efectivo_pre_mes_sin_iva','precio_efectivo_pre_mes_con_iva',
  'precio_efectivo_final_sin_iva','precio_efectivo_final_con_iva',
];

const key = row => [
  row.marca,row.modelo,row.version,row.vigencia_desde,row.source_sheet,Number(row.source_row),
].join('\u001f');
const value = v => v == null ? null : String(v);

// Compare source identity and all commercial monetary values, regardless of Blob ETag.
// In discovery mode, changed values are candidates; after import they are failures.
export function comparePriceHistory(expected, actual, {strict = true} = {}) {
  const wanted = new Map();
  for (const row of expected) {
    const id = key(row);
    if (wanted.has(id)) throw Error('Duplicate source price row: ' + id);
    wanted.set(id,row);
  }
  const seen = new Set(), obsolete = [];
  let changed = 0;
  for (const row of actual) {
    const id = key(row), original = wanted.get(id);
    if (!original) { obsolete.push(row.price_history_id); continue; }
    if (seen.has(id)) throw Error('Duplicate persisted price row: ' + id);
    seen.add(id);
    for (const field of PRICE_FIELDS) {
      if (value(row[field]) === value(original[field])) continue;
      if (strict) throw Error('Source pricing mismatch ' + field + ' ' + id);
      changed++;
    }
  }
  return {matched: seen.size, expected: wanted.size, obsolete, changed};
}
