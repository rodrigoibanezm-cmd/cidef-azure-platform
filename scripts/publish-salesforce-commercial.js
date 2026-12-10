// Deliver certified, non-PII commercial aggregates to private Salesforce storage.
// Same Azure derived runner and institutional OAuth; no Salesforce callouts.
const TYPE='CidefCommercialAggregate__c';
const fail=code=>Object.assign(new Error(code),{code});
function origin(value){
  const u=new URL(value);
  if(u.protocol!=='https:'||!u.hostname.endsWith('.salesforce.com')||
     u.username||u.password||u.port||u.pathname!=='/'||u.search||u.hash)
    throw fail('GLOBAL_SF_INVALID_ORIGIN');
  return u.origin;
}
export async function pushCommercialSnapshots(records,{env=process.env,request=fetch}={}){
  if(!env.SF_INSTANCE_URL||!env.SF_CLIENT_ID||!env.SF_CLIENT_SECRET)
    throw fail('GLOBAL_SF_CREDENTIALS_MISSING');
  const base=origin(env.SF_INSTANCE_URL);
  const call=async(url,options,code)=>{
    let response;
    try {response=await request(url,{...options,redirect:'error',signal:AbortSignal.timeout(60000)});}
    catch {throw fail(code+'_TRANSPORT');}
    if(!response.ok)throw fail(code+'_HTTP_'+response.status);
    try {return await response.json();}catch{throw fail(code+'_JSON');}
  };
  const auth=await call(base+'/services/oauth2/token',{method:'POST',body:new URLSearchParams({
    grant_type:'client_credentials',client_id:env.SF_CLIENT_ID,client_secret:env.SF_CLIENT_SECRET,
  })},'GLOBAL_SF_AUTH');
  if(!auth.access_token||typeof auth.access_token!=='string')throw fail('GLOBAL_SF_AUTH_INVALID');
  const api=origin(auth.instance_url||base)+'/services/data/v65.0';
  const headers={Authorization:'Bearer '+auth.access_token,'Content-Type':'application/json'};
  const periods=records.map(x=>x.Period__c);
  if(!periods.length||periods.length>7||new Set(periods).size!==periods.length||
     periods.some(p=>!/^\d{4}-(0[1-9]|1[0-2])$/.test(p)))throw fail('GLOBAL_SF_INVALID_PERIODS');
  const fields=['Period__c','Cutoff__c','Generation__c','Payload__c'];
  const query='SELECT '+fields.join(',')+' FROM '+TYPE+' WHERE Period__c IN ('+
    periods.map(x=>"'"+x+"'").join(',')+')';
  const read=()=>call(api+'/query?q='+encodeURIComponent(query),{headers},'GLOBAL_SF_READ');
  const current=await read();
  if(current.done!==true||!Array.isArray(current.records))throw fail('GLOBAL_SF_INCOMPLETE_READ');
  const existing=new Map(current.records.map(x=>[x.Period__c,x]));
  const same=(a,b)=>a&&fields.every(f=>a[f]===b[f]);
  for(const r of records){
    if(r.attributes?.type!==TYPE||typeof r.Payload__c!=='string'||
       r.Payload__c.length>131072||existing.get(r.Period__c)?.Cutoff__c>r.Cutoff__c)
      throw fail('GLOBAL_SF_INVALID_RECORD');
  }
  const changed=records.filter(x=>!same(existing.get(x.Period__c),x));
  if(changed.length){
    const result=await call(api+'/composite/sobjects/'+TYPE+'/Period__c',{
      method:'PATCH',headers,body:JSON.stringify({allOrNone:true,records:changed}),
    },'GLOBAL_SF_UPSERT');
    if(!Array.isArray(result)||result.length!==changed.length||
       result.some(x=>x.success!==true))throw fail('GLOBAL_SF_ATOMIC_UPSERT_FAILED');
  }
  const after=changed.length?await read():current;
  if(after.done!==true||!Array.isArray(after.records)||
     records.some(x=>!same(after.records.find(v=>v.Period__c===x.Period__c),x)))
    throw fail('GLOBAL_SF_READBACK_MISMATCH');
  return {published:true,changed:changed.length,periods};
}
