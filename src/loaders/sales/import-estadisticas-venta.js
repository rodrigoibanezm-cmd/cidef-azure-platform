// Adapted from cidef-data-loader: Azure I/O and transactional publication guards.
import { findDailyXlsx, downloadBlobObject, blobSource } from './source-io.js';
import { parseSheet } from './xlsx.js';
import { replaceTableSnapshot } from './db.js';
import { readSalesDateAdjustments, applySalesDateAdjustments } from './commercial-date-adjustments.js';

const FILE_PREFIX = 'ventas/Estadisticas_de_Venta_por_Vista_';
const SHEET_NAME = 'Ventas';
const TABLE_NAME = 'ventas_raw';

const ALLOWED_BRANDS = new Set(['DFLM', 'DFM', 'FOTON', 'ZNA', 'ZNA DONGFENG']);
const COMMERCIAL_CUSTOMER_CATEGORIES = new Set(['Cliente General', 'Concesionaria']);

const KEEP_COLUMNS = [
  'id', 'nro_operacion', 'razon_social', 'cliente', 'ciudad', 'region',
  'articulo', 'desc_articulo', 'nro_vin_chasis', 'nombre_usuario',
  'fecha_factura', 'precio_vta', 'precio_vta_pesos_con_iva',
  'id_sucursal_vta', 'desc_sucursal_vta', 'id_mae_marca', 'desc_mae_marca',
  'id_tipo_operacion', 'desc_tipo_oper', 'nro_propuesta', 'fecha_propuesta',
  'factura', 'nro_factura', 'fecha_eta', 'categoria_cliente', 'entidad_financiera',
  'comision_entidad_finan',
];

function normalizeExcelDate(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const text = String(value).trim();
  if (/^\d{5}(?:\.\d+)?$/.test(text)) {
    const serial = Number(text);
    if (!Number.isFinite(serial) || serial < 20000 || serial > 80000) throw new Error(`Invalid Excel date serial: ${text}`);
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000).toISOString().slice(0, 10);
  }
  return text;
}

function normalizeBrand(value) {
  const brand = String(value ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
  return brand === 'DFLM' ? 'DFM' : brand;
}

function normalizeCustomerCategory(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ');
}

export async function run() {
  const adjustments = readSalesDateAdjustments();
  const startedAt = Date.now();
  const file = await findDailyXlsx(FILE_PREFIX);
  const buffer = await downloadBlobObject(file.Key);
  const parsed = parseSheet(buffer, SHEET_NAME);
  const indexByColumn = new Map(parsed.columns.map((column, index) => [column, index]));
  const missing = KEEP_COLUMNS.filter((column) => !indexByColumn.has(column));
  if (missing.length) throw new Error(`Missing required sales columns: ${missing.join(', ')}`);

  const brandIndex = indexByColumn.get('desc_mae_marca');
  const categoryIndex = indexByColumn.get('categoria_cliente');
  const keepIndexes = KEEP_COLUMNS.map((column) => indexByColumn.get(column));
  const brandOutputIndex = KEEP_COLUMNS.indexOf('desc_mae_marca');
  const saleDateOutputIndex = KEEP_COLUMNS.indexOf('fecha_factura');

  // Build the final snapshot in one pass. The previous implementation created
  // brandFiltered + filtered + rows arrays over the same full XLS snapshot,
  // retaining multiple large intermediate arrays until the database write.
  const rows = [];
  let rowsExcludedByBrand = 0;
  let rowsExcludedByCustomerCategory = 0;
  for (const row of parsed.rows) {
    const brand = normalizeBrand(row[brandIndex]);
    if (!ALLOWED_BRANDS.has(brand)) {
      rowsExcludedByBrand += 1;
      continue;
    }
    if (!COMMERCIAL_CUSTOMER_CATEGORIES.has(normalizeCustomerCategory(row[categoryIndex]))) {
      rowsExcludedByCustomerCategory += 1;
      continue;
    }

    const output = keepIndexes.map((index) => row[index]);
    output[brandOutputIndex] = brand;
    output[saleDateOutputIndex] = normalizeExcelDate(output[saleDateOutputIndex]);
    rows.push(output);
  }

  const result = await replaceTableSnapshot(TABLE_NAME, KEEP_COLUMNS, rows);
  const commercialDateAdjustments = await applySalesDateAdjustments(adjustments);

  return {
    source: blobSource(file),
    sheet: SHEET_NAME,
    table: TABLE_NAME,
    strategy: 'INCREMENTAL_ID_MERGE',
    rowsLoaded: parsed.rows.length,
    rowsExcludedByBrand,
    rowsExcludedByCustomerCategory,
    rowsFinal: rows.length,
    columnsSource: parsed.columns.length,
    columnsFinal: KEEP_COLUMNS.length,
    allowedBrands: [...ALLOWED_BRANDS],
    allowedCustomerCategories: [...COMMERCIAL_CUSTOMER_CATEGORIES],
    operationalDateOverridesApplied: commercialDateAdjustments.changed,
    commercialDateAdjustments,
    batchSize: result.batchSize,
    keptColumns: KEEP_COLUMNS,
    elapsedMs: Date.now() - startedAt,
  };
}
