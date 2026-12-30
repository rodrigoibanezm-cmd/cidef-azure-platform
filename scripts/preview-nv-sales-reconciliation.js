// Manual, rollback-only preview. Never publish a commercial row or query Salesforce.
import pg from 'pg';
import { refreshNotaVentaCanonicoV01 } from '../lib/canonical/refresh-nota-venta-canonico-v01.js';
import { guardNvPreviewStatement } from '../lib/canonical/nv-preview-query-guard.js';
import { validDate } from '../src/loaders/sales/source-io.js';
const [cutoff,confirm,...rest]=process.argv.slice(2);
const url=process.env.AZURE_DATABASE_URL;
if(!validDate(cutoff)||confirm!=='--confirm-preview'||rest.length||!url){
  console.error('USAGE: node scripts/preview-nv-sales-reconciliation.js YYYY-MM-DD --confirm-preview (existing AZURE_DATABASE_URL)');
  process.exit(2);
}
let parsed;
try{parsed=new URL(url)}catch{console.error('INVALID_DATABASE_URL');process.exit(2)}
if(parsed.hostname!=='cidef-postgres-prod.postgres.database.azure.com'||parsed.searchParams.get('sslmode')!=='verify-full'){
  console.error('AZURE_POSTGRES_VERIFIED_TLS_REQUIRED');process.exit(2);
}
const client=new pg.Client({connectionString:url,ssl:{rejectUnauthorized:true},connectionTimeoutMillis:10000});
// Only temporary tables may be written. The existing candidate computation
// runs under REPEATABLE READ, with unconditional rollback and a SQL allowlist.
const execute=async(sql,params=[])=>{
  guardNvPreviewStatement(sql);
  return (await client.query(sql,params)).rows;
};
try{
  await client.connect();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  const [snapshot]=await execute("SELECT pg_current_snapshot()::text AS snapshot");
  const [history]=await execute("SELECT run_hash FROM public.nv_history_runs_v01 WHERE source_to<=$1::date ORDER BY source_to DESC,created_at DESC LIMIT 1",[cutoff]);
  const from=new Date(Date.parse(cutoff)-90*86400000).toISOString().slice(0,10);
  const result=await refreshNotaVentaCanonicoV01({cutoff,execute,historyRun:history?.run_hash??null,
    salesforce:{status:'PREVIEW_NOT_REQUESTED',from,rows:[]},previewOnly:true});
  await client.query('ROLLBACK');
  console.log(JSON.stringify({status:'PREVIEW_ROLLED_BACK',snapshot:snapshot.snapshot,...result},null,2));
}catch(e){
  console.error(JSON.stringify({status:'PREVIEW_FAILED_ROLLED_BACK',code:/^[A-Z0-9_]+$/.test(String(e.code??''))?e.code:'NV_PREVIEW_ERROR'}));
  process.exitCode=1;
}finally{await client.query('ROLLBACK').catch(()=>{});await client.end().catch(()=>{})}
