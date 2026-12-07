// Read-only NV history reconstruction. No database writes, no customer data in logs.
// Run with Azure CLI authenticated for Blob read: node scripts/reconstruct-nv-history.js FROM TO
// Dates refer to the source filename, NOT the historical ingestion time.
// Each source is a full snapshot; absence is not a cancellation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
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
async function main(){
  const [from,to,output]=process.argv.slice(2);
  const expected=days(from,to);
  const { BlobServiceClient }=await import('@azure/storage-blob');
  const { parseSheet }=await import('../src/loaders/sales/xlsx.js');
  // Azure CLI OIDC session; token never printed or stored in an artifact.
  const credential={async getToken(){
    const value=JSON.parse(execFileSync('az',['account','get-access-token','--resource','https://storage.azure.com/','-o','json'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}));
    const expires=Number(value.expires_on)*1000||Date.parse(value.expiresOn);
    if(!value.accessToken||!Number.isFinite(expires))throw Error('Azure storage token unavailable');
    return {token:value.accessToken,expiresOnTimestamp:expires};
  }};
  const container=new BlobServiceClient('https://cidefprodstorage.blob.core.windows.net',credential).getContainerClient('cidef');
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
if(process.argv[2]==='--self-test')selfTest();
else await main().catch(err=>{
  // Allow only safe machine codes, never arbitrary error messages, tokens or cell values.
  const rawCode=err?.code??err?.details?.errorCode;
  const code=typeof rawCode==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(rawCode)?rawCode:null;
  const status=Number.isInteger(err?.statusCode)?err.statusCode:null;
  console.error(JSON.stringify({status:'NV_RECONSTRUCTION_FAILED',stage,source_date:activeDate,http_status:status,error_code:code}));
  process.exitCode=1;
});
