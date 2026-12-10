// Adapted from cidef-data-loader; only Azure I/O changes.
import { findDailyXlsx, downloadBlobObject, blobSource } from './source-io.js';
import { parseSheet } from './xlsx.js';
import { replaceTableSnapshot, beginTableSnapshot, appendTableRows, queryDb, quoteIdent } from './db.js';

const FILE_PREFIX = 'ventas/Listado_Notas_de_Venta_';
const SHEET_NAME = 'Hoja1';
const TABLE_NAME = 'notas_venta_raw';

const ALLOWED_BRANDS = new Set(['DFLM', 'DFM', 'FOTON', 'ZNA', 'ZNA DONGFENG']);

const KEEP_COLUMNS = [
  'chasis',
  'nro_operacion',
  'nota_de_venta',
  'fecha_nota_de_venta',
  'fecha_creacion_nv',
  'desc_sucursal_vta',
  'vendedor',
  'tiene_operacion',
  'esta_autorizado',
  'esta_pendiente_entrega',
  'razon_social',
  'cliente',
  'region',
  'comuna',
  'ciudad',
  'email',
  'modelo',
  'modelo_comercial',
  'deposito_unidad',
  'desc_mae_marca',
  'factura',
  'fecha_factura',
  'precio_vta',
  'precio_vta_pesos_con_iva',
  'reserva',
  'numero_recibo',
  'importe',
  'etapa',
  'entidad_financiera',
  'comision_entidad_finan',
  'comentario',
];

export async function run({ historical=false }={}) {
  const startedAt = Date.now();
  const file = await findDailyXlsx(FILE_PREFIX);
  const buffer = await downloadBlobObject(file.Key);
  const parsed = parseSheet(buffer, SHEET_NAME);

  const indexByColumn = new Map(parsed.columns.map((column, index) => [column, index]));
  const missing = KEEP_COLUMNS.filter((column) => !indexByColumn.has(column));
  if (missing.length) throw new Error(`Missing required sales-note columns: ${missing.join(', ')}`);

  const brandIndex = indexByColumn.get('desc_mae_marca');
  const filtered = parsed.rows.filter((row) => ALLOWED_BRANDS.has(String(row[brandIndex] ?? '').trim().toUpperCase()));
  const rows = filtered.map((row) => KEEP_COLUMNS.map((column) => row[indexByColumn.get(column)]));
  const result = historical ? await recoverHistoricalNotes(rows) : await replaceTableSnapshot(TABLE_NAME, KEEP_COLUMNS, rows);

  return {
    source: blobSource(file),
    sheet: SHEET_NAME,
    table: TABLE_NAME,
    strategy: historical ? 'HISTORICAL_INVOICED_BACKFILL' : 'COVERED_PERIOD_REPLACE',
    rowsLoaded: parsed.rows.length,
    rowsExcludedByBrand: parsed.rows.length - rows.length,
    rowsFinal: rows.length,
    ...(historical ? {rowsRecovered: result.rows_recovered} : {}),
    columnsSource: parsed.columns.length,
    columnsFinal: KEEP_COLUMNS.length,
    allowedBrands: [...ALLOWED_BRANDS],
    batchSize: result.batchSize,
    keptColumns: KEEP_COLUMNS,
    elapsedMs: Date.now() - startedAt,
  };
}

/** Old files cannot assert current open status. Recover only invoiced notes older
 * than the earliest creation date in the live RAW, retaining all source rows per NV. */
export async function recoverHistoricalNotes(rows) {
  if (!rows.length) throw Error('Empty NV recovery source');
  const stage = await beginTableSnapshot(TABLE_NAME, KEEP_COLUMNS);
  const loaded = await appendTableRows(stage, rows);
  const t = quoteIdent(stage.staging);
  const names = KEEP_COLUMNS.map(quoteIdent).join(',');
  const day = column => `CASE WHEN btrim(${column}) ~ '^[0-9]+([.][0-9]+)?$' THEN floor(btrim(${column})::numeric) END`;
  const [bounds] = await queryDb(`SELECT min(${day('fecha_creacion_nv')}) AS boundary FROM public.notas_venta_raw`);
  if (!bounds?.boundary) throw Error('NV recovery requires current RAW coverage');
  const [result] = await queryDb(`WITH eligible AS (
    SELECT btrim(nota_de_venta) AS nv FROM ${t}
    WHERE nullif(btrim(nota_de_venta),'') IS NOT NULL
    GROUP BY 1
    HAVING count(*)=count(${day('fecha_creacion_nv')})
       AND max(${day('fecha_creacion_nv')}) < $1::numeric
       AND min(${day('fecha_factura')}) >= min(${day('fecha_creacion_nv')})
       AND bool_and(coalesce(${day('fecha_factura')},0)>0)
  ), inserted AS (
    INSERT INTO public.notas_venta_raw (${names})
    SELECT ${KEEP_COLUMNS.map(n=>'s.'+quoteIdent(n)).join(',')} FROM ${t} s
    JOIN eligible e ON e.nv=btrim(s.nota_de_venta)
    WHERE NOT EXISTS (SELECT 1 FROM public.notas_venta_raw n WHERE btrim(n.nota_de_venta)=e.nv)
    RETURNING 1
  ) SELECT count(*)::int AS rows_recovered FROM inserted`, [bounds.boundary]);
  await queryDb(`DROP TABLE ${t}`);
  return {...loaded,...result};
}
