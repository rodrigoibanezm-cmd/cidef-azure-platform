import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { scopedForumMirror } from '../scripts/download-forum-sftp-azure.js';
import { loadForumBacklog, loadForumDay, SOURCE_COLUMNS } from '../scripts/recover-forum-snapshots-azure.js';

const all = ['Cotizacion','Precurse','Curse'];
const names = (date, types = all) => types.map(type => type + '_Cidef_' + date.replaceAll('-', '') + '.csv');
const date = '2026-12-24';
const old = '2026-12-23';
function fixture(remote = [], initial = {}, overrides = {}) {
  const files = new Map(Object.entries(initial).map(([name, value]) => [name, Buffer.from(value)]));
  const downloads = [], uploads = [], queries = [], events = [], listings = [];
  const properties = name => {
    if (!files.has(name)) throw Object.assign(new Error('missing'), {statusCode: 404});
    return {etag: 'etag-' + files.get(name).toString('hex')};
  };
  const blob = key => {
    const name = key.slice('Forum/'.length);
    return {
      async getProperties() { return properties(name); },
      async downloadToBuffer() { downloads.push(name); return files.get(name); },
      async uploadData(bytes) { uploads.push(name); files.set(name, bytes); },
    };
  };
  const container = {
    async *listBlobsFlat({prefix,startFrom}) {
      listings.push({prefix,startFrom});
      for (const name of files.keys()) {
        const key='Forum/'+name;
        if (key.startsWith(prefix) && (!startFrom || key>=startFrom)) yield {name:key};
      }
    },
    getBlockBlobClient: blob, getBlobClient: blob,
    ...overrides,
  };
  const transfer = async (selected, dir) => {
    for (const name of selected) {
      queries.push(name);
      await writeFile(path.join(dir, name), remote.find(item => item[0] === name)[1]);
    }
  };
  const options = { container, listRemote: async () => remote.map(item => item[0]), transfer,
    emit: event => events.push(JSON.parse(event)) };
  return { files, downloads, uploads, queries, events, listings, container, options };
}
function initial(date, types = all) { return Object.fromEntries(names(date,types).map(name => [name,'original'])); }
function remote(date, types = all, value = 'original') { return names(date,types).map(name => [name,value]); }
const certification = all.map(source_type => ({ source_type }));
function dayLoader(calls, changes = 0) { return async ({ date, objects }) => {
  calls.push(date);
  assert.deepEqual(objects.sort(), names(date).map(name => 'Forum/' + name).sort());
  return { status:'COMPLETE', snapshot_date:date, inserted_rows:changes, updated_rows:0, certification };
}; }

test('165 historical files: no eligible date, no transfers or uploads', async () => {
  const historical = [];
  for (let n=0;n<55;n++) {
    const day = new Date(Date.UTC(2026,9,1+n)).toISOString().slice(0,10);
    historical.push(...remote(day));
  }
  const f = fixture(historical, Object.fromEntries(historical));
  const start=performance.now();
  await assert.rejects(scopedForumMirror(date,f.options), {code:'NO_FORUM_FILES'});
  console.log('FIXTURE_NO_FILES_MS', Math.round(performance.now()-start));
  assert.equal(f.queries.length+f.downloads.length+f.uploads.length,0);
  assert.equal(f.listings.length,3);
  assert.ok(f.listings.every(l=>l.startFrom.endsWith('20261224.csv')));
});
test('partial trio fails before any transfer, details show missing types', async () => {
  const f=fixture(remote(date,['Curse']), initial(old));
  await assert.rejects(scopedForumMirror(date,f.options), e => e.code==='INCOMPLETE_FORUM_TRIO' &&
    e.detail.incomplete[0].missing.includes('Cotizacion'));
  assert.deepEqual(f.queries,[]);
});
test('Blob-only complete trio is eligible, no SFTP transfers', async () => {
  const f=fixture([],initial(date));
  const r=await scopedForumMirror(date,f.options);
  assert.deepEqual(r.eligible_dates,[date]);
  assert.deepEqual(f.queries,[]);
});
test('merge new eligible trio and detect same-length corrections, preserve history; repeat is idempotent', async () => {
  const f=fixture([...remote(old),...remote(date,all,'modified')], {...initial(old),...initial(date,['Curse'])});
  const r=await scopedForumMirror(date,f.options);
  assert.equal(r.downloaded.length,2); assert.equal(r.updated.length,1);
  assert.deepEqual(f.queries.sort(),names(date).sort());
  assert.deepEqual(f.downloads,names(date,['Curse']));
  assert.equal(f.files.get(names(old)[0]).toString(),'original');
  const again=await scopedForumMirror(date,f.options);
  assert.deepEqual(again.downloaded,[]); assert.deepEqual(again.updated,[]);
});
test('SFTP or Blob list failures are not interpreted as absence', async () => {
  const f=fixture();
  await assert.rejects(scopedForumMirror(date,{...f.options,listRemote:async()=>{throw Error('SFTP down');}}),{stage:'sftp_list'});
  const b=fixture([],{}, {async *listBlobsFlat(){throw Error('Blob down');}});
  await assert.rejects(scopedForumMirror(date,b.options),{stage:'blob_list'});
});
test('historical recovery skips calendar gaps, validates all dates once', async () => {
  const f=fixture([], {...initial('2026-12-08'),...initial('2026-12-10')});
  const calls=[];
  const result=await loadForumBacklog('2026-12-07',{container:f.container,loadDay:dayLoader(calls,1)});
  assert.equal(result.status,'FORUM_BACKLOG_COMPLETE');
  assert.deepEqual(calls,['2026-12-08','2026-12-10']);
});
test('partial Blob date blocks all loads; absence fails; validated unchanged explicit', async () => {
  const calls=[];
  const f=fixture([], {...initial(old),...initial(date,['Curse'])});
  await assert.rejects(loadForumBacklog(old,{container:f.container,loadDay:dayLoader(calls)}),{code:'INCOMPLETE_FORUM_TRIO'});
  assert.deepEqual(calls,[]);
  await assert.rejects(loadForumBacklog('2026-12-25',{container:f.container,loadDay:dayLoader(calls)}),{code:'NO_FORUM_FILES'});
  const ok=fixture([],initial(date));
  const r=await loadForumBacklog(date,{container:ok.container,loadDay:dayLoader(calls)});
  assert.equal(r.status,'FORUM_NO_CHANGES');
  assert.deepEqual(r.completed_dates,[date]);
});
test('load errors, missing certification and wrong date fail closed', async () => {
  const f=fixture([],initial(date));
  for (const loadDay of [async()=>{throw Error('DB down');}, async()=>({status:'COMPLETE', snapshot_date:date}),
    async()=>({status:'COMPLETE',snapshot_date:old,certification,inserted_rows:0,updated_rows:0})]) {
    await assert.rejects(loadForumBacklog(date,{container:f.container,loadDay}),{code:'FORUM_LOAD_FAILED'});
  }
});
test('daily loader validates even empty CSVs and rolls back on mismatch', async () => {
  const files=Object.fromEntries(names(date).map(n=>[n,'']));
  const f=fixture([],files);
  const sql=[];
  let extra=false;
  const pool={async connect(){return {async query(q){
    sql.push(q);
    assert.ok(!/SALES|RVM|vehiculo_canonico|forum_ventas_snapshot/i.test(q));
    return { rows: q.startsWith('SELECT') && extra ? [{id:'1'}] : [] };
  }, release(){}};}};
  const args={date,container:f.container,pool,objects:names(date).map(n=>'Forum/'+n)};
  const success=await loadForumDay(args);
  assert.equal(success.certification.length,3);
  assert.equal(success.inserted_rows+success.updated_rows,0);
  assert.ok(sql.includes('COMMIT'));
  extra=true;
  await assert.rejects(loadForumDay(args),/row count differs/);
  assert.equal(sql.at(-1),'ROLLBACK');
});
test('isolated PostgreSQL: real inserts, repeat, correction and rollback; unrelated tables unchanged', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE forum_funnel_raw (
      snapshot_date date, source_type text, numero_operacion bigint, tipo_proceso text,
      fecha_cotizacion timestamp, distribuidor text, sucursal text, vendedor text, ejecutivo text,
      modelo_vehiculo text, version_vehiculo text, valor_vehiculo bigint, promocion text, plazo_credito int,
      numero_contrato text, monto_financiado bigint, fecha_pagare timestamp, fecha_primera_cuota text,
      ultimo_vencimiento_no_pagado text, forma_pago text, rut text, nombre_completo text, comuna text,
      ciudad text, region text, fecha_cancelacion timestamp, motivo_cancelacion text, cantidad_vehiculo int,
      fecha_precurse timestamp, fecha_curse timestamp, source_file text, load_kind text,
      PRIMARY KEY(snapshot_date,source_type,numero_operacion));
      CREATE TABLE ventas_raw (sentinel int); INSERT INTO ventas_raw VALUES (41);
      CREATE TABLE rvm_raw (sentinel int); INSERT INTO rvm_raw VALUES (42);
      CREATE TABLE vehiculo_canonico (sentinel int); INSERT INTO vehiculo_canonico VALUES (43);
      CREATE TABLE forum_ventas_snapshot_v01 (sentinel int); INSERT INTO forum_ventas_snapshot_v01 VALUES (44);`);
    const csv=(type,model,id='1')=> {
      const h=SOURCE_COLUMNS[type]; return h.join(';')+'\n'+h.map(k=>k==='NumOperacion'?id:k==='ModeloVehiculo'?model:'').join(';')+'\n';
    };
    const source=Object.fromEntries(names(date).map((n,i)=>[n,csv(all[i].toUpperCase(),'ORIGINAL')]));
    const f=fixture([],source);
    const pool={async connect(){return {query:(q,params)=>db.query(q,params),release(){}};}};
    const args={date,container:f.container,pool,objects:names(date).map(n=>'Forum/'+n)};
    const first=await loadForumDay(args);
    assert.equal(first.inserted_rows,3);
    const repeat=await loadForumDay(args);
    assert.equal(repeat.inserted_rows+repeat.updated_rows,0);
    f.files.set(names(date,['Curse'])[0],Buffer.from(csv('CURSE','CORRECTED')));
    assert.equal((await loadForumDay(args)).updated_rows,1);
    // Corrections that remove previously stored operation IDs fail safely; no destructive deletions.
    f.files.set(names(date,['Curse'])[0],Buffer.from(csv('CURSE','INVALID','2')));
    await assert.rejects(loadForumDay(args),/row count differs/);
    assert.equal((await db.query("SELECT modelo_vehiculo FROM forum_funnel_raw WHERE source_type='CURSE'")).rows[0].modelo_vehiculo,'CORRECTED');
    for (const [table,sentinel] of [['ventas_raw',41],['rvm_raw',42],['vehiculo_canonico',43],['forum_ventas_snapshot_v01',44]]) {
      assert.deepEqual((await db.query('SELECT * FROM '+table)).rows,[{sentinel}]);
    }
  } finally { await db.close(); }
});
