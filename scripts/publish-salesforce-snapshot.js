// Azure-owned delivery of already certified monthly aggregates, never RAW.
import {createHash} from 'node:crypto';
import {readSnapshot} from '../motor-test-azure/salesforce-snapshot.js';
const OBJECT='CidefSalesSnapshot__c';
const API='v65.0';
const fail=code=>Object.assign(new Error(code),{code});
function origin(value){
  const u=new URL(value);
  if(u.protocol!=='https:'||!u.hostname.endsWith('.salesforce.com')||u.username||u.password||u.port||u.pathname!=='/'||u.search||u.hash)throw fail('SF_INVALID_ORIGIN');
  return u.origin;
}
export function recordsFor(snapshot){
  if(snapshot.contract!=='salesforce.commercial.snapshot.v1'||snapshot.network!=='OWN_STORES'||snapshot.published_only!==true||!Array.isArray(snapshot.snapshots)||snapshot.snapshots.length<1||snapshot.snapshots.length>7)throw fail('SF_INVALID_SNAPSHOT');
  const families=new Map(snapshot.model_families.map(m=>[m.model_id,m.familia]));
  const periods=new Set();
  return snapshot.snapshots.map(s=>{
    if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(s.period)||periods.has(s.period)||s.period>snapshot.period||s.authority!=='P1_CERTIFIED'||s.measure!=='VIN_SALES'||!s.cutoff.startsWith(s.period+'-')||![s.generation_id,s.evidence_id,s.run_id].every(x=>typeof x==='string'&&x.length>0&&x.length<=100)||!Number.isSafeInteger(s.total))throw fail('SF_INVALID_MONTH');
    periods.add(s.period);
    const cells=s.rows.map(c=>({date:c.date,store_id:c.store_id,seller_id:c.seller_id,brand_id:c.brand_id,model_id:c.model_id,units:c.units,family:families.get(c.model_id)??null}));
    if(cells.some(c=>!Number.isSafeInteger(c.units)||!c.date.startsWith(s.period+'-')||c.date>s.cutoff)||cells.reduce((n,c)=>n+c.units,0)!==s.total)throw fail('SF_TOTAL_PARITY');
    const payload=JSON.stringify(cells);
    if(payload.length>131072)throw fail('SF_PAYLOAD_LIMIT');
    return {attributes:{type:OBJECT},Period__c:s.period,Generation__c:s.generation_id,Evidence__c:s.evidence_id,Run__c:s.run_id,Cutoff__c:s.cutoff,Units__c:s.total,Payload__c:payload};
  });
}
export async function prepareSalesforceSnapshot(pool,period){
  const records=recordsFor(await readSnapshot(pool,period,7));
  if(!records.some(r=>r.Period__c===period))throw fail('SF_CURRENT_PERIOD_MISSING');
  return {records,signature:createHash('sha256').update(JSON.stringify(records)).digest('hex')};
}
export async function pushSalesforceSnapshot(records,{env=process.env,request=fetch}={}){
  if(!env.SF_INSTANCE_URL||!env.SF_CLIENT_ID||!env.SF_CLIENT_SECRET)throw fail('SF_CREDENTIALS_MISSING');
  const base=origin(env.SF_INSTANCE_URL);
  const call=async(url,options,code)=>{
    let response;
    try{response=await request(url,{...options,redirect:'error',signal:AbortSignal.timeout(60000)});}catch{throw fail(code+'_TRANSPORT');}
    if(!response.ok)throw fail(code+'_HTTP_'+response.status);
    try{return await response.json();}catch{throw fail(code+'_JSON');}
  };
  const auth=await call(base+'/services/oauth2/token',{method:'POST',body:new URLSearchParams({grant_type:'client_credentials',client_id:env.SF_CLIENT_ID,client_secret:env.SF_CLIENT_SECRET})},'SF_AUTH');
  if(typeof auth.access_token!=='string'||!auth.access_token)throw fail('SF_AUTH_INVALID');
  const api=origin(auth.instance_url||base)+'/services/data/'+API;
  const headers={Authorization:'Bearer '+auth.access_token,'Content-Type':'application/json'};
  const periods=records.map(r=>r.Period__c);
  if(!periods.length||periods.some(p=>!/^\d{4}-(0[1-9]|1[0-2])$/.test(p)))throw fail('SF_INVALID_PERIOD');
  const query='SELECT Period__c,Cutoff__c,Generation__c,Evidence__c,Run__c,Units__c,Payload__c FROM '+OBJECT+' WHERE Period__c IN ('+periods.map(p=>"'"+p+"'").join(',')+')';
  const read=()=>call(api+'/query?q='+encodeURIComponent(query),{headers},'SF_READ');
  const before=await read();
  if(before.done!==true||!Array.isArray(before.records))throw fail('SF_INCOMPLETE_READ');
  const existing=new Map(before.records.map(x=>[x.Period__c,x]));
  const fields=['Period__c','Cutoff__c','Generation__c','Evidence__c','Run__c','Units__c','Payload__c'];
  const same=(a,b)=>a&&fields.every(k=>a[k]===b[k]);
  for(const r of records)if(existing.get(r.Period__c)?.Cutoff__c>r.Cutoff__c)throw fail('SF_STALE_SNAPSHOT');
  const changed=records.filter(r=>!same(existing.get(r.Period__c),r));
  if(changed.length){
    const result=await call(api+'/composite/sobjects/'+OBJECT+'/Period__c',{method:'PATCH',headers,body:JSON.stringify({allOrNone:true,records:changed})},'SF_UPSERT');
    if(!Array.isArray(result)||result.length!==changed.length||result.some(x=>x.success!==true))throw fail('SF_ATOMIC_UPSERT_FAILED');
  }
  const after=changed.length?await read():before;
  if(after.done!==true||!Array.isArray(after.records)||records.some(r=>!same(after.records.find(x=>x.Period__c===r.Period__c),r)))throw fail('SF_READBACK_MISMATCH');
  return {published:true,changed:changed.length,months:records.map(r=>({period:r.Period__c,units:r.Units__c,cutoff:r.Cutoff__c,generation:r.Generation__c,evidence:r.Evidence__c}))};
}
