import {createHash} from 'node:crypto';
import { queryDb } from '../neon.js';

export const DATA_SOURCE = 'INVENTORY';
export const CERTIFIER_VERSION = '0.2';


export const DEALER_MEASURE = 'VIN_DEALER_STOCK';
const DEALER_FIELDS = ['vin','dealer_id','dealer_group_id','brand','family','model','version','version_id','brand_raw','model_raw','invoice_date','rvm_date','stage','warehouse'];
const DEALER_FILTERS = ['vin','dealer_id','dealer_group_id','brand','family','model','version','version_id'];
const DEALER_SQL = `SELECT v.vin,v.dealer_id,v.dealer_group_id,coalesce(b.nombre_canonico,rb.nombre_canonico) AS brand,
  m.familia AS family,m.nombre_canonico AS model,p.nombre_canonico AS version,v.version_id,
  v.fecha_venta_reconocida::date::text AS invoice_date,v.fecha_inscripcion_rvm::date::text AS rvm_date,
  v.marca_raw AS brand_raw,v.modelo_raw AS model_raw,v.etapa AS stage,v.bodega_fuente AS warehouse
  FROM public.vehiculo_canonico v
  LEFT JOIN public.versiones_master_v01 p ON p.version_id=v.version_id
  LEFT JOIN LATERAL (
    SELECT CASE WHEN count(DISTINCT a.modelo_id)=1 THEN min(a.modelo_id) END AS model_id
    FROM public.producto_aliases_v01 a
    WHERE v.version_id IS NULL AND NOT v.producto_conflicto AND a.estado='RESUELTO'
      AND a.fuente IN ('ventas_raw','vehiculos_raw') AND a.nivel IN ('MODELO','VERSION')
      AND upper(btrim(a.valor_normalizado))=upper(btrim(v.modelo_raw))
      AND upper(btrim(a.contexto_marca_raw))=upper(btrim(v.marca_raw))
  ) ma ON true
  LEFT JOIN public.modelos_master_v01 m ON m.modelo_id=coalesce(p.modelo_id,ma.model_id)
  LEFT JOIN public.marcas_master_v01 b ON b.marca_id=m.marca_id
  LEFT JOIN LATERAL (
    SELECT CASE WHEN count(DISTINCT id)=1 THEN min(id) END AS brand_id FROM (
      SELECT marca_id AS id FROM public.marcas_master_v01 WHERE upper(btrim(nombre_canonico))=upper(btrim(v.marca_raw))
      UNION SELECT marca_id FROM public.producto_aliases_v01 WHERE nivel='MARCA' AND estado='RESUELTO'
        AND upper(btrim(valor_normalizado))=upper(btrim(v.marca_raw))
    ) identities
  ) ba ON b.marca_id IS NULL AND NOT v.producto_conflicto
  LEFT JOIN public.marcas_master_v01 rb ON rb.marca_id=ba.brand_id
  WHERE v.vendido = true AND v.canal_salida = 'DEALER'
    AND v.fecha_inscripcion_rvm IS NULL ORDER BY v.vin`;
const validDay = d => typeof d==='string' && /^\d{4}-\d{2}-\d{2}$/.test(d) &&
  Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10)===d;

function validateDealerRows(rows) {
  const seen=new Set();
  for(const row of rows) {
    const vin=norm(row.vin);
    if(!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin??'') || seen.has(vin))
      throw new Error('DEALER_STOCK_INVALID_OR_DUPLICATE_VIN');
    if(row.rvm_date!=null) throw new Error('DEALER_STOCK_ALREADY_REGISTERED');
    if(row.invoice_date!=null && !validDay(row.invoice_date))
      throw new Error('DEALER_STOCK_INVALID_INVOICE_DATE');
    seen.add(vin);
  }
  return rows;
}

// Called inside the existing SALES derived-stage transaction, never during a read.
// A snapshot is a capture of the current canonical state, not a retroactive reconstruction.
export async function publishDealerInventorySnapshot(cutoff, execute) {
  if(!validDay(cutoff)) throw new Error('INVALID_INVENTORY_CUTOFF');
  const rows=validateDealerRows(await execute(DEALER_SQL));
  if(rows.some(r=>r.invoice_date && r.invoice_date>cutoff))
    throw new Error('DEALER_STOCK_INVOICE_AFTER_CUTOFF');
  await execute(`CREATE TABLE IF NOT EXISTS public.dealer_inventory_daily_snapshots (
    cutoff date PRIMARY KEY, captured_at timestamptz NOT NULL DEFAULT now(),
    payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='array')
  )`);
  await execute(`INSERT INTO public.dealer_inventory_daily_snapshots(cutoff,payload)
    VALUES($1::date,$2::jsonb)
    ON CONFLICT(cutoff) DO UPDATE SET payload=excluded.payload,captured_at=now()`,
    [cutoff,JSON.stringify(rows)]);
  return {cutoff,candidates:rows.length,missing_invoice_date_n:rows.filter(r=>!r.invoice_date).length};
}

async function dealerDataset(request, execute) {
  const {time={},filters={},group_by=[]}=request;
  if(!time || typeof time!=='object'||Array.isArray(time)||
      Object.keys(time).some(k=>k!=='cutoff') || (time.cutoff!=null&&!validDay(time.cutoff)))
    throw new Error('INVALID_INVENTORY_CUTOFF');
  if(!filters || typeof filters!=='object'||Array.isArray(filters)||
      Object.keys(filters).some(k=>!DEALER_FILTERS.includes(k)))
    throw new Error('UNSUPPORTED_DEALER_STOCK_FILTER');
  if(!Array.isArray(group_by)||group_by.some(k=>typeof k!=='string'||!DEALER_FILTERS.includes(k.toLowerCase()))||
      new Set(group_by.map(k=>k.toLowerCase())).size!==group_by.length)
    throw new Error('UNSUPPORTED_DEALER_STOCK_GROUP_BY');
  let candidates,temporal;
  if(time.cutoff) {
    const [snapshot]=await execute(`SELECT payload,captured_at FROM public.dealer_inventory_daily_snapshots WHERE cutoff=$1::date`,[time.cutoff]);
    if(!snapshot) throw new Error('INVENTORY_HISTORICAL_SNAPSHOT_NOT_AVAILABLE');
    candidates=snapshot.payload;
    temporal={snapshot:'DAILY_CAPTURE',cutoff:time.cutoff,captured_at:snapshot.captured_at,historical_snapshot_available:true};
  } else {
    candidates=await execute(DEALER_SQL);
    temporal={snapshot:'CURRENT_STATE',historical_snapshot_available:false};
  }
  validateDealerRows(candidates);
  const rows=candidates.filter(r=>r.invoice_date && Object.entries(filters).every(([k,v])=>
    values(v).some(x=>x!=null && norm(r[k])===norm(x))));
  const missing=candidates.filter(r=>!r.invoice_date).length;
  const unresolved=rows.filter(r=>r.dealer_group_id==null||r.version_id==null||r.family==null).length;
  return {rows,candidates,temporal,missing,unresolved,filters,group_by};
}

export async function dealerStockObservation(request, execute = queryDb) {
  const {rows,candidates,temporal,missing,unresolved,filters,group_by}=await dealerDataset(request,execute);
  const groups=new Map();
  for(const row of rows) {
    const dimensions=Object.fromEntries(group_by.map(k=>[k,row[k.toLowerCase()]??null]));
    const key=JSON.stringify(dimensions);
    const member=groups.get(key)??{...dimensions,value:0};
    member.value++;
    groups.set(key,member);
  }
  const identity=JSON.stringify([filters,group_by,temporal,candidates]);
  return {
    evidence_id:'p1.inventory.dealer.'+createHash('sha256').update(identity).digest('hex').slice(0,24),
    evidence_contract:group_by.length?'p1.dimensional_quantitative_dataset':'p1.quantitative_observation',
    evidence_version:'0.3',source:DATA_SOURCE,operation:'OBSERVE',
    authority:missing?'P1_PARTIAL_SOURCE':'P1_CERTIFIED',status:missing?'PARTIAL_SOURCE':'CERTIFIED',
    grain:'VIN',measure:{id:DEALER_MEASURE,unit:'VIN',aggregation:'COUNT_DISTINCT_VIN'},
    universe:{commercial_universe:'DEALERS'},dimensions:filters,temporal,
    coverage:{source_n:candidates.length,missing_invoice_date_n:missing,unresolved_n:unresolved,filtered_n:rows.length},
    payload:group_by.length?{members:[...groups.values()]}:{value:rows.length},
    lineage:{universe:'vehiculo_canonico',invoice_date:'fecha_venta_reconocida',delivery_proxy:'invoice_date',rvm_date:'fecha_inscripcion_rvm',physical_delivery_verified:false}
  };
}

export async function fetchDealerInventory(input={},execute=queryDb) {
  const {rows,temporal,missing,unresolved}=await dealerDataset(input,execute);
  const fields=input.fields?.length?input.fields:DEALER_FIELDS;
  if(fields.some(k=>!DEALER_FIELDS.includes(k)))throw new Error('UNSUPPORTED_DEALER_STOCK_FIELD');
  return {source:DATA_SOURCE,operation:'FETCH',dataset:'DEALER_INVENTORY',version:'0.3',
    grain:'VIN',temporal,size:{filtered_n:rows.length},rows:rows.map(r=>Object.fromEntries(fields.map(k=>[k,r[k]??null]))),
    quality:{coverage:{missing_invoice_date_n:missing,unresolved_n:unresolved}}};
}

const FILTERS = Object.freeze([
  'vin','brand','model','warehouse','color',
  'reserved','in_transit','in_yard','dealer_id','dealer_group_id'
]);

const FIELDS = Object.freeze([
  'vin','stock_number','brand','model','color','warehouse',
  'stock_entry_date','eta','reserved','in_transit','in_yard',
  'physical_raw','dealer_id','dealer_group_id'
]);

function values(v){ return Array.isArray(v) ? v : [v]; }
function iso(v){
  if (v == null) return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0,10);
  const s=String(v).trim();
  if (/^\\d{4}-\\d{2}-\\d{2}/.test(s)) return s.slice(0,10);
  const d=new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0,10);
}
function bool(v){ return v === true || String(v ?? '').trim().toLowerCase() === 'true'; }
function norm(v){ return v == null ? null : String(v).trim().toUpperCase(); }

function field(row,key){
  const map={
    vin:row.vin,
    stock_number:row.nro_stock,
    brand:row.marca_raw,
    model:row.modelo_raw,
    color:row.color_raw,
    warehouse:row.bodega_fuente,
    stock_entry_date:iso(row.fecha_ingreso_stock),
    eta:iso(row.fecha_eta),
    reserved:bool(row.esta_reservado),
    in_transit:bool(row.esta_en_transito),
    in_yard:bool(row.en_patio),
    physical_raw:row.esta_fisico_raw,
    dealer_id:row.dealer_id,
    dealer_group_id:row.dealer_group_id,
  };
  return map[key];
}

function match(row,key,wanted){
  const actual=field(row,key);
  if(actual==null) return false;
  if(['reserved','in_transit','in_yard'].includes(key)){
    return values(wanted).some(v=>bool(actual)===bool(v));
  }
  return values(wanted).some(v=>norm(actual)===norm(v));
}

function normalize(input={}){
  const filters=input.filters ?? {};
  const unsupported=Object.keys(filters).find(k=>!FILTERS.includes(k));
  if(unsupported) throw new Error('UNSUPPORTED_INVENTORY_FILTER: '+unsupported);
  return {filters};
}

const FILTER_COLUMNS = Object.freeze({
  vin:'vin',brand:'marca_raw',model:'modelo_raw',warehouse:'bodega_fuente',
  color:'color_raw',reserved:'esta_reservado',in_transit:'esta_en_transito',
  in_yard:'en_patio',dealer_id:'dealer_id',dealer_group_id:'dealer_group_id'
});

// Push selections into PostgreSQL; keep the complete-universe coverage statistics.
function inventoryWhere(filters){
  const clauses=['vigente = true'],params=[];
  for(const [key,wanted] of Object.entries(filters)){
    const column=FILTER_COLUMNS[key];
    if(!column)throw new Error('UNSUPPORTED_INVENTORY_FILTER: '+key);
    params.push(['reserved','in_transit','in_yard'].includes(key)
      ? values(wanted).map(bool)
      : values(wanted).filter(v=>v!=null).map(norm));
    const placeholder='$'+params.length;
    clauses.push(['reserved','in_transit','in_yard'].includes(key)
      ? `coalesce(lower(btrim(${column}::text)) = 'true', false) = ANY(${placeholder}::boolean[])`
      : `upper(btrim(${column}::text)) = ANY(${placeholder}::text[])`);
  }
  return {sql:'WHERE '+clauses.join(' AND '),params};
}

async function dataset(input={}){
  const q=normalize(input),w=inventoryWhere(q.filters);
  const [stats={},filtered]=await Promise.all([
    queryDb(`SELECT count(*)::bigint AS n,
      count(*) FILTER (WHERE fecha_ingreso_stock IS NULL)::bigint AS missing
      FROM vehiculo_canonico WHERE vigente = true`).then(rows=>rows[0]),
    queryDb(`SELECT
      vin, nro_stock, marca_raw, modelo_raw, color_raw, bodega_fuente,
      fecha_ingreso_stock, fecha_eta, esta_reservado, esta_en_transito,
      en_patio, esta_fisico_raw, dealer_id, dealer_group_id
      FROM vehiculo_canonico ${w.sql}`,w.params)
  ]);
  // Retain the existing JS predicate as a final consistency guard.
  return {q,base:{length:Number(stats.n||0),missingStockEntry:Number(stats.missing||0)},
    filtered:filtered.filter(row=>Object.entries(q.filters).every(([k,v])=>match(row,k,v)))};
}

function quality(base){
  const missingStockEntry=base.missingStockEntry;
  return {
    coverage:{
      stock_entry_date:{present_n:base.length-missingStockEntry,missing_n:missingStockEntry},
    },
    validation:{current_inventory_only:true},
    warnings:missingStockEntry ? ['Some current inventory lacks stock_entry_date'] : [],
  };
}

export function describeInventory(){
  return {
    source:DATA_SOURCE,version:CERTIFIER_VERSION,
    meaning:'Current CIDEF vehicle inventory; VIN_DEALER_STOCK uses recognized dealer invoices without RVM registration.',
    grain:'one valid current VIN observed in vehiculos_raw and materialized in vehiculo_canonico',
    date_semantics:{stock_entry_date:'fecha_ingreso_stock',eta:'fecha_eta',history:'current state only; no historical inventory snapshots'},
    filters:FILTERS,fields:FIELDS,
    operations:['DESCRIBE','INSPECT','FETCH','OBSERVE'],
    measures:[{id:'VIN_STOCK',unit:'VIN',aggregation:'COUNT_DISTINCT_CURRENT_VIN'},{id:DEALER_MEASURE,unit:'VIN',aggregation:'COUNT_DISTINCT_VIN'}],
    dealer_stock:{filters:DEALER_FILTERS,fields:DEALER_FIELDS,group_by:DEALER_FILTERS,delivery_proxy:'recognized invoice date; not physical delivery',history:'published daily captures; time.cutoff YYYY-MM-DD',fetch_selector:{measure:DEALER_MEASURE},missing_invoice_policy:'excluded from measured stock; partial source with explicit coverage'},
    evidence_shapes:['QUANTITATIVE_OBSERVATION'],
    boolean_logic:'AND between filters; OR within array values',
    lineage:{universe:'vehiculo_canonico',raw_source:'vehiculos_raw',current_rule:'vigente=true'},
  };
}

export async function inspectInventory(input={}){
  const {q,base,filtered}=await dataset(input);
  const distinct=(key)=>new Set(filtered.map(r=>field(r,key)).filter(v=>v!=null).map(String)).size;
  return {
    source:DATA_SOURCE,operation:'INSPECT',filters:q.filters,
    size:{source_n:base.length,filtered_n:filtered.length},
    shape:{
      distinct_vin:distinct('vin'),distinct_brand:distinct('brand'),
      distinct_model:distinct('model'),distinct_warehouse:distinct('warehouse'),
      distinct_color:distinct('color')
    },
    quality:quality(base),
    lineage:{universe:'vehiculo_canonico',raw_source:'vehiculos_raw',current_rule:'vigente=true'},
  };
}

export async function fetchInventory(input={}){
  if(input.measure===DEALER_MEASURE)return fetchDealerInventory(input);
  const {q,base,filtered}=await dataset(input);
  const fields=input.fields?.length ? input.fields : FIELDS;
  const bad=fields.find(k=>!FIELDS.includes(k));
  if(bad) throw new Error('UNSUPPORTED_INVENTORY_FIELD: '+bad);
  const rows=filtered.map(row=>Object.fromEntries(fields.map(k=>[k,field(row,k)])));
  return {
    source:DATA_SOURCE,operation:'FETCH',dataset:'INVENTORY_WORK',version:CERTIFIER_VERSION,
    filters:q.filters,grain:'CURRENT_VIN',
    size:{source_n:base.length,filtered_n:rows.length},
    rows,quality:quality(base),
    lineage:{universe:'vehiculo_canonico',raw_source:'vehiculos_raw',current_rule:'vigente=true'},
  };
}

/** Current-stock only. Historical periods are rejected: no snapshot authority exists. */
export async function resolveInventoryObservation(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request) ||
      Object.keys(request).some(key => !['measure','time','filters','group_by'].includes(key)))
    throw new Error('UNSUPPORTED_INVENTORY_DECLARATIVE_REQUEST');
  const {measure,time={},filters={},group_by=[]}=request;
  if ([DEALER_MEASURE,'INVENTORY.'+DEALER_MEASURE].includes(measure)) return dealerStockObservation(request);
  if (!['VIN_STOCK','INVENTORY.VIN_STOCK'].includes(measure))
    throw new Error('UNSUPPORTED_INVENTORY_MEASURE');
  if (!time || typeof time !== 'object' || Array.isArray(time) || Object.keys(time).length)
    throw new Error('INVENTORY_HISTORICAL_SNAPSHOT_NOT_AVAILABLE');
  if (!filters || typeof filters !== 'object' || Array.isArray(filters) ||
      !Array.isArray(group_by) || group_by.length)
    throw new Error('UNSUPPORTED_INVENTORY_DECLARATIVE_GROUP_BY');
  const {q,base,filtered}=await dataset({filters});
  const vins=new Set(filtered.map(row=>field(row,'vin')).filter(v=>v!=null).map(v=>String(v).trim().toUpperCase()));
  const identity=JSON.stringify({filters:Object.entries(q.filters).sort(([a],[b])=>a.localeCompare(b)),vins:[...vins].sort(),source_n:base.length,missing_stock_entry:base.missingStockEntry});
  return {
    evidence_id:'p1.inventory.'+createHash('sha256').update(identity).digest('hex').slice(0,24),
    evidence_contract:'p1.quantitative_observation',evidence_version:CERTIFIER_VERSION,
    authority:'P1_CERTIFIED',status:'CERTIFIED',source:DATA_SOURCE,operation:'OBSERVE',
    grain:'CURRENT_VIN',measure:{id:'VIN_STOCK',unit:'VIN',aggregation:'COUNT_DISTINCT_CURRENT_VIN'},
    universe:{current_inventory_only:true},dimensions:q.filters,
    temporal:{snapshot:'CURRENT_STATE',historical_snapshot_available:false},
    coverage:{source_n:base.length,filtered_n:filtered.length,distinct_vin_n:vins.size,quality:quality(base)},
    payload:{value:vins.size},
    lineage:{universe:'vehiculo_canonico',raw_source:'vehiculos_raw',current_rule:'vigente=true'},
  };
}
