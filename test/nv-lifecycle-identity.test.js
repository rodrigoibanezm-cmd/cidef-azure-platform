import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveLifecycle} from '../lib/data-floor/nv/lifecycle-identity.js';
const d=n=>'2026-09-'+String(n).padStart(2,'0');
const event=(nv,n,op,v,abono=false,event='FIRST_OBSERVED')=>({run_hash:'r',nv,source_date:d(n),event,payload:{abono,rows:[{nro_operacion:op,chasis:v,etapa:'EA'}]}});
const sale=(operation,vin,n)=>({operation,vin,invoice_date:d(n),evidence_id:'synthetic'});
const run=(events,sales=[],feature=5,end=30)=>resolveLifecycle({events,sales,run_hash:'r',feature_cutoff:d(feature),outcome_cutoff:d(end)}).results;
test('original operation plus VIN, later operation never leaks into features',()=>{
 const [x]=run([event('a',1,null,'X'),event('a',8,'A','X',true,'STATE_CHANGED')],[sale('A','X',9)]);
 assert.equal(x.outcome,'ORIGINAL_INVOICED');assert.equal(x.invoice_date,d(9));assert.equal(x.abono,false);
});
test('VIN alone is not original conversion',()=>assert.equal(run([event('a',1,null,'X',true)],[sale('B','X',9)])[0].outcome,'UNKNOWN'));
test('different operation is only possible reassignment',()=>assert.equal(run([event('a',1,'A','X')],[sale('B','X',9)])[0].outcome,'POSSIBLE_REASSIGNMENT'));
test('multiple operations or shared operation quarantine',()=>{
 assert.equal(run([event('a',1,'A','X'),event('a',8,'B','X',false,'STATE_CHANGED')])[0].outcome,'AMBIGUOUS');
 assert.ok(run([event('a',1,'A','X'),event('b',2,'A','Y')]).every(x=>x.outcome==='AMBIGUOUS'));
});
test('absence is unknown, never cancellation; future snapshot does not leak',()=>{
 const events=[event('a',1,'A','X',true),event('a',3,null,null,false,'NOT_OBSERVED'),event('a',8,'A','Y',false,'REAPPEARED')];
 const [x]=run(events);assert.equal(x.abono,null);assert.deepEqual(x.observed_vins,[]);assert.equal(x.outcome,'UNKNOWN');
});
test('same day sale, old sale, and cutoff',()=>{
 assert.equal(run([event('a',1,'A','X')],[sale('A','X',1)])[0].outcome,'ORIGINAL_INVOICED');
 assert.equal(run([event('a',2,'A','X')],[sale('A','X',1)])[0].outcome,'AMBIGUOUS');
 assert.equal(run([event('a',1,'A','X')],[sale('A','X',20)],5,10)[0].invoice_date,null);
});
test('mixed runs rejected',()=>assert.throws(()=>run([{...event('a',1,'A','X'),run_hash:'other'}]),/Mixed run/));
test('duplicate receipt rows do not duplicate notes',()=>{
 const e=event('a',1,'A','X',true);e.payload.rows.push({...e.payload.rows[0]});
 assert.equal(run([e],[sale('A','X',3)]).length,1);
});
