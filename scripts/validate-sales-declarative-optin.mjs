// Read-only exhaustive current-data parity for every recognized monthly SALES fact.
// One complete P1 scope + one conservative candidate preparation per month/network.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getSalesRunFactSet } from '../lib/data-floor/sales/preparation.js';
import { field, match } from '../lib/data-floor/sales/dataset.js';
import { FIELDS } from '../lib/data-floor/sales/contract.js';
import { observeSalesSelection } from '../lib/data-floor/sales/operations.js';
import { resolveSalesObservation } from '../lib/data-floor/salesCertifier.js';
import { planSalesCandidates, semanticSalesCandidates } from './semantic-sales-prototype.mjs';

process.env.SALES_SQL_FIRST_ENABLED='false';
const now=new Date();
const months=[-1,-3].map(offset=>
  new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()+offset,1))
    .toISOString().slice(0,7));
const lastDay=month=>new Date(Date.UTC(Number(month.slice(0,4)),
  Number(month.slice(5,7)),0)).toISOString().slice(0,10);
const project=row=>Object.fromEntries(['source_id',...FIELDS].map(key=>
  [key,key==='source_id'?row.source_id:field(row,key)]));
const normalize=rows=>rows.map(project).sort((a,b)=>
  JSON.stringify(a).localeCompare(JSON.stringify(b)));
const report=[];
const run='sql-first-exhaustive-'+randomUUID();
const scopes=months.flatMap(period=>['OWN_STORES','DEALERS'].map(universe=>({period,universe,date_from:period+'-01',cutoff:lastDay(period)})));
const recent=months[0],older=months[1];
scopes.push({period:recent,universe:'OWN_STORES',date_from:recent+'-15',cutoff:recent+'-15'},
  {period:recent,universe:'COMPANY',date_from:older+'-15',cutoff:recent+'-15'});
for(const {period,universe,date_from,cutoff} of scopes){
  const baseFilters={commercial_universe:universe,date_from,date_to:cutoff};
  const fullStarted=performance.now();
  const {factSet:full}=await getSalesRunFactSet(run,{
    commercial_universe:universe,cutoff_date:cutoff,
  });
  const full_ms=Math.round(performance.now()-fullStarted);
  const reference=full.select(baseFilters).facts;
  const candidateFilters=baseFilters;
  const plan=planSalesCandidates(candidateFilters,cutoff);
  assert.ok(plan);
  const candidate=await semanticSalesCandidates(plan);
  const candidates=new Set(candidate.vins);
  const missingCandidateVins=[...new Set(reference.map(row=>field(row,'vin'))
    .filter(vin=>vin!=null&&!candidates.has(vin)))];
  const selectiveStarted=performance.now();
  const {factSet:partial}=await getSalesRunFactSet(run,{
    commercial_universe:universe,cutoff_date:cutoff,
    candidate_filters:candidateFilters,diagnostic_sql_first:true,
  });
  const selective_ms=Math.round(performance.now()-selectiveStarted);
  const candidateFacts=partial.base.filter(row=>Object.entries(baseFilters)
    .every(([key,value])=>match(row,key,value)));
  const expected=normalize(reference),actual=normalize(candidateFacts);
  const ok=JSON.stringify(expected)===JSON.stringify(actual) &&
    missingCandidateVins.length===0 &&
    partial.ref.source_scope==='PARTIAL_SOURCE';
  const test={period,universe,date_from,cutoff,full_ms,selective_ms,expected_rows:expected.length,actual_rows:actual.length,
    expected_null_vin_rows:expected.filter(row=>row.vin==null).length,
    missing_candidate_vins:missingCandidateVins.length,records_equal:ok};
  report.push(test);
  if(!ok){
    console.error(JSON.stringify({status:'FAIL',...test,
      missing_vins:missingCandidateVins.slice(0,10),
      missing_rows:expected.filter(row=>!actual.some(x=>JSON.stringify(x)===JSON.stringify(row))).slice(0,5),
      extra_rows:actual.filter(row=>!expected.some(x=>JSON.stringify(x)===JSON.stringify(row))).slice(0,5)}));
    throw new Error('SQL_FIRST_INCOMPLETE_MONTHLY_SCOPE');
  }
  if(report.length===1 || date_from===cutoff){
    // Both tiers must remain isolated even in the same run.
    process.env.SALES_SQL_FIRST_ENABLED='true';
    process.env.SALES_SQL_FIRST_SCOPE_CERTIFIED='true';
    try{
      const {factSet:certified}=await getSalesRunFactSet(run,{
        commercial_universe:universe,cutoff_date:cutoff,candidate_filters:candidateFilters,
      });
      assert.equal(certified.ref.source_scope,'SCOPED_CERTIFIED');
      assert.notEqual(certified.ref.preparation_id,partial.ref.preparation_id);
      const evidence=observeSalesSelection(certified.select(candidateFilters));
      assert.equal(evidence.authority,'P1_CERTIFIED');
      assert.equal(evidence.coverage.source_scope,'SCOPED_CERTIFIED');
      const matched=normalize(full.select(candidateFilters).facts);
      assert.deepEqual(normalize(certified.select(candidateFilters).facts),matched);
      const daily=date_from===cutoff;
      const wrapped=await resolveSalesObservation({
        measure:'VIN_SALES',...(daily?{filters:baseFilters}:{time:{period,cutoff},filters:{commercial_universe:universe}}),
      },run+'-wrapped-'+report.length);
      assert.equal(wrapped.authority,'P1_CERTIFIED');
      assert.equal(wrapped.status,'CERTIFIED');
      assert.equal(wrapped.evidence_contract,daily?'p1.quantitative_observation':'p1.cumulative_period_observation');
      assert.equal(wrapped.coverage.source_scope,'SCOPED_CERTIFIED');
      assert.equal(wrapped.payload[daily?'value':'observed_value'],reference.length);
    }finally{
      process.env.SALES_SQL_FIRST_SCOPE_CERTIFIED='false';
      process.env.SALES_SQL_FIRST_ENABLED='false';
    }
  }
  console.log(JSON.stringify({status:'SCOPE_PASS',...test}));
}
assert.equal(report.length,scopes.length);
console.log(JSON.stringify({status:'PASS',checked_scopes:report.length,
  compared_facts:report.reduce((n,row)=>n+row.expected_rows,0),scopes:report,
  note:'All recognized facts in selected monthly, daily and cross-month scopes; not all historical months or future data.'}));

const historicalPeriods=[];
for(let cursor=new Date(older+'-01T00:00:00Z');cursor.toISOString().slice(0,7)<=recent;cursor.setUTCMonth(cursor.getUTCMonth()+1)){
  historicalPeriods.push(cursor.toISOString().slice(0,7));
}
const historicalFilters={commercial_universe:'OWN_STORES'};
const seriesStarted=performance.now();
const series=await resolveSalesObservation({measure:'VIN_SALES',time:{from_period:older,to_period:recent,bucket:'MONTH'},filters:historicalFilters},run+'-series');
const series_ms=Math.round(performance.now()-seriesStarted);
assert.equal(series.authority,'P1_CERTIFIED');
assert.equal(series.payload.observations.length,historicalPeriods.length);
for(const period of historicalPeriods){
  const cutoff=lastDay(period);
  const {factSet}=await getSalesRunFactSet(run,{commercial_universe:'OWN_STORES',cutoff_date:cutoff});
  const expected=observeSalesSelection(factSet.select({...historicalFilters,date_from:period+'-01',date_to:cutoff})).payload.value;
  assert.equal(series.payload.observations.find(x=>x.period_identity===period)?.value,expected);
}
const groupStarted=performance.now();
const grouped=await resolveSalesObservation({measure:'VIN_SALES',time:{period:older},filters:historicalFilters,group_by:['STORE']},run+'-group');
const group_ms=Math.round(performance.now()-groupStarted);
assert.equal(grouped.authority,'P1_CERTIFIED');
assert.equal(grouped.temporal.cutoff_resolution,'LATEST_CERTIFIED_AVAILABLE');
const explicit=await resolveSalesObservation({measure:'VIN_SALES',time:{period:older,cutoff:grouped.temporal.cutoff},filters:historicalFilters,group_by:['STORE']},run+'-explicit-group');
assert.deepEqual(grouped.payload,explicit.payload);
console.log(JSON.stringify({status:'HISTORICAL_GROUP_PARITY_PASS',series_ms,group_ms,periods:historicalPeriods.length,group_members:grouped.payload.members.length}));

const {prepareBoundedSalesObservations}=await import('../lib/data-floor/sales/preparation.js');
process.env.SALES_SQL_FIRST_ENABLED='true';
process.env.SALES_SQL_FIRST_SCOPE_CERTIFIED='true';
try{
  const scope={...historicalFilters,date_from:older+'-01',date_to:lastDay(recent)};
  const capture=await prepareBoundedSalesObservations(scope);
  assert.ok(capture);
  let compared=0;
  const ids=new Set();
  for(const period of historicalPeriods){
    const filters={...historicalFilters,date_from:period+'-01',date_to:lastDay(period)};
    const {factSet:full}=await getSalesRunFactSet(run,{commercial_universe:'OWN_STORES',cutoff_date:filters.date_to});
    const factSet=capture.factSet(filters);
    ids.add(factSet.ref.preparation_id);
    assert.deepEqual(normalize(factSet.select(filters).facts),normalize(full.select(filters).facts));
    compared+=full.select(filters).facts.length;
    assert.equal(factSet.ref.source_scope,'SCOPED_CERTIFIED');
  }
  assert.equal(ids.size,1);
  assert.throws(()=>capture.factSet({...scope,date_from:'1900-01-01'}),/SALES_CAPTURE_SCOPE_MISMATCH/);
  assert.throws(()=>capture.factSet({...scope,commercial_universe:'DEALERS'}),/SALES_CAPTURE_SCOPE_MISMATCH/);
  const seriesStart=performance.now();
  const bounded=await resolveSalesObservation({measure:'VIN_SALES',time:{from_period:older,to_period:recent,bucket:'MONTH'},filters:historicalFilters},run+'-scoped-series');
  const bounded_series_ms=Math.round(performance.now()-seriesStart);
  assert.equal(bounded.coverage.source_scope,'SCOPED_CERTIFIED');
  assert.deepEqual(bounded.payload,series.payload);
  const groupStart=performance.now();
  const boundedGroup=await resolveSalesObservation({measure:'VIN_SALES',time:{period:older},filters:historicalFilters,group_by:['STORE']},run+'-scoped-group');
  const bounded_group_ms=Math.round(performance.now()-groupStart);
  assert.equal(boundedGroup.coverage.source_scope,'SCOPED_CERTIFIED');
  assert.equal(boundedGroup.temporal.cutoff,grouped.temporal.cutoff);
  assert.equal(boundedGroup.temporal.cutoff_resolution,'LATEST_CERTIFIED_AVAILABLE');
  assert.deepEqual(boundedGroup.payload,grouped.payload);
  console.log(JSON.stringify({status:'BOUNDED_HISTORY_PARITY_PASS',compared,preparations:ids.size,bounded_series_ms,bounded_group_ms,full_series_ms:series_ms,full_group_ms:group_ms}));
}finally{
  process.env.SALES_SQL_FIRST_ENABLED='false';
  process.env.SALES_SQL_FIRST_SCOPE_CERTIFIED='false';
}

 // Profile six closed months using the same candidate and recognition path.
process.env.SALES_SQL_FIRST_ENABLED='true';
process.env.SALES_SQL_FIRST_SCOPE_CERTIFIED='true';
try{
  const first=new Date(recent+'-01T00:00:00Z');
  first.setUTCMonth(first.getUTCMonth()-5);
  const startPeriod=first.toISOString().slice(0,7);
  const preparation={};
  const started=performance.now();
  const capture=await prepareBoundedSalesObservations({...historicalFilters,date_from:startPeriod+'-01',date_to:lastDay(recent)},{diagnostic_timings:preparation});
  assert.ok(capture);
  const preparation_wall_ms=Math.round(performance.now()-started);
  const cutoffs=[];
  let reference_ms=0;
  const {createHash}=await import('node:crypto');
  const {serializeSalesContent}=await import('../lib/data-floor/sales/capture.js');
  const {CERTIFIER_VERSION}=await import('../lib/data-floor/sales/contract.js');
  for(const cursor=new Date(first);cursor.toISOString().slice(0,7)<=recent;cursor.setUTCMonth(cursor.getUTCMonth()+1)){
    const period=cursor.toISOString().slice(0,7);
    const filters={...historicalFilters,date_from:period+'-01',date_to:lastDay(period)};
    const timings={};
    const begin=performance.now();
    const factSet=capture.factSet(filters,timings);
    const build_ms=Math.round(performance.now()-begin);
    const selectedAt=performance.now();
    const evidence=observeSalesSelection(factSet.select(filters));
    cutoffs.push({period,build_ms,...timings,selection_ms:Math.round(performance.now()-selectedAt),value:evidence.payload.value});
    assert.equal(evidence.authority,'P1_CERTIFIED');
    const referenceStart=performance.now();
    const expected='sha256:'+createHash('sha256').update(serializeSalesContent({
      version:'p1.sales.certified_fact_set.v1',u:factSet.u,base:factSet.base,
      network:factSet.base.map(row=>factSet.network(row)),certifier_version:CERTIFIER_VERSION,
    })).digest('hex');
    assert.equal(factSet.ref.fingerprint,expected);
    reference_ms+=performance.now()-referenceStart;
  }
  console.log(JSON.stringify({status:'SALES_SERIES_PROFILE',preparation_wall_ms,preparation,cutoffs,hash_parity:true,total_ms:Math.round(performance.now()-started-reference_ms)}));
}finally{
  process.env.SALES_SQL_FIRST_ENABLED='false';
  process.env.SALES_SQL_FIRST_SCOPE_CERTIFIED='false';
}

 // Exact old-vs-new SKU evidence on the same read-only PostgreSQL statement snapshot.
const {loadSkuEvidence}=await import('../lib/product-model-resolution/loadSkuEvidence.js');
const {queryDb}=await import('../lib/neon.js');
// Compile the old prefix with the original conditional expressions.
function originalSkuSql(sql,scoped){
  const start=sql.indexOf('WITH normalized_sales AS MATERIALIZED');
  const end=sql.indexOf('    ), cidef_model_candidates',start);
  assert.ok(start>=0&&end>start);
  const prefix=scoped?`WITH relevant_skus AS MATERIALIZED (
      SELECT DISTINCT master_norm(articulo) sku_norm FROM ventas_raw
      WHERE (btrim(nro_vin_chasis) = ANY($1::text[]) OR nullif(btrim(nro_vin_chasis),'') IS NULL)
        AND master_norm(articulo) IS NOT NULL
    ),`:'WITH';
  const predicate=scoped?'AND master_norm(articulo) IN (SELECT sku_norm FROM relevant_skus)':'';
  return sql.slice(0,start)+prefix+`
    source_skus AS MATERIALIZED (
      SELECT DISTINCT master_norm(articulo) sku_norm, upper(trim(nro_vin_chasis)) vin_norm
      FROM ventas_raw
      WHERE master_norm(articulo) IS NOT NULL AND nullif(trim(nro_vin_chasis),'') IS NOT NULL
        ${predicate}
    ), source_values AS MATERIALIZED (
      SELECT master_norm(articulo) sku_norm, min(trim(articulo)) sku_raw,
        min(trim(desc_articulo)) desc_articulo, min(trim(desc_mae_marca)) marca_raw,
        count(*)::bigint raw_rows, count(DISTINCT master_norm(desc_articulo))::bigint distinct_descriptions,
        count(DISTINCT master_norm(desc_mae_marca))::bigint distinct_brands
      FROM ventas_raw WHERE master_norm(articulo) IS NOT NULL
        ${predicate}
      GROUP BY master_norm(articulo)
`+sql.slice(end);
}
const firstSkuMonth=new Date(recent+'-01T00:00:00Z');
firstSkuMonth.setUTCMonth(firstSkuMonth.getUTCMonth()-5);
const skuScope={commercial_universe:'OWN_STORES',date_from:firstSkuMonth.toISOString().slice(0,10),date_to:lastDay(recent)};
const candidateSkuVins=(await semanticSalesCandidates(planSalesCandidates(skuScope,skuScope.date_to))).vins;
for(const vins of [null,[],candidateSkuVins]){
  let statement,params;
  await loadSkuEvidence({query:async(sql,args)=>{statement=sql;params=args;return [];}},vins);
  const original=originalSkuSql(statement,vins!==null);
  // Compare all columns and duplicates, not only SKU identities.
  const result=await queryDb(`WITH old_result AS MATERIALIZED (${original}),
    new_result AS MATERIALIZED (${statement})
    SELECT (SELECT count(*) FROM old_result)::int old_n,
      (SELECT count(*) FROM new_result)::int new_n,
      (SELECT count(*) FROM (SELECT * FROM old_result EXCEPT ALL SELECT * FROM new_result) d)::int missing,
      (SELECT count(*) FROM (SELECT * FROM new_result EXCEPT ALL SELECT * FROM old_result) d)::int extra`,params);
  assert.equal(Number(result[0].missing),0);
  assert.equal(Number(result[0].extra),0);
  const start=performance.now();
  await queryDb(original,params);
  const old_ms=Math.round(performance.now()-start);
  const next=performance.now();
  await queryDb(statement,params);
  const new_ms=Math.round(performance.now()-next);
  console.log(JSON.stringify({status:'SKU_EVIDENCE_PARITY_PASS',candidate_vins:vins?.length??null,...result[0],old_ms,new_ms}));
}
