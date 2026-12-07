// NV history reconstruction; optional explicit --persist to isolated PostgreSQL history.
// Default is read-only. No customer data in logs. No P1 certification implied.
// Persist full history from earliest available source; immutable source versions, atomic commit.
// Run inside the existing SALES loader environment: node scripts/reconstruct-nv-history.js FROM TO
// Dates refer to the source filename, NOT the historical ingestion time.
// Each source is a full snapshot; absence is not a cancellation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createWriteStream, createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';

const PREFIX = 'ventas/Listado_Notas_de_Venta_';
const BRANDS = new Set(['DFLM','DFM','FOTON','ZNA','ZNA DONGFENG']);
const FIELDS = ['nota_de_venta','nro_operacion','fecha_nota_de_venta','fecha_creacion_nv',
  'desc_sucursal_vta','vendedor','desc_mae_marca','modelo','chasis','factura',
  'fecha_factura','numero_recibo','importe','etapa','esta_autorizado','esta_pendiente_entrega'];
const clean = value => String(value ?? '').trim() || null;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const iso = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) &&
  Number.isFinite(Date.parse(d+'T00:00:00Z')) &&
  new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
function sourceDate(key) {
  if(!key.startsWith(PREFIX))return null;
  const suffix=key.slice(PREFIX.length);
  const m=suffix.match(/^(\d{4})_(\d{2})_(\d{2})\.xlsx$/)??suffix.match(/^(\d{4})(\d{2})(\d{2})\.xlsx$/);
  if(!m)return null;
  const d=m.slice(1).join('-');
  return iso(d)?d:null;
}
function days(from,to) {
  if (!iso(from)||!iso(to)||from>to) throw Error('Invalid date range');
  const n=(Date.parse(to)-Date.parse(from))/86400000+1;
  if(n>366) throw Error('Maximum 366 source days per run');
  return Array.from({length:n},(_,i)=>new Date(Date.parse(from)+i*86400000).toISOString().slice(0,10));
}
function isPaid(row) {
  // Match the observed numeric receipt/positive amount rule; no invented receipt date.
  return /^\d+$/.test(row.numero_recibo??'') && /^[0-9]+(?:\.[0-9]+)?$/.test(row.importe??'') && Number(row.importe)>0;
}
function normalizeSheet(sheet) {
  const ix = FIELDS.map(k=>sheet.columns.indexOf(k));
  if(ix.some(i=>i<0)) throw Error('Missing required NV columns');
  const grouped=new Map(); let skipped=0, unresolved=0, duplicates=0, included=0;
  for(const values of sheet.rows){
    const row=Object.fromEntries(FIELDS.map((k,i)=>[k,clean(values[ix[i]])]));
    if(!BRANDS.has((row.desc_mae_marca??'').toUpperCase())){skipped++;continue;}
    if(!row.nota_de_venta){unresolved++;continue;}
    included++;
    // Preserve each distinct receipt/invoice/VIN row, including contradictory rows.
    // No matching on customer name or assignment of future receipts to past snapshots.
    const key=row.nota_de_venta;
    if(!grouped.has(key))grouped.set(key,new Map());
    const set=grouped.get(key),sig=hash(row);
    if(set.has(sig))duplicates++;
    else set.set(sig,row);
  }
  const notes=new Map();
  for(const [key,set] of grouped){
    const rows=[...set.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([,row])=>row);
    notes.set(key,{rows,sig:hash(rows),abono:rows.some(isPaid),
      identity_conflict:new Set(rows.map(r=>r.nro_operacion).filter(Boolean)).size>1});
  }
  return {notes,skipped,unresolved,duplicates,included};
}
function observe(previous, current, date, previousDate, source, emit) {
  const next = new Map();
  const gap = previousDate===null || Date.parse(date)-Date.parse(previousDate)>86400000;
  for(const [id,state] of current){
    const old=previous.get(id);
    const firstSeen=old?.firstSeen??date;
    const firstPaid=old?.firstPaid??(state.abono?date:null);
    const firstSeenLeftCensored=old?.firstSeenLeftCensored??(previousDate===null);
    const paidLeftCensored=old?.paidLeftCensored??(state.abono&&(!old||!old.present));
    const updated={...state,firstSeen,firstPaid,firstSeenLeftCensored,paidLeftCensored,present:true};
    if(!old||!old.present||old.sig!==state.sig){
      emit({nv:id,source_date:date,previous_source_date:previousDate,coverage_gap:gap,
        source,event:!old?'FIRST_OBSERVED':!old.present?'REAPPEARED':'STATE_CHANGED',
        first_observed:firstSeen,first_observed_left_censored:firstSeenLeftCensored,
        first_abono_observed:firstPaid,abono_left_censored:paidLeftCensored,
        abono:state.abono,identity_conflict:state.identity_conflict,rows:state.rows});
    }
    next.set(id,updated);
  }
  for(const [id,old] of previous){
    if(current.has(id))continue;
    if(old.present)emit({nv:id,source_date:date,previous_source_date:previousDate,
      coverage_gap:gap,source,event:'NOT_OBSERVED',first_observed:old.firstSeen,
      first_abono_observed:old.firstPaid});
    // Keep first-observation history across absences. NOT_OBSERVED is not cancellation.
    next.set(id,{...old,present:false,rows:undefined});
  }
  return next;
}
function equivalentSnapshots(a,b){
  return a.unresolved===0 && b.unresolved===0 && a.notes.size===b.notes.size &&
    [...a.notes].every(([id,state])=>b.notes.get(id)?.sig===state.sig);
}
function selfTest(){
  assert.equal(sourceDate(PREFIX+'20260813.xlsx'),'2026-08-13');
  assert.equal(sourceDate(PREFIX+'2026_08_13.xlsx'),'2026-08-13');
  assert.equal(sourceDate(PREFIX+'2026_08_13_1.xlsx'),null);
  assert.equal(sourceDate(PREFIX+'20260230.xlsx'),null);
  const row=(id,receipt=null,amount=null)=>FIELDS.map(k=>({nota_de_venta:id,desc_mae_marca:'FOTON',numero_recibo:receipt,importe:amount})[k]??null);
  const a=normalizeSheet({columns:FIELDS,rows:[row('1'),row('1'),row('2','4','100')]});
  assert.equal(equivalentSnapshots(a,normalizeSheet({columns:FIELDS,rows:[row('2','4','100'),row('1')]})),true);
  assert.equal(equivalentSnapshots(a,normalizeSheet({columns:FIELDS,rows:[row('2','4','101'),row('1')]})),false);
  assert.equal(a.notes.size,2);assert.equal(a.duplicates,1);
  assert.equal(a.notes.get('1').abono,false);assert.equal(a.notes.get('2').abono,true);
  const events=[];let prev=observe(new Map(),a.notes,'2026-06-01',null,{},e=>events.push(e));
  const b=normalizeSheet({columns:FIELDS,rows:[row('1','9','500'),row('1','10','100')]});
  prev=observe(prev,b.notes,'2026-06-03','2026-06-01',{},e=>events.push(e));
  assert.equal(prev.get('1').firstPaid,'2026-06-03');
  assert.equal(prev.get('1').paidLeftCensored,false);
  assert.equal(events.at(-2).coverage_gap,true);
  assert.equal(events.at(-1).event,'NOT_OBSERVED');
  assert.equal(prev.get('2').firstPaid,'2026-06-01');
  assert.equal(prev.get('2').paidLeftCensored,true);
  prev=observe(prev,a.notes,'2026-06-04','2026-06-03',{},e=>events.push(e));
  assert.equal(events.at(-1).event,'REAPPEARED');
  assert.equal(prev.get('2').firstPaid,'2026-06-01');
  assert.equal(days('2024-02-28','2024-03-01').length,3);
  assert.throws(()=>days('2026-02-30','2026-03-01'));
  console.log('NV reconstruction self-test passed');
}
let stage='initialization',activeDate=null;
async function reconstruct(from,to,output){
  const expected=days(from,to);
  const { createContainer }=await import('../src/loaders/sales/source-io.js');
  const { parseSheet }=await import('../src/loaders/sales/xlsx.js');
  // Reuse the existing loader's secret-backed storage connection inside Azure.
  const container=createContainer();
  const candidates=new Map();
  stage='list_blobs';
  for await(const blob of container.listBlobsFlat({prefix:PREFIX})){
    const date=sourceDate(blob.name);
    if(!date||date<from||date>to)continue;
    if(!candidates.has(date))candidates.set(date,[]);
    candidates.get(date).push(blob.name);
  }
  if(!candidates.size)throw Error('No daily NV sources found in requested range');
  const missing=expected.filter(d=>!candidates.has(d));
  const stream=output?createWriteStream(output,{flags:'wx',mode:0o600}):null;
  let previous=new Map(),previousDate=null,events=0,rows=0,duplicates=0,unresolved=0,conflicts=0;
  try{
    for(const date of expected){
      const keys=candidates.get(date);if(!keys)continue;
      // Deterministic order; same-day aliases must represent the same normalized observations.
      activeDate=date;
      keys.sort();
      let key,p,buf,sheet;const aliases=[];
      for(const candidate of keys){
        stage='blob_properties';
        const blob=container.getBlobClient(candidate),props=await blob.getProperties();
        if(!props.etag||!props.contentLength)throw Error('Empty/unversioned NV source');
        stage='download_blob';
        const bytes=await blob.downloadToBuffer(undefined,undefined,{conditions:{ifMatch:props.etag}});
        stage='parse_nv_sheet';
        const parsed=normalizeSheet(parseSheet(bytes,'Hoja1'));
        aliases.push({key:candidate,etag:props.etag,sha256:createHash('sha256').update(bytes).digest('hex')});
        if(!sheet){key=candidate;p=props;buf=bytes;sheet=parsed;continue;}
        if(!equivalentSnapshots(sheet,parsed)){
          console.error(JSON.stringify({status:'CONFLICTING_DAILY_NV_SOURCES',source_date:date,keys}));
          throw Error('Conflicting same-day NV sources');
        }
      }
      rows+=sheet.included;duplicates+=sheet.duplicates;unresolved+=sheet.unresolved;
      conflicts += [...sheet.notes.values()].filter(s=>s.identity_conflict).length;
      const source={key,etag:p.etag,last_modified:p.lastModified?.toISOString(),size:p.contentLength,
        sha256:createHash('sha256').update(buf).digest('hex'),aliases};
      const pending=[];
      stage='observe_nv';
      previous=observe(previous,sheet.notes,date,previousDate,source,e=>{events++;if(stream)pending.push(e);});
      if(stream){
        if(!stream.write(JSON.stringify({event:'SOURCE_MANIFEST',source_date:date,source,rows:sheet.included,notes:sheet.notes.size})+'\n'))await once(stream,'drain');
        for(const e of pending)if(!stream.write(JSON.stringify(e)+'\n'))await once(stream,'drain');
      }
      previousDate=date;
    }
    if(stream){
      const completion={event:'RECONSTRUCTION_COMPLETE',format_version:1,from,to,
        source_days:candidates.size,source_files:[...candidates.values()].reduce((n,keys)=>n+keys.length,0),
        missing_source_days:missing,distinct_nv:previous.size,change_events:events,
        unresolved_nv_rows:unresolved,identity_conflict_observations:conflicts,
        temporal_semantics:'SOURCE_FILENAME_DATE_NOT_VERIFIED_AVAILABLE_AT'};
      stream.end(JSON.stringify(completion)+'\n');await finished(stream);
    }
    // Public Actions logs: coverage only; never output customer, NV, VIN or receipt data.
    console.log(JSON.stringify({status:'RECONSTRUCTED_RESEARCH_ONLY',from,to,expected_days:expected.length,
      source_files:[...candidates.values()].reduce((n,keys)=>n+keys.length,0),source_days:candidates.size,first_source:[...candidates.keys()].sort()[0],last_source:previousDate,
      missing_source_days:missing,parsed_rows:rows,distinct_nv:previous.size,change_events:events,
      exact_duplicate_rows:duplicates,unresolved_nv_rows:unresolved,identity_conflict_observations:conflicts,
      temporal_semantics:'SOURCE_FILENAME_DATE_NOT_VERIFIED_AVAILABLE_AT',persistent_output:Boolean(stream),
      certified:false},null,2));
  }catch(err){
    if(stream)stream.destroy();
    // Errors can include source cell values. Never print those in public Actions.
    throw err;
  }
}

// Store a versioned, compressed event history in two isolated tables. The manifest
// binds a full reconstruction to its input versions, range and quality counters.
// A repeat of the same reconstruction is a no-op; a different source version is
// preserved as a separate run. Never overwrite RAW or silently extend a prior run.
async function persistHistory(file){
  const connection=process.env.AZURE_DATABASE_URL;
  if(!connection||!new URL(connection).hostname.endsWith('.postgres.database.azure.com'))
    throw Error('Azure PostgreSQL connection required');
  const {getAzurePool,closeAzurePool}=await import('../lib/azure-postgres.js');
  let client;
  let runHash;
  try{
    // First pass: validate completeness and calculate a deterministic content hash.
    // Do not open a DB transaction while downloading or parsing source workbooks.
    const digest=createHash('sha256');
    let completion=null,manifestCount=0,eventCount=0,priorDate=null,source=null;
    const dates=new Set(),ids=new Set();
    for await(const line of createInterface({input:createReadStream(file),crlfDelay:Infinity})){
      const e=JSON.parse(line);
      if(completion)throw Error('Unexpected record after completion');
      digest.update(line+'\n');
      if(e.event==='RECONSTRUCTION_COMPLETE'){completion=e;continue;}
      if(e.event==='SOURCE_MANIFEST'){
        if(!iso(e.source_date)||(priorDate&&e.source_date<=priorDate)||!e.source?.sha256||!e.source?.etag)
          throw Error('Invalid manifest order or identity');
        priorDate=e.source_date;source=e.source;manifestCount++;dates.add(priorDate);continue;
      }
      if(!['FIRST_OBSERVED','REAPPEARED','STATE_CHANGED','NOT_OBSERVED'].includes(e.event)||
        e.source_date!==priorDate||e.source?.sha256!==source?.sha256||!e.nv)
        throw Error('Invalid NV event lineage');
      if(e.event!=='NOT_OBSERVED'&&(!Array.isArray(e.rows)||!e.rows.length))
        throw Error('Missing observed NV state');
      ids.add(e.nv);eventCount++;
    }
    if(!completion||completion.format_version!==1||manifestCount!==completion.source_days||
      eventCount!==completion.change_events||ids.size!==completion.distinct_nv||!manifestCount)
      throw Error('Incomplete reconstruction');
    const expected=days(completion.from,completion.to);
    const missing=expected.filter(d=>!dates.has(d));
    if(dates.size+missing.length!==expected.length||
      JSON.stringify(missing)!==JSON.stringify(completion.missing_source_days))
      throw Error('Coverage mismatch');
    runHash=digest.digest('hex');
    stage='postgres_transaction';
    client=await getAzurePool().connect();
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('cidef_nv_history_v01'))");
    await client.query("CREATE TABLE IF NOT EXISTS public.nv_history_runs_v01 (run_hash text PRIMARY KEY, source_from date NOT NULL, source_to date NOT NULL, manifest jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), CHECK(source_from<=source_to))");
    await client.query("CREATE TABLE IF NOT EXISTS public.nv_history_events_v01 (run_hash text NOT NULL REFERENCES public.nv_history_runs_v01(run_hash), source_date date NOT NULL, nv text NOT NULL, event text NOT NULL CHECK(event IN ('SOURCE_MANIFEST','FIRST_OBSERVED','REAPPEARED','STATE_CHANGED','NOT_OBSERVED')), payload jsonb NOT NULL, PRIMARY KEY(run_hash,source_date,nv), CHECK((event='SOURCE_MANIFEST')=(nv='')))");
    // Avoid granting public access to individual NV records.
    await client.query('REVOKE ALL ON public.nv_history_runs_v01, public.nv_history_events_v01 FROM PUBLIC');
    const inserted=await client.query('INSERT INTO public.nv_history_runs_v01(run_hash,source_from,source_to,manifest) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT DO NOTHING RETURNING run_hash',[runHash,completion.from,completion.to,JSON.stringify(completion)]);
    if(inserted.rowCount){
      let batch=[];
      async function flush(){
        if(!batch.length)return;
        await client.query("INSERT INTO public.nv_history_events_v01(run_hash,source_date,nv,event,payload) SELECT $1,x.source_date::date,x.nv,x.event,x.payload FROM jsonb_to_recordset($2::jsonb) AS x(source_date text,nv text,event text,payload jsonb)",[runHash,JSON.stringify(batch)]);
        batch=[];
      }
      for await(const line of createInterface({input:createReadStream(file),crlfDelay:Infinity})){
        const e=JSON.parse(line);
        if(e.event==='RECONSTRUCTION_COMPLETE')continue;
        batch.push({source_date:e.source_date,nv:e.nv??'',event:e.event,payload:e});
        if(batch.length>=250)await flush();
      }
      await flush();
    }
    const counts=await client.query("SELECT count(*) FILTER(WHERE event='SOURCE_MANIFEST')::int AS sources,count(*) FILTER(WHERE event<>'SOURCE_MANIFEST')::int AS events,count(DISTINCT nv) FILTER(WHERE nv<>'')::int AS notes FROM public.nv_history_events_v01 WHERE run_hash=$1",[runHash]);
    const observed=counts.rows[0];
    if(observed.sources!==manifestCount||observed.events!==eventCount||observed.notes!==ids.size)
      throw Error('Persisted count mismatch');
    await client.query('COMMIT');
    console.log(JSON.stringify({status:'NV_HISTORY_PERSISTED_RESEARCH_ONLY',run_hash:runHash,
      source_days:manifestCount,distinct_nv:ids.size,change_events:eventCount,
      inserted:Boolean(inserted.rowCount),certified:false}));
  }catch(err){
    if(client)await client.query('ROLLBACK').catch(()=>{});
    throw err;
  }finally{
    if(client)client.release();
    await closeAzurePool();
  }
}
async function main(){
  const [from,to,option,...rest]=process.argv.slice(2);
  if(rest.length)throw Error('Unexpected arguments');
  if(option!=='--persist'){
    if(option?.startsWith('--'))throw Error('Unknown option');
    return reconstruct(from,to,option);
  }
  const directory=await mkdtemp(join(tmpdir(),'nv-history-'));
  try{
    const file=join(directory,'history.ndjson');
    await reconstruct(from,to,file);
    stage='validate_reconstruction';
    activeDate=null;
    await persistHistory(file);
  }finally{
    await rm(directory,{recursive:true,force:true});
  }
}
if(process.argv[2]==='--self-test')selfTest();
else await main().catch(err=>{
  // Allow only safe machine codes, never arbitrary error messages, tokens or cell values.
  const rawCode=err?.code??err?.details?.errorCode;
  const code=typeof rawCode==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(rawCode)?rawCode:null;
  const status=Number.isInteger(err?.statusCode)?err.statusCode:null;
  console.error(JSON.stringify({status:'NV_RECONSTRUCTION_FAILED',stage,source_date:activeDate,http_status:status,error_code:code}));
  process.exitCode=1;
});
