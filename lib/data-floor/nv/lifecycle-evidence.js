// NV + SALES P1 evidence bridge. Opt-in RESEARCH_ONLY; never registered as certified.
import { createHash } from 'node:crypto';
import { resolveLifecycle } from './lifecycle-identity.js';
import { field } from '../sales/dataset.js';
const iso=v=>typeof v==='string'?v.slice(0,10):v instanceof Date?v.toISOString().slice(0,10):null;
const valid=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&
  Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};

/** Source retrieval is deliberately read-only. The run hash must be explicit. */
export async function loadNvRun(run_hash, {query}={}) {
  if(!/^[a-f0-9]{64}$/i.test(run_hash))fail('INVALID_NV_RUN_HASH');
  if(!query){const {azureQuery}=await import('../../azure-postgres.js');query=azureQuery;}
  const runs=await query('SELECT source_from,source_to,manifest FROM public.nv_history_runs_v01 WHERE run_hash=$1',[run_hash]);
  if(runs.length!==1)fail('NV_MANIFEST_NOT_FOUND');
  const manifest=runs[0].manifest;
  if(manifest?.temporal_semantics!=='SOURCE_FILENAME_DATE_NOT_VERIFIED_AVAILABLE_AT'||
    !Number.isSafeInteger(manifest.source_days)||!Array.isArray(manifest.missing_source_days)||
    !valid(iso(runs[0].source_from))||!valid(iso(runs[0].source_to)))fail('INVALID_NV_MANIFEST');
  const events=await query(`SELECT source_date::text AS source_date,nv,event,payload
    FROM public.nv_history_events_v01 WHERE run_hash=$1 AND event<>'SOURCE_MANIFEST'
    ORDER BY source_date,nv`,[run_hash]);
  const sourceRows=await query(`SELECT source_date::text AS source_date,payload
    FROM public.nv_history_events_v01 WHERE run_hash=$1 AND event='SOURCE_MANIFEST'
    ORDER BY source_date`,[run_hash]);
  const source_days=sourceRows.map(r=>r.source_date);
  if(source_days.length!==manifest.source_days||new Set(source_days).size!==source_days.length ||
    source_days.some(d=>!valid(d))||events.some(e=>!source_days.includes(e.source_date))||
    events.some(e=>e.event!=='NOT_OBSERVED'&&!Array.isArray(e.payload?.rows)))fail('NV_HISTORY_INCONSISTENT');
  const from=iso(runs[0].source_from),to=iso(runs[0].source_to);
  const missing=new Set(manifest.missing_source_days);
  for(let ms=Date.parse(from);ms<=Date.parse(to);ms+=86400000) {
    const d=new Date(ms).toISOString().slice(0,10);
    if(source_days.includes(d)===missing.has(d))fail('NV_COVERAGE_INCONSISTENT');
  }
  return {run_hash,manifest,source_from:from,source_to:to,source_days,
    events:events.map(e=>({...e,run_hash})),source_manifest_hash:hash(sourceRows.map(r=>r.payload?.source?.sha256??r.payload?.source?.etag??null))};
}

/** P1 certified SALES recognition is the ONLY invoice authority. */
export function salesForNv(factSet,{cutoff}) {
  if(factSet?.ref?.commercial_universe!=='COMPANY'||
    factSet.ref.source_scope==='PARTIAL_SOURCE'||factSet.ref.effective_cutoff_date!==cutoff||
    !factSet.ref.fingerprint||!Array.isArray(factSet.base))fail('NV_SALES_SCOPE_UNCERTIFIED');
  const sales=[],excluded={missing_operation:0,missing_vin:0,missing_invoice_date:0};
  for(const row of factSet.base) {
    const operation=field(row,'operation'),vin=field(row,'vin');
    // Preserve physical invoice date, never use commercially adjusted sale_date.
    const invoice_date=iso(row.fecha_factura_iso??row.fecha_factura);
    if(!operation){excluded.missing_operation++;continue;}
    if(!vin){excluded.missing_vin++;continue;}
    if(!valid(invoice_date)){excluded.missing_invoice_date++;continue;}
    sales.push({operation:String(operation).trim(),vin:String(vin).trim(),
      invoice_date,evidence_id:'p1.sales.factset.'+factSet.ref.fingerprint,
      source_id:row.source_id});
  }
  return {sales,excluded,source_fingerprint:factSet.ref.fingerprint};
}

/**
 * One explicit run; P3 persists safe aggregate lineage only, never NV/VIN/PII.
 * Inject sources for isolated CI; defaults use existing P1 and Azure readers.
 */
export async function buildNvLifecycleEvidence({run_id,run_hash,feature_cutoff,outcome_cutoff},
  {loadHistory=loadNvRun,loadSales=null,journal=null}={}) {
  if(!run_id||!valid(feature_cutoff)||!valid(outcome_cutoff)||feature_cutoff>outcome_cutoff)
    fail('INVALID_NV_REQUEST');
  if(!loadSales){const {getSalesRunFactSet}=await import('../sales/preparation.js');
    loadSales=async()=> (await getSalesRunFactSet(run_id,{
      commercial_universe:'COMPANY',cutoff_date:outcome_cutoff,
      diagnostic_sql_first:false})).factSet;}
  if(!journal){const {journalP3Tool}=await import('../../p3/executionJournal.js');journal=journalP3Tool;}
  const [history,factSet]=await Promise.all([loadHistory(run_hash),loadSales()]);
  if(history.run_hash!==run_hash||history.source_from>feature_cutoff||
    history.source_to<outcome_cutoff||!history.source_days.includes(feature_cutoff)||
    !history.source_days.includes(outcome_cutoff))fail('NV_INSUFFICIENT_COVERAGE');
  const sales=salesForNv(factSet,{cutoff:outcome_cutoff});
  const resolved=resolveLifecycle({events:history.events,sales:sales.sales,run_hash,
    feature_cutoff,outcome_cutoff,source_from:history.source_from,
    source_to:history.source_to,source_days:history.source_days});
  const evidence_id='p1.nv.research.'+hash({run_id,run_hash,feature_cutoff,outcome_cutoff,
    manifest:history.source_manifest_hash,sales:sales.source_fingerprint}).slice(0,24);
  const lineage={run_hash,source_manifest_hash:history.source_manifest_hash,
    source_days:history.source_days.length,missing_source_days:history.manifest.missing_source_days.length,
    sales_fingerprint:sales.source_fingerprint,sales_exclusions:sales.excluded,
    nv_count:resolved.results.length,unknown_outcomes:resolved.results.filter(r=>r.outcome==='UNKNOWN').length};
  const summary={evidence_id,evidence_contract:'p1.nv.lifecycle.research.v1',
    evidence_version:'0.1',status:'RESEARCH_ONLY',authority:'P1_SALES_RECOGNITION_WITH_UNVERIFIED_NV_HISTORY',
    run_id,feature_cutoff,outcome_cutoff,lineage};
  await journal({run_id,floor:'P1',tool_name:'nv_lifecycle_research',
    input:{contract:summary.evidence_contract,run_hash,feature_cutoff,outcome_cutoff,
      method:'CORROBORATED_OPERATION_VIN_PAIR'},
    output:summary,status:'SUCCESS'});
  return {...summary,results:resolved.results};
}
