// Read-only candidate retrieval. Never write to Salesforce or infer an NV link.
import { createHash } from 'node:crypto';
import { validDate } from '../../src/loaders/sales/source-io.js';
const origin = value => {
  const u = new URL(value);
  if (u.protocol !== 'https:' || !u.hostname.endsWith('.salesforce.com') || u.username || u.password || u.port || u.pathname !== '/' || u.search || u.hash)
    throw Error('SF_INVALID_ORIGIN');
  return u.origin;
};
const shift = (day, days) => new Date(Date.parse(day+'T00:00:00Z')+days*86400000).toISOString().slice(0,10);
const result = (status, from, to, rows=[]) => ({
  status, from, to, rows, signature: createHash('sha256').update(JSON.stringify([status,from,to,rows])).digest('hex')
});
export async function readNvSalesforceCandidates(cutoff, {env=process.env, request=fetch}={}) {
  if (!validDate(cutoff)) throw Error('NV_INVALID_CUTOFF');
  const from=shift(cutoff,-90), to=shift(cutoff,1);
  if (!env.SF_INSTANCE_URL || !env.SF_CLIENT_ID || !env.SF_CLIENT_SECRET)
    return result('SF_CREDENTIALS_UNAVAILABLE',from,to);
  try {
    const base=origin(env.SF_INSTANCE_URL);
    const signal=AbortSignal.timeout(15000);
    const call=async(url,options={})=>{
      const r=await request(url,{...options,signal,redirect:'error'});
      if (!r.ok) throw Error('SF_READ_FAILED');
      return r.json();
    };
    const auth=await call(base+'/services/oauth2/token',{method:'POST',body:new URLSearchParams({
      grant_type:'client_credentials',client_id:env.SF_CLIENT_ID,client_secret:env.SF_CLIENT_SECRET})});
    if (!auth.access_token) throw Error('SF_AUTH_INVALID');
    const api=origin(auth.instance_url||base);
    const fields='Id,Name,Company,RUT__c,RUT_Empresa__c,ConvertedOpportunityId,CreatedDate,LeadSource,Status';
    const query=`SELECT ${fields} FROM Lead WHERE CreatedDate >= ${from}T00:00:00Z AND CreatedDate < ${to}T06:00:00Z AND (RUT__c != null OR RUT_Empresa__c != null) ORDER BY Id`;
    const headers={Authorization:'Bearer '+auth.access_token};
    let path='/services/data/v65.0/query?q='+encodeURIComponent(query), total=null;
    const rows=[];
    for(let page=0;page<20;page++){
      const data=await call(api+path,{headers});
      if (!Array.isArray(data.records) || !Number.isSafeInteger(data.totalSize) || data.totalSize>20000 ||
        (total!==null&&total!==data.totalSize)) throw Error('SF_INCOMPLETE');
      total=data.totalSize;
      for(const r of data.records){
        if(!Number.isFinite(Date.parse(r.CreatedDate)) || !/^00Q[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(r.Id) ||
          (r.ConvertedOpportunityId && !/^006[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(r.ConvertedOpportunityId)))
          throw Error('SF_INVALID_ID');
        rows.push({id:r.Id,name:r.Name??null,company:r.Company??null,rut:r.RUT__c??null,company_rut:r.RUT_Empresa__c??null,
          opportunity_id:r.ConvertedOpportunityId??null,created_at:r.CreatedDate??null,origin:r.LeadSource??null,lead_status:r.Status??null});
      }
      if(data.done===true){
        if(rows.length!==total || new Set(rows.map(r=>r.id)).size!==total) throw Error('SF_INCOMPLETE');
        return result('COMPLETE_VISIBLE_LEADS',from,to,rows.sort((a,b)=>a.id.localeCompare(b.id)));
      }
      if(typeof data.nextRecordsUrl!=='string'||!/^\/services\/data\/v65\.0\/query\/[A-Za-z0-9_-]+$/.test(data.nextRecordsUrl)) throw Error('SF_INVALID_PAGE');
      path=data.nextRecordsUrl;
    }
    throw Error('SF_PAGE_LIMIT');
  } catch {
    // An unavailable/partial source is NOT an empty CRM. No raw response or credentials in logs.
    return result('SF_READ_UNAVAILABLE',from,to);
  }
}
