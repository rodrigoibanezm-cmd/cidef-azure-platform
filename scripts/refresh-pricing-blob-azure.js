import {createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createContainer} from '../src/loaders/sales/source-io.js';
import {getAzurePool,closeAzurePool} from '../lib/azure-postgres.js';
import {parsePriceWorkbook} from './pricing/price-list.js';
import {normalizePriceRecord} from './pricing/price-normalizer.js';
import {auditNormalizedRecords} from './pricing/import-lista-precios-azure.js';

const fields=['precio_neto','precio_lista','precio_con_iva','bono_cidef','bono_forum','bono_mes',
'precio_efectivo_pre_mes_sin_iva','precio_efectivo_pre_mes_con_iva',
'precio_efectivo_final_sin_iva','precio_efectivo_final_con_iva'];
const pool=getAzurePool(), lock=await pool.connect();
const dir=await mkdtemp(path.join(tmpdir(),'pricing-'));
const key=r=>[r.marca,r.modelo,r.version,r.vigencia_desde,r.source_sheet,Number(r.source_row)].join('|');
const value=v=>v==null?null:String(v);
async function sourceHistory(filename) {
 const sql='SELECT h.price_history_id,p.marca,p.modelo,p.version,h.vigencia_desde,h.source_sheet,h.source_row,'+
 fields.map(f=>'h.'+f).join(',')+
 ' FROM public.price_history h JOIN public.price_versions p USING(price_version_id) WHERE h.source_file=$1';
 const {rows}=await pool.query(sql,[filename]);
 return rows.map(r=>({...r,vigencia_desde:r.vigencia_desde instanceof Date?
   r.vigencia_desde.toISOString().slice(0,10):String(r.vigencia_desde).slice(0,10)}));
}
function compare(expected,actual,{strict=true}={}) {
 const wanted=new Map();
 for(const row of expected) {
   if(wanted.has(key(row)))throw Error('Duplicate source price row: '+key(row));
   wanted.set(key(row),row);
 }
 const seen=new Set(), obsolete=[];
 let changed=0;
 for(const row of actual) {
   const id=key(row), want=wanted.get(id);
   if(!want){obsolete.push(row.price_history_id);continue;}
   if(seen.has(id))throw Error('Duplicate saved price row: '+id);
   seen.add(id);
   for(const f of fields)if(value(row[f])!==value(want[f])) {
     if(strict)throw Error('Source pricing mismatch '+f+' '+id);
     changed++;
   }
 }
 return {matched:seen.size,expected:wanted.size,obsolete,changed};
}
async function execute(script,args=[]) {
 await new Promise((resolve,reject)=>{
   const child=spawn(process.execPath,[script,...args],{stdio:'inherit'});
   child.once('error',reject);
   child.once('exit',(code,signal)=>code===0?resolve():reject(
     Error('Pricing script failed: '+script+' '+(signal||code))));
 });
}
try {
 if(!(await lock.query("SELECT pg_try_advisory_lock(hashtext('pricing_blob_refresh')) AS ok")).rows[0].ok)
   throw Error('Pricing refresh already running');
 await lock.query('CREATE TABLE IF NOT EXISTS pricing_blob_import_v01 ('+
   'blob_name text PRIMARY KEY,sha256 text NOT NULL,etag text NOT NULL,'+
   'imported_at timestamptz NOT NULL DEFAULT now())');
 const known=new Map((await lock.query('SELECT * FROM pricing_blob_import_v01')).rows.map(r=>[r.blob_name,r]));
 const container=createContainer(),pending=[],unchanged=[];
 let canonicalizationRequired=false;
 for await(const blob of container.listBlobsFlat({prefix:'precios/'})) {
   if(!/^precios\/[^/]+\.xlsb$/i.test(blob.name))continue;
   const etag=blob.properties.etag;
   if(!etag || !blob.properties.contentLength)throw Error('Invalid pricing source: '+blob.name);
   if(known.get(blob.name)?.etag===etag)continue;
   const filename=path.posix.basename(blob.name);
   const buffer=await container.getBlobClient(blob.name).downloadToBuffer(undefined,undefined,{conditions:{ifMatch:etag}});
   const sha256=createHash('sha256').update(buffer).digest('hex');
   const file={blobName:blob.name,filename,etag,sha256};
   if(known.get(blob.name)?.sha256===sha256){unchanged.push(file);continue;}
   const records=parsePriceWorkbook(buffer,filename).records
     .filter(r=>String(r.source_sheet||'').trim().toUpperCase()!=='FOTON');
   const normalized=records.map(normalizePriceRecord).filter(Boolean);
   const audit=auditNormalizedRecords(records,normalized);
   if(!normalized.length || audit.blockingRejectedRows)
     throw Error('PRICING_SOURCE_VALIDATION_FAILED '+filename+' rejected='+audit.blockingRejectedRows);
   const dates=[...new Set(normalized.map(r=>r.vigencia_desde))].sort();
   if(!dates.length || dates.some(d=>!/^\d{4}-\d{2}-\d{2}$/.test(d)))
     throw Error('Undeclared pricing vigencia: '+filename);
   const previous=await sourceHistory(filename), comparison=compare(normalized,previous,{strict:false});
   if(comparison.matched===comparison.expected && !comparison.obsolete.length && !comparison.changed) {
     unchanged.push(file);
     canonicalizationRequired=true;
     console.log(JSON.stringify({stage:'PRICING_ALREADY_IMPORTED',file:filename,rows:comparison.matched}));
     continue;
   }
   const local=path.join(dir,filename);
   await writeFile(local,buffer);
   pending.push({...file,local,normalized,firstDate:dates[0],lastDate:dates.at(-1)});
 }
 pending.sort((a,b)=>a.firstDate.localeCompare(b.firstDate)||
   a.lastDate.localeCompare(b.lastDate)||a.filename.localeCompare(b.filename));
 for(const file of pending) {
   await execute('scripts/update-pricing-azure.js',[file.local,'--defer-canonicalization']);
   const diff=compare(file.normalized,await sourceHistory(file.filename));
   if(diff.matched!==diff.expected)
     throw Error('PRICING_SOURCE_INCOMPLETE '+file.filename+' '+diff.matched+'/'+diff.expected);
   if(diff.obsolete.length)await pool.query(
     'DELETE FROM public.price_history WHERE source_file=$1 AND price_history_id=ANY($2::bigint[])',
     [file.filename,diff.obsolete]);
   console.log(JSON.stringify({stage:'PRICING_IMPORTED',file:file.filename,
     vigencia_desde:file.firstDate,vigencia_hasta:file.lastDate,rows:diff.expected,retired:diff.obsolete.length}));
 }
 if(pending.length || canonicalizationRequired)
   await execute('scripts/canonicalize-pricing-azure.js');
 for(const file of [...unchanged,...pending]){
   const properties=await container.getBlobClient(file.blobName).getProperties();
   if(properties.etag!==file.etag)throw Error('PRICING_SOURCE_CHANGED_DURING_RUN '+file.filename);
 }
 for(const file of [...unchanged,...pending])await pool.query(
  'INSERT INTO pricing_blob_import_v01(blob_name,sha256,etag) VALUES($1,$2,$3) '+
  'ON CONFLICT(blob_name) DO UPDATE SET sha256=EXCLUDED.sha256,etag=EXCLUDED.etag,imported_at=now()',
  [file.blobName,file.sha256,file.etag]);
 console.log(JSON.stringify({stage:'PRICING_COMPLETE',files:pending.length,recognized:unchanged.length,
   canonicalized:pending.length>0 || canonicalizationRequired}));
} finally {
 await lock.query("SELECT pg_advisory_unlock(hashtext('pricing_blob_refresh'))").catch(()=>{});
 lock.release();
 await closeAzurePool();
 await rm(dir,{recursive:true,force:true});
}
