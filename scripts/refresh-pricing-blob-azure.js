import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createContainer } from '../src/loaders/sales/source-io.js';
import { getAzurePool, closeAzurePool } from '../lib/azure-postgres.js';
import { parsePriceWorkbook } from './pricing/price-list.js';
import { parseVigencia } from './pricing/price-normalizer.js';

const pool = getAzurePool();
const lock = await pool.connect();
const dir = await mkdtemp(path.join(tmpdir(), 'pricing-'));
try {
  if (!(await lock.query("SELECT pg_try_advisory_lock(hashtext('pricing_blob_refresh')) AS ok")).rows[0].ok)
    throw new Error('Pricing refresh already running');
  const {rows} = await lock.query("SELECT MAX(vigencia_desde)::text AS cutoff FROM public.price_history");
  const cutoff = rows[0].cutoff;
  if (!cutoff) throw new Error('No existing pricing cutoff; initial historical import must be manual');
  console.log(JSON.stringify({stage:'PRICING_CUTOFF', cutoff}));
  const container = createContainer();
  const pending = [];
  for await (const blob of container.listBlobsFlat({prefix:'precios/'})) {
    if (!/^precios\/[^/]+\.xlsb$/i.test(blob.name)) continue;
    const filename = path.posix.basename(blob.name);
    const buffer = await container.getBlobClient(blob.name).downloadToBuffer();
    const {records} = parsePriceWorkbook(buffer, filename);
    const vigencia = records
      .filter(row => String(row.source_sheet ?? '').trim().toUpperCase() !== 'FOTON')
      .map(row => parseVigencia(row.vigencia)).filter(Boolean).sort().at(-1);
    if (!vigencia || vigencia <= cutoff) continue;
    const local = path.join(dir, filename);
    await writeFile(local, buffer);
    pending.push({filename, local, vigencia});
  }
  pending.sort((a,b) => a.vigencia.localeCompare(b.vigencia) || a.filename.localeCompare(b.filename));
  for (const file of pending) {
    console.log(JSON.stringify({stage:'PRICING_IMPORT',file:file.filename,vigencia:file.vigencia}));
    await new Promise((resolve,reject) => {
      const child = spawn(process.execPath, ['scripts/update-pricing-azure.js', file.local], {stdio:'inherit'});
      child.once('error', reject);
      child.once('exit', (code,signal) => code === 0 ? resolve() : reject(new Error('Pricing import failed: '+file.filename+' '+(signal || code))));
    });
  }
  console.log(JSON.stringify({stage:'PRICING_COMPLETE',files:pending.length,cutoff}));
} finally {
  await lock.query("SELECT pg_advisory_unlock(hashtext('pricing_blob_refresh'))").catch(()=>{});
  lock.release();
  await closeAzurePool();
  await rm(dir,{recursive:true,force:true});
}
