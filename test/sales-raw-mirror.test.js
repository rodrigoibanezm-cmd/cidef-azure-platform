import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import pg from 'pg';
import { SOURCE_PREFIXES } from '../src/loaders/sales/source-io.js';
import { identifyMirrorSource, mirrorManifest, parseMirrorWorkbook, initializeMirror, mirrorFile, runSalesRawMirror, refreshIncrementalSalesRawMirror } from '../src/loaders/sales/raw-mirror.js';

const schema = 'sales_raw_mirror_v01';
const date = '2026-12-10';
const key = (prefix, day = date) => prefix + day.replaceAll('-', '_') + '.xlsx';
const sheets = ['Inventario Vehiculos Global', 'Ventas', 'Hoja1', 'NC'];
function workbook(index, newer = false) {
  const book = XLSX.utils.book_new();
  const data = [
    ['Nota de Venta', 'Teléfono', 'Teléfono', null, 'Marca', 'Importe'],
    ['NV-OLD', '00012345', 12345, null, 'OTRA MARCA', 0],
    ['NV-OLD', '00012345', 12345, null, 'OTRA MARCA', 0],
    [],
    [null, '', null, '  spaces  ', null, false],
    ['NV-OTHER', null, null, null, 'FOTON', 25.5],
  ];
  if (newer) {
    data[0].push('Nueva columna');
    data[5].push('not in the original schema');
    data[3] = ['NV-NEW', '99999999'];
  }
  const sheet = XLSX.utils.aoa_to_sheet(data, { sheetStubs: true });
  sheet.C2.z = '00000000';
  sheet.C3.z = '00000000';
  sheet.F6.f = '25+0.5';
  XLSX.utils.book_append_sheet(book, sheet, sheets[index]);
  const hidden = XLSX.utils.aoa_to_sheet([]);
  XLSX.utils.sheet_add_aoa(hidden, [['aux'], ['hidden value']], { origin: 'C3' });
  hidden['!ref'] = 'C3:C4';
  XLSX.utils.book_append_sheet(book, hidden, 'Auxiliar');
  XLSX.utils.book_set_sheet_visibility(book, 'Auxiliar', 1);
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
}

function fakeBlob() {
  const blobs = new Map(), downloads = [], heads = [];
  const add = (name, buffer, etag='v1') => blobs.set(name, { buffer, etag, lastModified: new Date('2026-12-10T12:00:00Z') });
  const container = {
    containerName: 'fixture',
    url: 'https://fixture.blob.core.windows.net/fixture',
    async *listBlobsFlat({prefix}) {
      for (const [name,x] of blobs) if (name.startsWith(prefix)) yield {name, properties:{etag:x.etag.replaceAll('"',''),contentLength:x.buffer.length,lastModified:x.lastModified}};
    },
    getBlobClient(name) {
      return {
        getProperties: async () => {
          heads.push(name);
          const x = blobs.get(name);
          if (!x) throw Error('NOT_FOUND');
          return { etag: x.etag, contentLength: x.buffer.length, lastModified: x.lastModified };
        },
        downloadToBuffer: async (a,b,opts) => {
          const x = blobs.get(name);
          downloads.push(name);
          assert.equal(opts.conditions.ifMatch,x.etag, 'ETag must match the preflight');
          return x.buffer;
        },
      };
    },
  };
  return { container, add, downloads, heads };
}

test('manifest exact daily, historical variants and exclusions', async () => {
  const {container,add} = fakeBlob();
  for (const [i,p] of SOURCE_PREFIXES.entries()) add(key(p), workbook(i));
  add(SOURCE_PREFIXES[2]+'20261209.xlsx',workbook(2));
  add(SOURCE_PREFIXES[2]+'2026_12_10_2.xlsx',workbook(2));
  add(SOURCE_PREFIXES[2]+'2026_12_10_Sin_Dealers.xlsx',workbook(2));
  assert.equal((await mirrorManifest(container,{dates:[date]})).length,4);
  assert.equal((await mirrorManifest(container,{from:'2026-12-09',to:date})).length,6);
  assert.equal(identifyMirrorSource(SOURCE_PREFIXES[2]+'20260230.xlsx'),null);
  await assert.rejects(mirrorManifest(container,{dates:['2026-12-09']}),/NOT_FOUND/);
  await assert.rejects(mirrorManifest(container,{from:'2026-12-01',to:'2026-12-02'}),/NO_MIRROR_SOURCES/);
});

test('parser preserves all sheets, original headers, blank rows, duplicate rows and typed cells', () => {
  assert.throws(()=>parseMirrorWorkbook(Buffer.from('not an excel file')), /MIRROR_NOT_XLSX/);
  const parsed = parseMirrorWorkbook(workbook(2));
  assert.equal(parsed.sheets.length,2);
  const [s,hidden] = parsed.sheets;
  assert.equal(s.ref,'A1:F6');
  assert.equal(s.rows.length,6);
  assert.deepEqual(s.rows[1],s.rows[2]);
  assert.deepEqual(s.rows[3],[]);
  assert.equal(s.rows[0].find(([c])=>c===2)[1].v,'Teléfono');
  assert.equal(s.rows[0].find(([c])=>c===3)[1].v,'Teléfono');
  assert.equal(s.rows[1].find(([c])=>c===2)[1].v,'00012345');
  assert.equal(s.rows[1].find(([c])=>c===3)[1].w,'00012345');
  assert.equal(s.rows[4].find(([c])=>c===4)[1].v,'  spaces  ');
  assert.equal(s.rows[4].find(([c])=>c===6)[1].v,false);
  assert.equal(s.rows[5].find(([c])=>c===6)[1].f,'25+0.5');
  assert.equal(hidden.hidden,1);
  assert.equal(hidden.firstRow,3);
  assert.equal(hidden.rows[0][0][0],3);
});

test('isolated PostgreSQL: complete field/row parity, idempotence, history, privacy and rollback', async t => {
  const url = process.env.PG_TEST_DATABASE_URL;
  let client, close;
  if (url) {
    const u = new URL(url);
    assert.ok(['localhost','127.0.0.1','[::1]'].includes(u.hostname) && u.pathname==='/sales_mirror_fixture',
      'Refusing non-fixture PostgreSQL');
    client = new pg.Client({connectionString:url});
    await client.connect();
    close = () => client.end();
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const clientDb = new PGlite();
    // PGlite uses exec for multi-statement DDL; pg.query handles it directly.
    const query = clientDb.query.bind(clientDb);
    client = { query: (sql,params) => !params && sql.trim().replace(/;\s*$/,'').includes(';')
      ? clientDb.exec(sql) : query(sql,params) };
    close = () => clientDb.close();
  }
  try {
    const {container,add,downloads,heads} = fakeBlob();
    const original = new Map();
    for (const [i,p] of SOURCE_PREFIXES.entries()) {
      const buffer = workbook(i); original.set(key(p),buffer); add(key(p),buffer);
    }
    const sentinel = ['vehiculos_raw','ventas_raw','notas_venta_raw','notas_credito_raw','vehiculo_canonico'];
    for (const name of sentinel) {
      await client.query('CREATE TABLE public.'+name+' (id text, note text)');
      await client.query('INSERT INTO public.'+name+" VALUES('NV-OLD','unchanged')");
    }
    const files = await mirrorManifest(container,{dates:[date]});
    assert.deepEqual(await runSalesRawMirror({client,container,files}),{MIRRORED:4});
    assert.equal(downloads.length,4);
    // Independently reconstruct every cell via address, with the same documented
    // XLSX read options. Compare DB values (not only row counts or hashes).
    for (const file of files) {
      const book = XLSX.read(original.get(file.Key),{type:'buffer',cellDates:false,cellFormula:true,cellNF:true,cellText:true,sheetStubs:true});
      for (const [i,name] of book.SheetNames.entries()) {
        const sheet = book.Sheets[name], range = XLSX.utils.decode_range(sheet['!ref']);
        const {rows} = await client.query(`SELECT row_number::int, cells, etag, source_date::text, sheet_name, used_range FROM ${schema}.source_rows
          WHERE blob_key=$1 AND sheet_index=$2 ORDER BY row_number`,[file.Key,i+1]);
        assert.equal(rows.length,range.e.r-range.s.r+1);
        for (const [j,row] of rows.entries()) {
          assert.equal(row.row_number,range.s.r+j+1);
          assert.equal(row.etag,file.ETag); assert.equal(row.source_date,date);
          assert.equal(row.sheet_name,name); assert.equal(row.used_range,sheet['!ref']);
          const expected = [];
          for(let c=range.s.c;c<=range.e.c;c++) {
            const cell = sheet[XLSX.utils.encode_cell({r:range.s.r+j,c})];
            if (!cell) continue;
            expected.push([c+1,Object.fromEntries(Object.entries(cell).filter(([k])=>['t','v','w','z','f','F','D'].includes(k)))]);
          }
          assert.deepEqual(row.cells,expected);
        }
      }
    }
    const count = async table => Number((await client.query(`SELECT count(*) AS n FROM ${schema}.${table}`)).rows[0].n);
    const before = await count('row_payload');
    assert.deepEqual(await runSalesRawMirror({client,container,files}),{ALREADY_MIRRORED:4});
    assert.equal(downloads.length,4);
    const nv = SOURCE_PREFIXES[2], alias = nv+'20261209.xlsx';
    add(alias,original.get(key(nv)));
    const historic = await mirrorManifest(container,{from:'2026-12-09',to:'2026-12-09'});
    assert.deepEqual(await runSalesRawMirror({client,container,files:historic}),{CONTENT_REUSED:1});
    assert.equal(await count('workbook'),4);
    assert.equal(await count('row_payload'),before);
    // Same key, revised ETag, new column and row: old version remains accessible.
    add(key(nv),workbook(2,true),'v2');
    const updated = (await mirrorManifest(container,{dates:[date]})).find(f=>f.prefix===nv);
    assert.deepEqual(await mirrorFile(client,container,updated),{status:'MIRRORED'});
    assert.ok(await count('row_payload') > before);
    assert.ok(await count('row_payload') - before <= 3);
    assert.equal(await count('manifest'),6);
    const {rows: versions}=await client.query(`SELECT etag, cells
      FROM ${schema}.source_rows WHERE blob_key=$1 AND sheet_index=1 AND row_number=1 ORDER BY etag`, [key(nv)]);
    assert.equal(versions.length,2);
    assert.equal(versions[0].cells.some(([c])=>c===7),false);
    assert.equal(versions[1].cells.find(([c])=>c===7)[1].v,'Nueva columna');
    const {rows: phones} = await client.query(`SELECT r.cells->1->1->>'v' AS phone, r.row_number::int
      FROM ${schema}.source_rows r WHERE r.blob_key=$1 AND r.sheet_index=1
      AND r.cells->0->1->>'v'='NV-OLD' ORDER BY r.row_number`,[alias]);
    assert.deepEqual(phones,[{phone:'00012345',row_number:2},{phone:'00012345',row_number:3}]);
    // Preflight race: no manifest or orphan content published.
    add(key(nv),workbook(2,true),'v3');
    const raced=(await mirrorManifest(container,{dates:[date]})).find(f=>f.prefix===nv);
    add(key(nv),workbook(2,true),'v4');
    await assert.rejects(mirrorFile(client,container,raced));
    assert.equal(await count('manifest'),6);
    // Failure after content insertion must roll back workbook and row payload.
    const wbBefore=await count('workbook'), rowBefore=await count('row_payload');
    const novel = XLSX.read(workbook(2,true),{type:'buffer'});
    novel.Sheets.Hoja1.G6.v = 'rollback-only value';
    delete novel.Sheets.Hoja1.G6.w;
    add(key(nv),XLSX.write(novel,{type:'buffer',bookType:'xlsx'}),'v5');
    const failed=(await mirrorManifest(container,{dates:[date]})).find(f=>f.prefix===nv);
    await assert.rejects(mirrorFile(client,container,{...failed,LastModified:'invalid timestamp'}));
    assert.equal(await count('manifest'),6);
    assert.equal(await count('workbook'),wbBefore);
    assert.equal(await count('row_payload'),rowBefore);
    await client.query('CREATE ROLE mirror_unprivileged');
    await client.query('SET ROLE mirror_unprivileged');
    await assert.rejects(client.query(`SELECT * FROM ${schema}.source_rows`),/permission denied/i);
    await client.query('RESET ROLE');
    await client.query(`GRANT USAGE ON SCHEMA ${schema} TO mirror_unprivileged`);
    await assert.rejects(initializeMirror(client),/MIRROR_ACCESS_NOT_PRIVATE/);
    await client.query(`REVOKE USAGE ON SCHEMA ${schema} FROM mirror_unprivileged`);
    // Existing job identity switches to the provisioned owner, without touching
    // grants. Include an authorized reader to test permission preservation.
    await client.query('CREATE ROLE sales_raw_mirror_owner NOLOGIN');
    for (const table of ['manifest','sheet','workbook','row_payload'])
      await client.query(`ALTER TABLE ${schema}.${table} OWNER TO sales_raw_mirror_owner`);
    await client.query(`ALTER VIEW ${schema}.source_rows OWNER TO sales_raw_mirror_owner`);
    await client.query(`ALTER SCHEMA ${schema} OWNER TO sales_raw_mirror_owner`);
    await client.query(`GRANT USAGE ON SCHEMA ${schema} TO mirror_unprivileged`);
    await client.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO mirror_unprivileged`);
    const permissions = async () => (await client.query(`SELECT n.nspacl::text AS schema_acl,c.relname,c.relacl::text AS acl
      FROM pg_namespace n JOIN pg_class c ON c.relnamespace=n.oid
      WHERE n.nspname=$1 ORDER BY c.relname`,[schema])).rows;
    const aclBefore = await permissions();
    const released = [];
    const pool = {connect: async () => ({query: (sql,params)=>client.query(sql,params),
      release: destroy=>released.push(destroy)})};
    const refresh = async () => {
      try { return await refreshIncrementalSalesRawMirror({pool,container}); }
      finally { await client.query('RESET ROLE'); }
    };
    // One correction + one late historical file + one intraday version. No
    // historical HEAD requests, downloads or re-parsing of already loaded ETags.
    const late = SOURCE_PREFIXES[0]+'20260813.xlsx';
    const intraday = nv+'2026_12_10_2.xlsx';
    add(late,original.get(key(SOURCE_PREFIXES[0])),'"v1"');
    add(intraday,original.get(key(nv)));
    add(nv+'2026_12_10_Sin_Dealers.xlsx',original.get(key(nv)));
    const headsBefore=heads.length, downloadsBefore=downloads.length;
    assert.deepEqual(await refresh(),{observed:7,unchanged:4,pending:3,CONTENT_REUSED:2,MIRRORED:1});
    assert.equal(heads.length,headsBefore+3);
    assert.deepEqual(new Set(downloads.slice(downloadsBefore)),new Set([late,intraday,key(nv)]));
    assert.equal(await count('manifest'),9);
    assert.deepEqual(await refresh(),{observed:7,unchanged:7,pending:0});
    assert.equal(downloads.length,downloadsBefore+3);
    assert.equal(heads.length,headsBefore+3);
    // Bad workbook: prior completed manifests remain, connection discarded.
    const corrupt = nv+'2026_12_11.xlsx';
    add(corrupt,Buffer.from('bad workbook'));
    await assert.rejects(refresh(),/MIRROR_NOT_XLSX/);
    assert.equal(await count('manifest'),9);
    assert.deepEqual(await permissions(),aclBefore);
    assert.deepEqual(released,[true,true,true]);
    for (const name of sentinel) assert.deepEqual((await client.query('SELECT * FROM public.'+name)).rows,[{id:'NV-OLD',note:'unchanged'}]);
  } finally { await close(); }
});
