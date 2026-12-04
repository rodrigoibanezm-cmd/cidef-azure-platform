// Institutional, read-only delivery of already published P1 snapshots.
// No RAW recognition, P2 calculation, or customer-level records.
import {createHash,timingSafeEqual} from 'node:crypto';
import {commercialMonthRange} from '../lib/ventas/commercialMonth.js';

const CONTRACT='salesforce.commercial.snapshot.v1';
const MONTH=/^\d{4}-(0[1-9]|1[0-2])$/;
const hash=value=>createHash('sha256').update(value).digest();
export function authorized(header,secret){
  return typeof secret==='string'&&secret.length>=32&&typeof header==='string'&&
    header.startsWith('Bearer ')&&timingSafeEqual(hash(header.slice(7)),hash(secret));
}
export function projectSnapshot(row){
  const {period,sales_cutoff:cutoff,generation_id,payload,updated_at}=row;
  if(!MONTH.test(period)||typeof cutoff!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(cutoff)||
    cutoff<commercialMonthRange(period).start_date||cutoff>commercialMonthRange(period).end_date||
    !generation_id||payload?.contract!=='forum.ventas.snapshot.v1'||!payload.run_id)
    throw new Error('INVALID_PUBLISHED_SNAPSHOT');
  const batch=payload.sales_p1;
  const e=batch?.results?.find(x=>x.operation?.kind==='TOTAL')?.evidence;
  if(batch?.period!==period||batch.cutoff!==cutoff||batch.commercial_universe!=='OWN_STORES'||
     e?.authority!=='P1_CERTIFIED'||e.measure?.id!=='VIN_SALES'||!e.evidence_id||
     e.temporal?.date_from!==commercialMonthRange(period).start_date||e.temporal?.date_to!==cutoff||
     e.coverage?.quality?.validation?.valid!==true||!Number.isSafeInteger(e.payload?.value)||
     !Array.isArray(payload.facts))throw new Error('P1_EVIDENCE_INVALID');
  const cells=new Map();
  const identity=v=>v==null?null:String(v);
  for(const f of payload.facts){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(f.sale_date||'')||f.sale_date>cutoff)throw new Error('INVALID_FACT_DATE');
    if(!f.sale_date.startsWith(period+'-'))continue;
    if(![1,-1].includes(f.quantity))throw new Error('INVALID_FACT_QUANTITY');
    const ids={date:f.sale_date,store_id:identity(f.store_id),seller_id:identity(f.seller_id),
      brand_id:identity(f.brand_id),model_id:identity(f.model_id)};
    const key=JSON.stringify(ids);
    if(!cells.has(key))cells.set(key,{...ids,units:0});
    cells.get(key).units+=f.quantity;
  }
  const rows=[...cells.values()].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if(rows.reduce((n,x)=>n+x.units,0)!==e.payload.value)throw new Error('P1_TOTAL_PARITY_FAILED');
  return {period,cutoff,generation_id,updated_at,run_id:payload.run_id,evidence_id:e.evidence_id,
    authority:'P1_CERTIFIED',measure:'VIN_SALES',total:e.payload.value,rows};
}
export async function readSnapshot(pool,period,months=7){
  if(!MONTH.test(period)||!Number.isInteger(months)||months<1||months>13)throw new Error('INVALID_REQUEST');
  const end=new Date(period+'-01T00:00:00Z');
  const periods=Array.from({length:months},(_,i)=>new Date(Date.UTC(end.getUTCFullYear(),end.getUTCMonth()-i,1)).toISOString().slice(0,7));
  // One SELECT, one MVCC snapshot; never transfer the report permutations or customer fields.
  const {rows}=await pool.query(`SELECT period,sales_cutoff::text,generation_id,updated_at,
    jsonb_build_object('contract',payload->'contract','run_id',payload->'run_id',
      'sales_p1',jsonb_build_object('period',payload->'sales_p1'->'period','cutoff',payload->'sales_p1'->'cutoff',
        'commercial_universe',payload->'sales_p1'->'commercial_universe','results',payload->'sales_p1'->'results'),
      'facts',COALESCE((SELECT jsonb_agg(jsonb_build_object('sale_date',f->'sale_date','store_id',f->'store_id',
        'seller_id',f->'seller_id','brand_id',f->'brand_id','model_id',f->'model_id','quantity',f->'quantity'))
        FROM jsonb_array_elements(payload->'facts') f WHERE left(f->>'sale_date',7)=period),'[]'::jsonb)) AS payload
    FROM public.forum_ventas_snapshot_v01 WHERE network='OWN_STORES' AND dimension='BUNDLE' AND period=ANY($1::text[])
    ORDER BY period DESC`,[periods]);
  if(!rows.some(r=>r.period===period))throw new Error('SNAPSHOT_UNAVAILABLE');
  const snapshots=rows.map(projectSnapshot);
  const modelIds=[...new Set(snapshots.flatMap(s=>s.rows.map(r=>r.model_id)).filter(Boolean))];
  const catalog=modelIds.length?(await pool.query('SELECT modelo_id::text AS model_id,familia FROM modelos_master_v01 WHERE modelo_id::text=ANY($1::text[])',[modelIds])).rows:[];
  return {contract:CONTRACT,network:'OWN_STORES',period,calendar:'CALENDAR_MONTH_DATE_FACTURA',
    snapshots,missing_periods:periods.filter(p=>!snapshots.some(s=>s.period===p)),
    model_families:catalog,limitations:{expected_progress:'UNAVAILABLE_P2',forecast:'UNAVAILABLE_P2',sales_notes:'UNAVAILABLE_CERTIFIED_SOURCE',
    historical_daily:'DAILY_FACTS_AS_RECOGNIZED_AT_EACH_PUBLISHED_MONTH_CUTOFF_NOT_HISTORICAL_AS_OF_RECONSTRUCTION',
    model_families:'CURRENT_MASTER_LABELS_NOT_HISTORICAL'},
    published_only:true};
}
export async function handleSalesforceSnapshot(req,res,{pool,sendJson,secret=process.env.SALESFORCE_SNAPSHOT_TOKEN}){
  const headers={'cache-control':'no-store'};
  if(!secret||secret.length<32)return sendJson(res,503,{error:'INTEGRATION_DISABLED'},headers);
  if(!authorized(req.headers.authorization,secret))return sendJson(res,401,{error:'UNAUTHORIZED'},headers);
  if(req.method!=='GET')return sendJson(res,405,{error:'METHOD_NOT_ALLOWED'},{...headers,allow:'GET'});
  const url=new URL(req.url,'http://localhost');
  const period=url.searchParams.get('period')||new Date().toLocaleDateString('en-CA',{timeZone:'America/Santiago'}).slice(0,7);
  const months=Number(url.searchParams.get('months')??7);
  if(!MONTH.test(period)||!Number.isInteger(months)||months<1||months>13)return sendJson(res,400,{error:'INVALID_REQUEST'},headers);
  try{return sendJson(res,200,await readSnapshot(pool(),period,months),headers);}
  catch(error){return sendJson(res,503,{error:'CERTIFIED_SNAPSHOT_UNAVAILABLE'},headers);}
}
