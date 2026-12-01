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
