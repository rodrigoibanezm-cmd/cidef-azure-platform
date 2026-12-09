import test from 'node:test';
import assert from 'node:assert/strict';
import {recordsFor,pushSalesforceSnapshot} from '../scripts/publish-salesforce-snapshot.js';
const snapshot={contract:'salesforce.commercial.snapshot.v1',network:'OWN_STORES',published_only:true,period:'2026-12',model_families:[{model_id:'2',familia:'SUV'}],snapshots:[{period:'2026-12',cutoff:'2026-12-09',authority:'P1_CERTIFIED',measure:'VIN_SALES',generation_id:'g',evidence_id:'e',run_id:'r',total:2,rows:[{date:'2026-12-09',seller_id:'1',store_id:'2',brand_id:'3',model_id:'2',units:2,vin:'PRIVATE'}]}]};
const env={SF_INSTANCE_URL:'https://test.my.salesforce.com',SF_CLIENT_ID:'fixture',SF_CLIENT_SECRET:'fixture'};
function fixture({stale=false,reject=false,mismatch=false}={}){
  let rows=stale?[{Period__c:'2026-12',Cutoff__c:'2026-12-10'}]:[],writes=0;
  const request=async(url,opts)=>{
    const response=x=>({ok:true,json:async()=>x});
    if(url.endsWith('/token'))return response({access_token:'fixture',instance_url:env.SF_INSTANCE_URL});
    if(url.includes('/query?'))return response({done:true,records:rows});
    assert.equal(opts.method,'PATCH');
    const body=JSON.parse(opts.body);assert.equal(body.allOrNone,true);writes++;
    if(reject)return response([{success:false}]);
    if(!mismatch)rows=body.records;
    return response(body.records.map(()=>({success:true})));
  };
  return {request,writes:()=>writes};
}
test('project only certified fields, no private data',()=>{const r=recordsFor(snapshot);assert.equal(r[0].Units__c,2);assert(!JSON.stringify(r).includes('PRIVATE'));assert.throws(()=>recordsFor({...snapshot,snapshots:[{...snapshot.snapshots[0],total:3}]}),/PARITY/);});
test('atomic publication, readback and retry idempotence',async()=>{const f=fixture();const r=recordsFor(snapshot);assert.equal((await pushSalesforceSnapshot(r,{env,request:f.request})).changed,1);assert.equal((await pushSalesforceSnapshot(r,{env,request:f.request})).changed,0);assert.equal(f.writes(),1);});
test('reject stale, failed and unverifiable writes',async()=>{const r=recordsFor(snapshot);for(const [opts,pattern] of [[{stale:true},/STALE/],[{reject:true},/ATOMIC/],[{mismatch:true},/READBACK/]]){const f=fixture(opts);await assert.rejects(pushSalesforceSnapshot(r,{env,request:f.request}),pattern);if(opts.stale)assert.equal(f.writes(),0);}});
test('missing credentials fail closed',async()=>{await assert.rejects(pushSalesforceSnapshot(recordsFor(snapshot),{env:{},request:()=>{throw Error('unexpected')}}),/CREDENTIALS/);});
