// Experimental SALES candidate reader. P1 remains the recognition authority.
import { queryDb } from '../lib/neon.js';
import { commercialDateAdjustments } from '../lib/ventas/commercialDateAdjustments.js';
import { FILTERS } from '../lib/data-floor/sales/contract.js';

// SQL candidate selection must be a necessary-condition superset of P1 recognition.
// Certified candidate superset: only predicates necessary for a recognized
// monthly sale may run before P1. Product, seller, dealer and store identities
// are resolved later by P1 and must never eliminate candidate VINs here.
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;

// SQL only selects candidate VINs. Every advertised commercial filter remains
// an independent P1 predicate after recognition.
export function planSalesCandidates(filters, cutoffDate) {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters) ||
      Object.keys(filters).some(key => !FILTERS.includes(key))) return null;
  const {date_from:from,date_to:to}=filters;
  const universe=String(filters.commercial_universe ?? 'COMPANY').trim().toUpperCase();
  if (!['COMPANY','OWN_STORES','DEALERS'].includes(universe) ||
      !validDate(from)||!validDate(to)||from>to||to!==cutoffDate) return null;
  const months=[];
  const cursor=new Date(from.slice(0,7)+'-01T00:00:00.000Z');
  const last=to.slice(0,7);
  while(true){
    const year=cursor.getUTCFullYear(),month=cursor.getUTCMonth()+1;
    months.push({year,month});
    if(cursor.toISOString().slice(0,7)===last)break;
    cursor.setUTCMonth(month);
  }
  return Object.freeze({filters:{...filters,commercial_universe:universe},
    ...months[0],months,commercial_universe:universe});
}

// Mirrors the MONTH component accepted by parseFechaFactura: ISO and MM/DD.
// Superset of valid input dates; all final date filtering remains in P1.
export function monthCandidateDatePattern(year,month){
  const mm=String(month).padStart(2,'0'), yy=String(year).slice(-2);
  return '^('+year+'-'+mm+'-[0-9]{2}|0?'+month+
    '/[0-9]{1,2}/'+year+'|0?'+month+'/[0-9]{1,2}/'+yy+
    ')([[:space:]]|$)';
}

// Shared SQL compiler for the diagnostic VIN reader and the one-snapshot
// source loader. No post-recognition identity filter is pushed down.
export function buildSalesCandidateVinSql(plan){
  const checked=planSalesCandidates(plan?.filters,plan?.filters?.date_to);
  if(!checked)throw new Error('UNSUPPORTED_SALES_CANDIDATE_PLAN');
  const universe=checked.commercial_universe;
  const category=universe==='COMPANY'?null:universe==='DEALERS'?'Concesionaria':'Cliente General';
  // All intersecting months are a conservative superset of the exact dates.
  const patterns=checked.months.map(({year,month})=>monthCandidateDatePattern(year,month));
  const extraVins=[...new Set(commercialDateAdjustments.filter(e=>e.to>=checked.filters.date_from&&e.to<=checked.filters.date_to).map(e=>e.vin))];
  const params=extraVins.length?[category,patterns,extraVins]:[category,patterns];
  const sql="SELECT DISTINCT btrim(v.nro_vin_chasis) AS vin FROM ventas_raw v "+
    "WHERE ($1::text IS NULL OR btrim(v.categoria_cliente) = $1) "+
    "AND nullif(btrim(v.nro_vin_chasis),'') IS NOT NULL "+
    (extraVins.length ? "AND (btrim(v.fecha_factura) ~ ANY($2::text[]) OR upper(btrim(v.nro_vin_chasis)) = ANY($3::text[]))" : "AND btrim(v.fecha_factura) ~ ANY($2::text[])");
  return {sql,params};
}

export async function semanticSalesCandidates(input) {
  // Preserve the original diagnostic reader contract for existing callers.
  const plan = input?.filters ? input : (() => {
    const {year,month,commercial_universe='OWN_STORES',...dimensions}=input??{};
    if (!Number.isSafeInteger(year)||!Number.isSafeInteger(month)||
        year<2020||year>2100||month<1||month>12)
      throw new Error('INVALID_PERIOD');
    const mm=String(month).padStart(2,'0');
    const date_from=year+'-'+mm+'-01';
    const date_to=new Date(Date.UTC(year,month,0)).toISOString().slice(0,10);
    const filters={commercial_universe,date_from,date_to,...dimensions};
    return planSalesCandidates(filters,date_to);
  })();
  if (!plan) throw new Error('UNSUPPORTED_SALES_CANDIDATE_PLAN');
  const {filters,year,month,commercial_universe:universe}=plan;
  if (!planSalesCandidates(filters,filters.date_to)) throw new Error('UNSUPPORTED_SALES_CANDIDATE_PLAN');
  const {sql,params}=buildSalesCandidateVinSql(plan);
  const start=performance.now();
  const rows=await queryDb(sql,params);
  return {vins:rows.map(row=>row.vin),count:rows.length,
    elapsed_ms:Math.round(performance.now()-start),status:'CANDIDATES_ONLY_NOT_CERTIFIED'};
}
