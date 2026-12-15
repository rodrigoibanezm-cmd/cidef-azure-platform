import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createContainer } from '../src/loaders/sales/source-io.js';
import { getAzurePool, closeAzurePool } from '../lib/azure-postgres.js';
import { parsePriceWorkbook } from './pricing/price-list.js';
import { normalizePriceRecord } from './pricing/price-normalizer.js';

const pool = getAzurePool();
const lock = await pool.connect();
const dir = await mkdtemp(path.join(tmpdir(), 'pricing-'));
try {
  if (!(await lock.query("SELECT pg_try_advisory_lock(hashtext('pricing_blob_refresh')) AS acquired")).rows[0].acquired) throw Error('Pricing refresh already running');
  await lock.query(`CREATE TABLE IF NOT EXISTS pricing_blob_import_v01 (
    blob_name text PRIMARY KEY, sha256 text NOT NULL, etag text NOT NULL,
    imported_at timestamptz NOT NULL DEFAULT now()
  )`);
  const known = new Map((await lock.query('SELECT * FROM pricing_blob_import_v01')).rows.map(r => [r.blob_name,r]));
  const container = createContainer();
  const candidates = [];
  for await (const blob of container.listBlobsFlat({prefix:'precios/'})) {
    if (!/\.xlsb$/i.test(blob.name) || blob.name.slice('precios/'.length).includes('/')) continue;
    const etag = blob.properties.etag;
    if (!etag) throw Error('Missing ETag: '+blob.name);
    if (known.get(blob.name)?.etag === etag) continue;
    const name = path.basename(blob.name);
    const buffer = await container.getBlobClient(blob.name).downloadToBuffer(undefined,undefined,{conditions:{ifMatch:etag}});
    const sha = createHash('sha256').update(buffer).digest('hex');
    if (known.get(blob.name)?.sha256 === sha) {
      await lock.query('UPDATE pricing_blob_import_v01 SET etag=$2 WHERE blob_name=$1',[blob.name,etag]);
      continue;
    }
    const dates = parsePriceWorkbook(buffer,name).records.map(normalizePriceRecord).filter(Boolean).map(r=>r.vigencia_desde).filter(Boolean).sort();
    if (!dates.length) throw Error('No declared pricing validity: '+name);
    const local = path.join(dir,name);
    await writeFile(local,buffer);
    candidates.push({name:blob.name,etag,sha,local,date:dates.at(-1)});
  }
  candidates.sort((a,b)=>a.date.localeCompare(b.date)||a.name.localeCompare(b.name));
  for (const file of candidates) {
    // A previously imported filename with changed bytes cannot be safely handled
    // by the append-only importer; fail closed instead of silently ignoring edits.
    if (known.has(file.name)) throw Error('Changed previously imported file; publish a new dated filename: '+file.name);
    await new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,['scripts/update-pricing-azure.js',file.local],{stdio:'inherit'});
      child.once('error',reject);
      child.once('exit',(code,signal)=>code===0?resolve():reject(Error('Pricing import failed: '+file.name+' '+(signal||code))));
    });
    await lock.query(`INSERT INTO pricing_blob_import_v01(blob_name,sha256,etag) VALUES($1,$2,$3)
      ON CONFLICT(blob_name) DO UPDATE SET sha256=EXCLUDED.sha256,etag=EXCLUDED.etag,imported_at=now()`,[file.name,file.sha,file.etag]);
    console.log(JSON.stringify({stage:'PRICING_IMPORTED',file:file.name,vigencia:file.date}));
  }
  console.log(JSON.stringify({stage:'PRICING_COMPLETE',files:candidates.length}));
} finally {
  await lock.query("SELECT pg_advisory_unlock(hashtext('pricing_blob_refresh'))").catch(()=>{});
  lock.release();
  await closeAzurePool();
  await rm(dir,{recursive:true,force:true});
}
