import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BlobServiceClient } from '@azure/storage-blob';

const HOST = '200.12.194.108';
const USER = 'usr_cidef';
const FILE = /^(Cotizacion|Curse|Precurse)_Cidef_(\d{8})\.csv$/;
const TYPES = ['Cotizacion', 'Curse', 'Precurse'];

function sftp(commands, password) {
  return new Promise((resolve, reject) => {
    const child = spawn('sshpass', ['-e', 'sftp', '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'BatchMode=no', '-o', 'ConnectTimeout=15', '-P', '22', '-b', '-', USER + '@' + HOST], {
      env: { ...process.env, SSHPASS: password }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', b => { stdout += b.toString(); });
    child.stderr.on('data', b => { stderr += b.toString(); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(stdout) :
      reject(new Error('SFTP failed (exit ' + code + '): ' +
        (stderr.includes('Permission denied') ? 'authentication denied' : 'connection or transfer error'))));
    child.stdin.end(commands.join('\n') + '\n');
  });
}

async function inStage(stage, operation) {
  try { return await operation(); }
  catch (error) { error.stage = stage; throw error; }
}

const day = name => name.match(FILE)?.[2]?.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
const validDate = date => /^\d{4}-\d{2}-\d{2}$/.test(date || '') &&
  Number(date.slice(0, 4)) > 0 && Number.isFinite(Date.parse(date + 'T00:00:00Z')) &&
  new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date;
function group(names) {
  const result = new Map();
  for (const name of names) {
    const date = day(name);
    if (!result.has(date)) result.set(date, new Set());
    result.get(date).add(name.match(FILE)[1]);
  }
  return result;
}
function preflightError(code, detail) {
  return Object.assign(new Error(code), { code, stage: 'preflight', detail });
}

// Type-first Blob keys allow three parallel server-side lower bounds (inclusive).
// SFTP exposes a flat directory; it must enumerate names, not download historical content.
export async function listScopedForumBlobs(container, fromDate) {
  assert.ok(validDate(fromDate), 'A valid YYYY-MM-DD Forum date is required');
  const parts = await Promise.all(TYPES.map(async type => {
    const prefix = 'Forum/' + type + '_Cidef_';
    const startFrom = prefix + fromDate.replaceAll('-', '') + '.csv';
    const names = [];
    for await (const blob of container.listBlobsFlat({ prefix, startFrom })) {
      const name = blob.name.slice('Forum/'.length);
      if (blob.name.startsWith(prefix) && FILE.test(name) && validDate(day(name)) && day(name) >= fromDate)
        names.push(blob.name);
    }
    return names;
  }));
  return parts.flat();
}


export async function scopedForumMirror(fromDate, { container, listRemote, transfer, emit = console.log }) {
  assert.ok(validDate(fromDate), 'A valid YYYY-MM-DD Forum date is required');
  const timings = {};
  async function timed(stage, action) {
    const start = performance.now();
    try { return await inStage(stage, action); }
    finally {
      timings[stage + '_ms'] = Math.round(performance.now() - start);
      emit(JSON.stringify({ status: 'FORUM_TIMING', stage, duration_ms: timings[stage + '_ms'] }));
    }
  }
  const eligible = name => FILE.test(name) && validDate(day(name)) && day(name) >= fromDate;
  const [listedRemote, listedBlobs] = await Promise.all([
    timed('sftp_list', listRemote),
    timed('blob_list', () => listScopedForumBlobs(container, fromDate)),
  ]);
  const remote = [...new Set(listedRemote.filter(eligible))].sort();
  const blobs = listedBlobs.map(name => name.slice('Forum/'.length));
  const remoteDates = group(remote), blobDates = group(blobs);
  const dates = [...new Set([...remoteDates.keys(), ...blobDates.keys()])].sort();
  if (!dates.length) throw preflightError('NO_FORUM_FILES', { from_date: fromDate });
  const incomplete = [];
  for (const date of dates) {
    const r = remoteDates.get(date), b = blobDates.get(date);
    // A partial remote correction cannot replace part of a previously validated trio.
    const types = r || b;
    const missing = TYPES.filter(type => !types.has(type));
    if (missing.length) incomplete.push({ date, source: r ? 'SFTP' : 'Blob', missing });
  }
  if (incomplete.length) throw preflightError('INCOMPLETE_FORUM_TRIO', { incomplete });
  const downloaded = [], updated = [];
  emit(JSON.stringify({ status: 'FORUM_PREFLIGHT_READY', from_date: fromDate,
    eligible_dates: dates, remote_files: remote.length, blob_files: blobs.length }));
  // Batch all scoped SFTP gets into one session; compare bytes to detect same-size corrections.
  if (remote.length) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'forum-sftp-'));
    try {
      await timed('sftp_download', () => transfer(remote, dir));
      await timed('blob_compare_upload', async () => {
        for (const name of remote) {
          const bytes = await readFile(path.join(dir, name));
          const blob = container.getBlockBlobClient('Forum/' + name);
          let properties;
          try { properties = await blob.getProperties(); }
          catch (error) { if (error.statusCode !== 404) throw error; }
          if (properties) {
            const existing = await blob.downloadToBuffer(undefined, undefined, { conditions: { ifMatch: properties.etag } });
            if (bytes.equals(existing)) continue;
          }
          await blob.uploadData(bytes, { conditions: properties ? { ifMatch: properties.etag } : { ifNoneMatch: '*' },
            blobHTTPHeaders: { blobContentType: 'text/csv' } });
          (properties ? updated : downloaded).push(name);
        }
      });
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  return { status: 'SFTP_MIRRORED', from_date: fromDate, available: remote.length,
    pending: downloaded.length, downloaded, updated, incomplete_dates: [], eligible_dates: dates, timings };
}

export async function downloadForumSftp(fromDate) {
  const password = process.env.FORUM_SFTP_PASSWORD;
  const connection = process.env.AZURE_STORAGE_CONNECTION_STRING;
  assert.ok(password && connection, 'FORUM_SFTP_PASSWORD and AZURE_STORAGE_CONNECTION_STRING required');
  const container = BlobServiceClient.fromConnectionString(connection)
    .getContainerClient(process.env.AZURE_CONTAINER || 'cidef');
  if (fromDate !== undefined) return scopedForumMirror(fromDate, {
    container,
    listRemote: async () => (await sftp(['cd cidef', 'ls -1'], password)).split(/\r?\n/).map(s => s.trim()),
    transfer: (names, dir) => sftp(['cd cidef', ...names.map(name => 'get ' + name + ' ' + path.join(dir, name))], password),
  });
  const listing = await inStage('sftp_list', () => sftp(['cd cidef', 'ls -1'], password));
  const remote = [...new Set(listing.split(/\r?\n/).map(s => s.trim())
    .filter(name => FILE.test(name)))].sort();
  const byDate = new Map();
  for (const name of remote) {
    const [, type, date] = name.match(FILE);
    if (!byDate.has(date)) byDate.set(date, new Set());
    byDate.get(date).add(type);
  }
  const ready = remote.filter(name => TYPES.every(type => byDate.get(name.match(FILE)[2]).has(type)));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'forum-sftp-'));
  const downloaded = [], updated = [];
  let pending = 0;
  try {
    for (const name of ready) {
      const destination = path.join(dir, name);
      await inStage('sftp_download', () => sftp(['cd cidef', 'get ' + name + ' ' + destination], password));
      const bytes = await readFile(destination);
      const blob = container.getBlockBlobClient('Forum/' + name);
      let properties;
      try { properties = await inStage('blob_check', () => blob.getProperties()); }
      catch (error) { if (error.statusCode !== 404) throw error; }
      if (!properties) {
        pending++;
        await inStage('blob_upload', () => blob.uploadData(bytes, { conditions: { ifNoneMatch: '*' },
          blobHTTPHeaders: { blobContentType: 'text/csv' } }));
        downloaded.push(name);
        continue;
      }
      const existing = await inStage('blob_check', () =>
        blob.downloadToBuffer(undefined, undefined, { conditions: { ifMatch: properties.etag } }));
      if (bytes.equals(existing)) continue;
      await inStage('blob_upload', () => blob.uploadData(bytes, { conditions: { ifMatch: properties.etag },
        blobHTTPHeaders: { blobContentType: 'text/csv' } }));
      updated.push(name);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
  return { status: 'SFTP_MIRRORED', available: remote.length, pending, downloaded, updated,
    incomplete_dates: [...byDate].filter(([, types]) => types.size !== 3).map(([date]) => date) };
}

if (process.argv[1]?.endsWith('/download-forum-sftp-azure.js')) {
  const args = process.argv.slice(2);
  // No arguments remains the explicit historical mirror contract.
  const run = async () => {
    if (args.length && !(args.length === 2 && args[0] === '--from-date' && validDate(args[1]))) {
      throw preflightError('INVALID_FORUM_DATE', {});
    }
    if (args.length) console.log(JSON.stringify({ status: 'FORUM_JOB_STARTED', at: new Date().toISOString() }));
    return downloadForumSftp(args[1]);
  };
  run().then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(JSON.stringify({
      status: 'FAILED', stage: error.stage || 'configuration',
      code: error.code || error.name,
      ...(error.stage === 'preflight' ? { detail: error.detail } : {}),
      ...(error.statusCode ? { http_status: error.statusCode } : {}),
      ...(error.message?.startsWith('SFTP failed') ? { detail: error.message } : {}),
      ...(error.code === 'ERR_ASSERTION' && error.message === 'FORUM_SFTP_PASSWORD and AZURE_STORAGE_CONNECTION_STRING required'
        ? { missing_env: ['FORUM_SFTP_PASSWORD', 'AZURE_STORAGE_CONNECTION_STRING'].filter(name => !process.env[name]) } : {}),
      ...(error.code === 'ERR_ASSERTION' && /^Empty Forum CSV: (Cotizacion|Curse|Precurse)_Cidef_\d{8}\.csv$/.test(error.message)
        ? { detail: error.message } : {}),
    }));
    process.exitCode = 1;
  });
}

