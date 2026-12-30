// The NV materialization consumes the same current-cut recognition as P1 SALES.
// Private customer keys exist only in this transaction-local input.
import { loadVentasRows } from '../ventas/loadVentasRows.js';
import { calculateVentasContext } from '../ventas/buildVentasContext.js';
import { filterVentasRowsThroughCutoff } from '../ventas/filterVentasRowsThroughCutoff.js';
import { loadHistoricalSalesChannelMap } from '../ventas-commercial/buildVentasCommercialContext.js';
import { normalizedText, normalizedVin } from '../ventas/ventasContextUtils.js';

export async function prepareNvSalesRecognition({ cutoff, execute }) {
  const adapter = { query: execute };
  const rows = await loadVentasRows(adapter);
  const context = calculateVentasContext(rows, { cutoffDate: cutoff });
  if (!context.validation.ok) throw new Error('NV_SALES_RECOGNITION_INVALID');
  const branches = await loadHistoricalSalesChannelMap(adapter);
  const recognized = context.recognizedSales.filter(s => s.vin != null);
  const winners = new Map(recognized.map(s => [String(s.source_id), s]));
  if (winners.size !== recognized.length || recognized.some(s => s.source_id == null))
    throw new Error('NV_SALES_RECOGNITION_AMBIGUOUS_SOURCE_ID');

  // Source invoice anchors must be from the same eligible/cutoff-filtered
  // SALES inputs, even if that invoice was superseded by LAST recognition.
  const inside = filterVentasRowsThroughCutoff(rows, { cutoffDate: cutoff }).rows;
  await execute(`CREATE TEMP TABLE nv_sales_link_input (
    source_id text NOT NULL, vin text NOT NULL, op text, invoice text, invoice_number text,
    customer text, category text, store_id bigint, sale_date date
  ) ON COMMIT DROP`);
  let batch = [], inserted = 0;
  const flush = async () => {
    if (!batch.length) return;
    await execute(`INSERT INTO nv_sales_link_input
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS t(
        source_id text, vin text, op text, invoice text, invoice_number text,
        customer text, category text, store_id bigint, sale_date date)`, [JSON.stringify(batch)]);
    inserted += batch.length;
    batch = [];
  };
  for (const row of inside) {
    const vin = normalizedVin(row.nro_vin_chasis);
    if (vin == null) continue; // NV requires a VIN, unlike SALES totals.
    const sourceId=String(row.id);
    const winner=winners.get(sourceId);
    const sourceKey=normalizedText(row.id_sucursal_vta);
    const branch=sourceKey==null?null:branches.get(sourceKey);
    batch.push({ source_id:sourceId, vin:vin.toUpperCase(),
      op:normalizedText(row.nro_operacion),invoice:normalizedText(row.factura),invoice_number:normalizedText(row.nro_factura),
      customer:normalizedText(row.cliente),category:normalizedText(row.categoria_cliente),store_id:branch?.sucursal_id??null,
      sale_date:winner?.fecha_venta_iso.slice(0,10)??null });
    if (batch.length>=5000) await flush();
  }
  await flush();
  await execute('CREATE INDEX ON nv_sales_link_input(vin,op,customer,invoice)');
  await execute('CREATE INDEX ON nv_sales_link_input(vin) WHERE sale_date IS NOT NULL');
  await execute('ANALYZE nv_sales_link_input');
  return { authority: 'SALES_CURRENT_CUT_RECOGNITION', source_rows: rows.length,
    eligible_vin_rows: inserted, recognized_vins: recognized.length,
    context_version: context.version, cutoff };
}
