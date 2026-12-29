import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';

export const CONTRACT = 'p3.interaction.v1';
export const FAMILIES = ['EXPECTATION_CLOSE','TRAJECTORY','HEALTH_DETERIORATION','COMPETITIVE_PERFORMANCE','EXPLANATION','FAIR_COMPARISON','PRODUCT_PLACE_FIT','FLOW_CONVERSION','FACTUAL','OTHER','UNCLASSIFIED'];
const uuid = z.string().uuid().transform(v=>v.toLowerCase());
const refs = z.array(z.string().min(1).max(200)).max(200).default([]).transform(a=>[...new Set(a)].sort());
export const interactionSchema = z.object({
  interaction_id: uuid,
  run_id: z.string().min(1).max(200),
  question: z.string().min(1).max(16000),
  answer: z.string().min(1).max(64000),
  family: z.enum(FAMILIES).default('UNCLASSIFIED'),
  delivery_status: z.enum(['GENERATED','DELIVERED','DELIVERY_UNKNOWN']),
  evidence_ids: refs,
  p2_execution_ids: refs,
}).strict().superRefine((v,ctx)=>{
  if (!v.question.trim() || !v.answer.trim()) ctx.addIssue({code:z.ZodIssueCode.custom,message:'Question and answer must not be blank'});
});
const invalid=code=>Object.assign(new Error(code),{code});
const hash=v=>createHash('sha256').update(v).digest();
export function keyFromEnv(value){
  if(typeof value!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(value))return null;
  const key=Buffer.from(value,'base64');
  return key.length===32&&key.toString('base64')===value?key:null;
}
// Open append-only ingestion matches the existing anonymous MCP. Only the
// server holds the encryption key; callers never receive it or supply it.
export function interactionAccess(env=process.env){
  return keyFromEnv(env.P3_INTERACTION_ENCRYPTION_KEY);
}

function aad(eventId,runId){return Buffer.from(JSON.stringify([CONTRACT,eventId,runId]));}
export function sealInteraction(question,answer,key,eventId,runId){
  const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key,iv);
  c.setAAD(aad(eventId,runId));
  const ciphertext=Buffer.concat([c.update(JSON.stringify({question,answer}),'utf8'),c.final()]);
  return {algorithm:'AES-256-GCM',iv:iv.toString('base64'),tag:c.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
}
export function openInteraction(sealed,key,eventId,runId){
  if(sealed?.algorithm!=='AES-256-GCM')throw invalid('INVALID_CIPHERTEXT');
  const c=createDecipheriv('aes-256-gcm',key,Buffer.from(sealed.iv,'base64'));
  c.setAAD(aad(eventId,runId));c.setAuthTag(Buffer.from(sealed.tag,'base64'));
  return JSON.parse(Buffer.concat([c.update(Buffer.from(sealed.ciphertext,'base64')),c.final()]).toString('utf8'));
}
function sameRecordFingerprint(record,key){
  // Domain-separated HMAC prevents dictionary attacks against short questions.
  return createHmac('sha256',key).update(CONTRACT+'\0'+JSON.stringify(record)).digest('hex');
}
export async function recordInteraction(pool,raw,key){
  if(!Buffer.isBuffer(key)||key.length!==32)throw invalid('INTERACTION_DISABLED');
  const parsed=interactionSchema.safeParse(raw);
  if(!parsed.success)throw invalid('INVALID_INTERACTION');
  const record=parsed.data;
  const {interaction_id,run_id,question,answer,family,delivery_status,evidence_ids,p2_execution_ids}=record;
  const fingerprint=sameRecordFingerprint(record,key);
  const metadata={contract:CONTRACT,interaction_id,family,delivery_status,
    evidence_ids,p2_execution_ids,authority:'P3_CLIENT_REPORTED',capture_authority:'ANONYMOUS_CLIENT_REPORTED',delivery_authority:'CLIENT_DECLARED'};
  const receipt={...metadata,run_id};
  const input={...metadata,sealed:sealInteraction(question,answer,key,interaction_id,run_id)};
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout = '5s'");
    // Never create free-form new runs from the open capture tool. Lock the
    // existing root to serialize retries and enforce one conversation per run.
    const {rows:[root]}=await client.query('SELECT parent_run_id,floor FROM p3_runs WHERE run_id=$1 FOR UPDATE',[run_id]);
    if(!root||root.parent_run_id!==null||root.floor!=='ROOT')throw invalid('RUN_IDENTITY_VIOLATION');
    const {rows:[prior]}=await client.query(`SELECT event_id,input_fingerprint,sequence_no FROM p3_events
      WHERE run_id=$1 AND floor='P3' AND tool_name='p3_record_interaction' ORDER BY sequence_no LIMIT 1`,[run_id]);
    if(prior){
      if(prior.event_id!==interaction_id||prior.input_fingerprint!==fingerprint)throw invalid('INTERACTION_RUN_ALREADY_RECORDED');
      await client.query('COMMIT');
      return {...receipt,sequence_no:String(prior.sequence_no),status:'ALREADY_RECORDED'};
    }
    // Explicit references assert use by the client; only same-run successful original evidence is eligible.
    if(evidence_ids.length||p2_execution_ids.length){
      const {rows}=await client.query(`SELECT DISTINCT floor,
             CASE WHEN floor='P1' THEN output_json->>'evidence_id'
                  ELSE output_json#>>'{lineage,execution_id}' END AS reference
         FROM p3_events WHERE run_id=$1 AND status='SUCCESS' AND
          ((floor='P1' AND output_json->>'authority'='P1_CERTIFIED' AND output_json->>'evidence_id'=ANY($2::text[]))
           OR (floor='P2' AND tool_name='p2_execute' AND output_json->>'status'='EXECUTED'
                   AND output_json#>>'{lineage,execution_id}'=ANY($3::text[])))`,
        [run_id,evidence_ids,p2_execution_ids]);
      const found=new Set(rows.map(r=>r.floor+':'+r.reference));
      if(evidence_ids.some(ref=>!found.has('P1:'+ref))||p2_execution_ids.some(ref=>!found.has('P2:'+ref)))throw invalid('INTERACTION_REFERENCE_NOT_FOUND');
    }
    const {rows:inserted}=await client.query(`INSERT INTO p3_events
      (event_id,run_id,floor,tool_name,status,input_fingerprint,output_fingerprint,input_json,output_json)
      VALUES($1,$2,'P3','p3_record_interaction','SUCCESS',$3,$4,$5::jsonb,$6::jsonb)
      ON CONFLICT(event_id) DO NOTHING RETURNING sequence_no`,
      [interaction_id,run_id,fingerprint,hash(JSON.stringify(receipt)).toString('hex'),JSON.stringify(input),JSON.stringify(receipt)]);
    let sequence_no=inserted[0]?.sequence_no;
    if(sequence_no==null){
      const {rows:[existing]}=await client.query('SELECT run_id,tool_name,input_fingerprint,sequence_no FROM p3_events WHERE event_id=$1',[interaction_id]);
      if(!existing||existing.run_id!==run_id||existing.tool_name!=='p3_record_interaction'||existing.input_fingerprint!==fingerprint)throw invalid('INTERACTION_ID_CONFLICT');
      sequence_no=existing.sequence_no;
    }else await client.query('UPDATE p3_runs SET updated_at=now() WHERE run_id=$1',[run_id]);
    await client.query('COMMIT');
    return {...receipt,sequence_no:String(sequence_no),status:inserted.length?'RECORDED':'ALREADY_RECORDED'};
  }catch(error){
    await client.query('ROLLBACK').catch(()=>{});
    // Do not return PostgreSQL messages or user text to clients.
    const safe=['RUN_IDENTITY_VIOLATION','INTERACTION_REFERENCE_NOT_FOUND','INTERACTION_ID_CONFLICT','INTERACTION_RUN_ALREADY_RECORDED'];
    throw invalid(safe.includes(error?.code)?error.code:'INTERACTION_JOURNAL_UNAVAILABLE');
  }finally{client.release();}
}
