// One explicitly selected record, read-only. Do not print secrets in shell history.
import pg from 'pg';
import { keyFromEnv, openInteraction, CONTRACT } from '../lib/p3/interaction.js';
const [id]=process.argv.slice(2);
if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id??''))throw new Error('Provide one interaction UUID');
const key=keyFromEnv(process.env.P3_INTERACTION_ENCRYPTION_KEY);
if(!key||!process.env.P3_READONLY_DATABASE_URL)throw new Error('Private encryption key and read-only DB URL required');
const client=new pg.Client({connectionString:process.env.P3_READONLY_DATABASE_URL,statement_timeout:5000});
try{
  await client.connect();await client.query('BEGIN READ ONLY');
  const {rows:[row]}=await client.query(`SELECT run_id,input_json,output_json,created_at FROM p3_events
    WHERE event_id=$1 AND floor='P3' AND tool_name='p3_record_interaction'`,[id.toLowerCase()]);
  if(!row||row.input_json?.contract!==CONTRACT)throw new Error('Interaction not found');
  const {sealed,...meta}=row.input_json;
  const transcript=openInteraction(sealed,key,id.toLowerCase(),row.run_id);
  await client.query('COMMIT');
  process.stdout.write(JSON.stringify({...meta,run_id:row.run_id,created_at:row.created_at,...transcript},null,2)+'\n');
}catch{
  await client.query('ROLLBACK').catch(()=>{});
  process.stderr.write('Cannot read authorized interaction\n');process.exitCode=1;
}finally{await client.end().catch(()=>{});}
