import test from 'node:test';
import assert from 'node:assert/strict';
import { loadNvRun, salesForNv, buildNvLifecycleEvidence } from '../lib/data-floor/nv/lifecycle-evidence.js';
const date=n=>'2026-09-'+String(n).padStart(2,'0');
const hash='a'.repeat(64);
const manifest={temporal_semantics:'SOURCE_FILENAME_DATE_NOT_VERIFIED_AVAILABLE_AT',
  source_days:3,missing_source_days:[],distinct_nv:1};
const mk=(n,event='FIRST_OBSERVED',operation='A',vin='X',abono=false)=>({
  nv:'N1',source_date:date(n),event,payload:{abono,rows:[{nro_operacion:operation,chasis:vin}]}});
const sourceDays=[1,2,3].map(date);
const history={run_hash:hash,source_from:date(1),source_to:date(3),source_days:sourceDays,
  source_manifest_hash:'source-fp',manifest,events:[{...mk(1),run_hash:hash}]};
const factSet={ref:{commercial_universe:'COMPANY',effective_cutoff_date:date(3),
  fingerprint:'fingerprint'},base:[{source_id:1,vin:'X',nro_operacion:'A',
    fecha_factura_iso:date(2)}]};
test('reads the persisted run and source manifests consistently',async()=>{
 const query=async sql=>{
  if(sql.includes('nv_history_runs_v01'))return [{source_from:date(1),source_to:date(3),manifest}];
  if(sql.includes("event='SOURCE_MANIFEST'"))return sourceDays.map(d=>({source_date:d,payload:{source:{sha256:d}}}));
  return [{...mk(1),payload:mk(1).payload}];
 };
 const h=await loadNvRun(hash,{query});
 assert.equal(h.events[0].run_hash,hash);assert.equal(h.source_days.length,3);
});
test('rejects missing source day and mixed run identities',async()=>{
 const query=async sql=>sql.includes('nv_history_runs_v01')
 ?[{source_from:date(1),source_to:date(3),manifest}]
 :sql.includes("event='SOURCE_MANIFEST'")?[{source_date:date(1),payload:{}}]:[];
 await assert.rejects(loadNvRun(hash,{query}),/NV_HISTORY_INCONSISTENT/);
});
test('P1 uses physical invoice date and rejects partial source',()=>{
 assert.equal(salesForNv(factSet,{cutoff:date(3)}).sales[0].invoice_date,date(2));
 assert.throws(()=>salesForNv({...factSet,ref:{...factSet.ref,source_scope:'PARTIAL_SOURCE'}},
   {cutoff:date(3)}),/NV_SALES_SCOPE_UNCERTIFIED/);
});
test('missing operation is excluded, never guessed from VIN',()=>{
 const r=salesForNv({...factSet,base:[{vin:'X',fecha_factura_iso:date(2)}]},{cutoff:date(3)});
 assert.equal(r.sales.length,0);assert.equal(r.excluded.missing_operation,1);
});
test('P3 journal contains stable lineage and no NV/VIN/PII',async()=>{
 let written=null;
 const e=await buildNvLifecycleEvidence({run_id:'run-synthetic',run_hash:hash,
    feature_cutoff:date(1),outcome_cutoff:date(3)},{
    loadHistory:async()=>history,loadSales:async()=>factSet,
    journal:async record=>{written=record;}
  });
 assert.equal(e.results[0].outcome,'ORIGINAL_INVOICED');
 assert.equal(written.floor,'P1');assert.equal(written.run_id,'run-synthetic');
 assert.equal(written.output.lineage.nv_count,1);
 assert.ok(!JSON.stringify(written).includes('N1'));
 assert.ok(!JSON.stringify(written).includes('"vin":"X"'));
});
test('no P3 output when coverage is insufficient',async()=>{
 let called=false;
 await assert.rejects(buildNvLifecycleEvidence({run_id:'r',run_hash:hash,
   feature_cutoff:date(1),outcome_cutoff:date(3)},{
   loadHistory:async()=>({...history,source_days:[date(1)]}),
   loadSales:async()=>factSet,journal:async()=>{called=true;}
 }),/NV_INSUFFICIENT_COVERAGE/);
 assert.equal(called,false);
});
test('cross-row operation/VIN combination never converts',async()=>{
 const e=await buildNvLifecycleEvidence({run_id:'r',run_hash:hash,
 feature_cutoff:date(1),outcome_cutoff:date(3)},{
 loadHistory:async()=>({...history,events:[{...mk(1),run_hash:hash,payload:{rows:[
  {nro_operacion:'A',chasis:'Y'},{nro_operacion:'B',chasis:'X'}]}}]}),
 loadSales:async()=>factSet,journal:async()=>{}});
 assert.equal(e.results[0].outcome,'AMBIGUOUS');
});

test('P2 Data adapter anonymizes notes and journals count only',async()=>{
 const {prepareNvLifecycleForData,executeNvDataPreparation}=await import('../lib/p2/statistics/evidence-adapter.js');
 let calls=[];
 const prepared=await executeNvDataPreparation({run_id:'run',run_hash:hash,
  feature_cutoff:date(1),outcome_cutoff:date(3)},{
  loadHistory:async()=>history,loadSales:async()=>factSet,journal:async x=>{calls.push(x);}
 });
 assert.equal(calls.length,2);assert.deepEqual(calls.map(x=>x.floor),['P1','P2']);
 assert.equal(prepared.rows[0].outcome,'ORIGINAL_INVOICED');
 assert.equal(prepared.rows[0].observation,1);
 assert.ok(!JSON.stringify(prepared).includes('N1'));
 assert.ok(!JSON.stringify(calls).includes('N1'));
 assert.throws(()=>prepareNvLifecycleForData({status:'RESEARCH_ONLY',evidence_contract:'wrong'}),/NV manifest/);
});
