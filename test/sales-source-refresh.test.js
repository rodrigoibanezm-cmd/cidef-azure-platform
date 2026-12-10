import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { runSalesRefresh, runSalesRawRefresh, captureRawVinDelta, normalizeDates } from '../src/loaders/sales/refresh.js';
import { requestedDates } from '../scripts/refresh-sales-sources-azure.js';
import { downloadBlobObject, inspectDay, inspectIntraday, SOURCE_PREFIXES, withSourceContext } from '../src/loaders/sales/source-io.js';
import { parseCreditNoteSnapshot, snapshotDateFromKey } from '../src/loaders/sales/import-notas-credito.js';
import { refreshVehiculoCanonicoV01 } from '../lib/canonical/refresh-vehiculo-canonico-v01.js';

function fixtureContainer({ missing, etag = '"v1"' } = {}) {
  const seen = [];
  return { containerName: 'cidef', seen, getBlobClient(key) {
    return {
      async getProperties() {
        seen.push(key);
        if (key.includes(missing || '__absent__')) throw new Error('Missing fixture');
        return { etag, contentLength: 123, lastModified: new Date('2026-10-23T00:00:00Z') };
      },
      async downloadToBuffer(start, end, options) {
        assert.deepEqual(options, { conditions: { ifMatch: etag } });
        return Buffer.from(key);
      },
    };
  } };
}

function fakeDatabase({ locked = true, selloutMismatches = 0 } = {}) {
  const calls = [], journal = new Map();
  let pending;
  const client = {
    release(error) { calls.push(['release', error]); },
    async query(sql, params = []) {
      calls.push([sql, params]);
      let rows = [];
      if (sql.includes('AS mismatches') && sql.includes('dealer_monthly_product_sellout_snapshots')) rows = [{ mismatches: selloutMismatches }];
      if (sql.includes('pg_try_advisory_lock')) rows = [{ locked }];
      if (sql.startsWith('SELECT result')) {
        const result = journal.get(params[0] + ':' + params[1]);
        if (result) rows = [{ result }];
      }
      if (sql.includes('max(source_date)')) rows = [{ date: [...journal.values()].map(r => r.date).sort().at(-1) || null }];
      if (sql.includes('changed_vins') && sql.includes('sales_raw_vin_before'))
        rows = [{ changed_vins: ['LVAV2JVB4TE322929'], requires_full: false, raw_state_signature: 'statehash', raw_before_signature: 'beforehash' }];
      if (sql.includes('INSERT INTO public.sales_refresh_runs')) {
        pending = { key: params[0] + ':' + params[1], result: JSON.parse(params[4]) };
        rows = [{ changed_vins: 2 }];
      }
      if (sql === 'COMMIT' && pending) { journal.set(pending.key, pending.result); pending = null; }
      if (sql === 'ROLLBACK') pending = null;
      return { rows };
    },
  };
  return { pool: { async connect() { return client; } }, client, calls, journal };
}

function fixtureLoaders(events, failDate) {
  return [0, 1, 2, 3].map(index => async () => {
    const { sourceContext } = await import('../src/loaders/sales/source-io.js');
    const { date } = sourceContext();
    events.push([date, index]);
    if (date === failDate && index === 2) throw new Error('Fixture load failure');
    return { rowsFinal: 1 };
  });
}

test('explicit dates are validated and ranges include every day', () => {
  assert.deepEqual(normalizeDates(['2026-10-23', '2026-10-22']), ['2026-10-22', '2026-10-23']);
  assert.throws(() => normalizeDates(['2026-02-30']));
  assert.throws(() => normalizeDates(['2026-10-23', '2026-10-23']));
  assert.throws(() => requestedDates([]));
  assert.deepEqual(requestedDates(['--from', '2026-10-22', '--to', '2026-10-23']), ['2026-10-22', '2026-10-23']);
});

test('all four sources use the explicit day and downloads are pinned to their ETag', async () => {
  const container = fixtureContainer();
  const files = await inspectDay(container, '2026-10-23');
  assert.deepEqual(container.seen, SOURCE_PREFIXES.map(p => p + '2026_10_23.xlsx'));
  await withSourceContext({ container, files }, async () => {
    assert.equal((await downloadBlobObject(files[0].Key)).toString(), files[0].Key);
    await assert.rejects(downloadBlobObject('ventas/other.xlsx'));
  });
});

test('credit-note parser retains header offsets and source snapshot date', () => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['Reporte'], ['Tipo', 'Numero', 'Fecha', 'NFactura'], ['NC', '101', '23-10-2026', '999'],
  ]), 'Datos');
  const parsed = parseCreditNoteSnapshot(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
  assert.equal(parsed.headerRow, 2);
  assert.deepEqual(parsed.rows, [['NC', '101', '23-10-2026', '999']]);
  assert.equal(snapshotDateFromKey('ventas/NC_DFM_2026_10_23.xlsx'), '2026-10-23');
});

test('days and four imports are sequential; canonical and journal precede each commit; replay skips', async () => {
  const db = fakeDatabase(), events = [];
  const options = { pool: db.pool, container: fixtureContainer(),
    dates: ['2026-10-23', '2026-10-22'], loaders: fixtureLoaders(events),
    refreshCanonical: async ({ dry_run, execute }) => {
      if (dry_run) return { before: { canonical_extra_before: 0 } };
      events.push('canonical'); await execute('SELECT fixture'); return { base: { rows_deleted: 0 } };
    } };
  const results = await runSalesRefresh(options);
  assert.deepEqual(events, [
    ['2026-10-22', 0], ['2026-10-22', 1], ['2026-10-22', 2], ['2026-10-22', 3], 'canonical',
    ['2026-10-23', 0], ['2026-10-23', 1], ['2026-10-23', 2], ['2026-10-23', 3], 'canonical',
  ]);
  assert.equal(db.journal.size, 2);
  assert.equal(results[1].changedVins, 2);
  const sql = db.calls.map(c => c[0]);
  assert.equal(sql.filter(s => s === 'COMMIT').length, 2);
  assert.ok(sql.indexOf('SELECT fixture') < sql.indexOf('COMMIT'));
  events.length = 0;
  const replay = await runSalesRefresh(options);
  assert.deepEqual(events, []);
  assert.ok(replay.every(r => r.status === 'ALREADY_LOADED'));
});

test('a failed day rolls back and blocks subsequent days, keeping earlier completed days', async () => {
  const db = fakeDatabase(), events = [], canonicalDates = [];
  await assert.rejects(runSalesRefresh({ dates: ['2026-10-21', '2026-10-22', '2026-10-23'],
    pool: db.pool, container: fixtureContainer(), loaders: fixtureLoaders(events, '2026-10-22'),
    refreshCanonical: async ({ dry_run }) => {
      if (dry_run) return { before: { canonical_extra_before: 0 } };
      canonicalDates.push('called'); return { base: { rows_deleted: 0 } };
    },
  }), error => error.sourceDate === '2026-10-22' && error.completedDates[0] === '2026-10-21');
  assert.equal(db.journal.size, 1);
  assert.equal(canonicalDates.length, 1);
  assert.equal(db.calls.filter(([sql]) => sql === 'ROLLBACK').length, 1);
  assert.ok(!events.some(e => e[0] === '2026-10-23'));
  assert.ok(db.calls.some(([sql]) => sql.includes('pg_advisory_unlock')));
});

test('missing sources and concurrent runs do not start a transaction', async () => {
  for (const options of [{ container: fixtureContainer({ missing: 'NC_DFM' }) }, { locked: false }]) {
    const db = fakeDatabase(options);
    await assert.rejects(runSalesRefresh({ dates: ['2026-10-23'], pool: db.pool,
      container: options.container || fixtureContainer() }));
    assert.ok(!db.calls.some(([sql]) => sql === 'BEGIN'));
    assert.equal(db.calls.at(-1)[0], 'release');
  }
});

test('canonical failure rolls back the entire day and creates no success marker', async () => {
  const db = fakeDatabase();
  await assert.rejects(runSalesRefresh({ dates: ['2026-10-23'], pool: db.pool,
    container: fixtureContainer(), loaders: fixtureLoaders([]),
    refreshCanonical: async () => { throw new Error('Canonical fixture failure'); },
  }));
  assert.equal(db.journal.size, 0);
  assert.ok(db.calls.some(([sql]) => sql === 'ROLLBACK'));
});

test('canonical writes still require an explicit transaction executor', async () => {
  await assert.rejects(refreshVehiculoCanonicoV01({ dry_run: false }), /transaction-scoped/);
});

for (const phase of ['preview', 'write']) {
  test(`canonical VIN deletion at ${phase} rolls back the day without a success marker`, async () => {
    const db = fakeDatabase(), events = [], canonicalCalls = [];
    await assert.rejects(runSalesRefresh({ dates: ['2026-10-23', '2026-10-24'], pool: db.pool,
      container: fixtureContainer(), loaders: fixtureLoaders(events),
      refreshCanonical: async ({ dry_run, execute }) => {
        canonicalCalls.push(dry_run);
        assert.ok(db.calls.some(([sql]) => sql === 'BEGIN'));
        assert.ok(!db.calls.some(([sql]) => sql === 'COMMIT'));
        await execute('SELECT fixture_guard');
        if (dry_run) return { before: { canonical_extra_before: phase === 'preview' ? 1 : 0 } };
        return { base: { rows_deleted: 1 } };
      },
    }), error => error.code === 'ERR_ASSERTION' && error.sourceDate === '2026-10-23');
    assert.deepEqual(canonicalCalls, phase === 'preview' ? [true] : [true, false]);
    assert.equal(db.journal.size, 0);
    assert.equal(db.calls.filter(([sql]) => sql === 'ROLLBACK').length, 1);
    assert.ok(!db.calls.some(([sql]) => sql === 'COMMIT' || sql.includes('INSERT INTO public.sales_refresh_runs')));
    assert.ok(!events.some(([date]) => date === '2026-10-24'));
  });
}

test('the reused canonical updater forwards every helper to the injected executor', async () => {
  const statements = [];
  const result = await refreshVehiculoCanonicoV01({ dry_run: false, execute: async sql => {
    statements.push(sql);
    if (sql.includes('AS duplicate_valid_rows')) return [{ duplicate_valid_rows: 0, unrecoverable_etapa_rows: 0 }];
    if (sql.includes('AS valid_raw_vins')) return [{ valid_raw_vins: 0, canonical_rows: 0 }];
    if (sql.includes('AS integridad_tienda_fallida')) return [{ integridad_tienda_fallida: 0, integridad_dealer_fallida: 0 }];
    if (sql.includes('SELECT id, nro_vin_chasis')) return [];
    return [{}];
  } });
  assert.equal(result.dry_run, false);
  assert.ok(statements.some(sql => sql.includes('INSERT INTO public.vehiculo_canonico')));
  assert.ok(statements.some(sql => sql.includes('UPDATE vehiculo_canonico vc')));
  assert.ok(statements.some(sql => sql.includes('resolution_status')));
});

test('canonical base UPSERT writes only changed values and preserves source metadata', async () => {
  const statements = [];
  await refreshVehiculoCanonicoV01({ dry_run: false, execute: async sql => {
    statements.push(sql);
    if (sql.includes('AS duplicate_valid_rows')) return [{ duplicate_valid_rows: 0, unrecoverable_etapa_rows: 0 }];
    if (sql.includes('AS valid_raw_vins')) return [{ valid_raw_vins: 0, canonical_rows: 0 }];
    if (sql.includes('AS integridad_tienda_fallida')) return [{ integridad_tienda_fallida: 0, integridad_dealer_fallida: 0 }];
    if (sql.includes('SELECT id, nro_vin_chasis')) return [];
    return [{}];
  } });
  const upsert = statements.find(sql => sql.includes('INSERT INTO public.vehiculo_canonico AS vc'));
  assert.ok(upsert);
  const predicate = upsert.slice(upsert.indexOf('canonicalized_at=now()'));
  assert.match(predicate, /WHERE \(vc\.version_id,.*vc\.source_table\) IS DISTINCT FROM/s);
  assert.match(predicate, /\(excluded\.version_id,.*excluded\.source_vin_raw, 'vehiculos_raw'\)/s);
  assert.match(predicate, /RETURNING vin/);
  assert.ok(!predicate.includes('canonicalized_at) IS DISTINCT FROM'));
});

test('canonical derived writes skip unchanged sale, resolution and recognized-date data', async () => {
  const statements = [];
  const previousAzureUrl = process.env.AZURE_DATABASE_URL;
  process.env.AZURE_DATABASE_URL = 'postgresql://test:placeholder@example.postgres.database.azure.com/test';
  try {
  await refreshVehiculoCanonicoV01({ dry_run: false, execute: async sql => {
    statements.push(sql);
    if (sql.includes('AS duplicate_valid_rows')) return [{ duplicate_valid_rows: 0, unrecoverable_etapa_rows: 0 }];
    if (sql.includes('AS valid_raw_vins')) return [{ valid_raw_vins: 0, canonical_rows: 0 }];
    if (sql.includes('AS integridad_tienda_fallida')) return [{ integridad_tienda_fallida: 0, integridad_dealer_fallida: 0 }];
    if (sql.includes('SELECT id, nro_vin_chasis')) return [];
    return [{}];
  }});
  const classification = statements.find(sql => sql.includes('FROM final_resolution fr\n     WHERE fr.vin = vc.vin'));
  assert.ok(classification);
  assert.match(classification, /vc\.vendido, vc\.canal_salida, vc\.es_tienda_propia/);
  assert.match(classification, /IS DISTINCT FROM/);
  const resolution = statements.find(sql => sql.includes('SET resolution_status = CASE'));
  assert.ok(resolution);
  assert.match(resolution, /AND resolution_status IS DISTINCT FROM CASE/);
  const dates = statements.find(sql => sql.includes('AS vin_con_fecha_reconocida'));
  assert.ok(dates);
  assert.match(dates, /vc\.fecha_venta_reconocida IS DISTINCT FROM expected\.expected_fecha/);
  assert.match(dates, /FROM expected\s+LEFT JOIN updated USING \(vehiculo_id\)/);
  } finally {
    if (previousAzureUrl === undefined) delete process.env.AZURE_DATABASE_URL;
    else process.env.AZURE_DATABASE_URL = previousAzureUrl;
  }
});

test('sale classification preview runs only for dry-run, not the canonical write', async () => {
  const { refreshVehiculoSalidaV01 } = await import('../lib/canonical/vehiculo-salida-v01.js');
  for (const dry_run of [true, false]) {
    const statements = [];
    const result = await refreshVehiculoSalidaV01({ dry_run, execute: async sql => {
      statements.push(sql);
      if (sql.includes('SELECT id, nro_vin_chasis')) return [];
      if (sql.includes('AS integridad_tienda_fallida'))
        return [{ integridad_tienda_fallida: 0, integridad_dealer_fallida: 0 }];
      return [{}];
    } });
    assert.equal(result.dry_run, dry_run);
    assert.equal(statements.filter(sql => /FROM final_resolution(?: fr)?\n/.test(sql)).length,
      1, 'resolve sale classification only once per invocation');
    assert.equal(statements.filter(sql => /FROM final_resolution(?: fr)?\n/.test(sql) && sql.includes('UPDATE vehiculo_canonico vc')).length,
      dry_run ? 0 : 1);
  }
});

test('canonical shares one globally recognized SALES dataset across channel and dates', async () => {
  const oldUrl = process.env.AZURE_DATABASE_URL;
  process.env.AZURE_DATABASE_URL = 'postgresql://test:placeholder@example.postgres.database.azure.com/test';
  const statements = [];
  try {
    await refreshVehiculoCanonicoV01({ dry_run: false, execute: async sql => {
      statements.push(sql);
      if (sql.includes('AS duplicate_valid_rows')) return [{ duplicate_valid_rows: 0, unrecoverable_etapa_rows: 0 }];
      if (sql.includes('AS valid_raw_vins')) return [{ valid_raw_vins: 0, canonical_rows: 0 }];
      if (sql.includes('AS integridad_tienda_fallida')) return [{ integridad_tienda_fallida: 0, integridad_dealer_fallida: 0 }];
      if (sql.includes('id, nro_operacion, razon_social')) return [];
      return [{}];
    }});
    assert.equal(statements.filter(sql => sql.includes('id, nro_operacion, razon_social')).length, 1);
    assert.ok(statements.some(sql => sql.includes('AS vin_con_fecha_reconocida')));
    assert.ok(statements.some(sql => sql.includes('FROM final_resolution fr')));
  } finally {
    if (oldUrl === undefined) delete process.env.AZURE_DATABASE_URL;
    else process.env.AZURE_DATABASE_URL = oldUrl;
  }
});

test('RAW-only journal records changed VINs from four sources transactionally', async () => {
  const db = fakeDatabase();
  const result = await runSalesRawRefresh({
    pool: db.pool, container: fixtureContainer(), dates: ['2026-10-23'],
    loaders: fixtureLoaders([]),
  });
  assert.deepEqual(result[0].rawDelta, { changedVins: ['LVAV2JVB4TE322929'], requiresFull: false, rawStateSignature: 'statehash', rawBeforeSignature: 'beforehash' });
  const sql = db.calls.map(([statement]) => statement);
  assert.equal(sql.filter(statement => statement.includes('CREATE TEMP TABLE sales_raw_vin_before')).length, 1);
  assert.ok(sql.some(statement => statement.includes('FROM public.ventas_raw v')));
  assert.ok(sql.some(statement => statement.includes('FROM public.notas_venta_raw n')));
  assert.ok(sql.some(statement => statement.includes('FROM public.notas_credito_raw n')));
  const write = db.calls.find(([statement]) => statement.includes('INSERT INTO public.sales_raw_refresh_runs'));
  assert.ok(write);
  assert.deepEqual(JSON.parse(write[1][4]).rawDelta.changedVins, ['LVAV2JVB4TE322929']);
  assert.ok(sql.indexOf('COMMIT') > sql.findIndex(statement => statement.includes('changed_vins')));
});

test('unkeyed RAW modifications require full canonical fallback', async () => {
  const result = await captureRawVinDelta(async sql => {
    assert.match(sql, /length\(vin\)<>17/);
    return [{ changed_vins: [], requires_full: true, raw_state_signature: 'statehash', raw_before_signature: 'beforehash' }];
  });
  assert.deepEqual(result, { changedVins: [], requiresFull: true, rawStateSignature: 'statehash', rawBeforeSignature: 'beforehash' });
  await assert.rejects(captureRawVinDelta(async () => []), /delta calculation failed/);
});

test('scoped canonical refresh applies the same VIN list to base, channel, status and dates', async () => {
  const oldUrl = process.env.AZURE_DATABASE_URL;
  process.env.AZURE_DATABASE_URL = 'postgresql://test:placeholder@example.postgres.database.azure.com/test';
  const affectedVins = ['LVAV2JVB4TE322929', 'LVAV2AVB8TE322187'];
  const statements = [];
  try {
    const execute = async (sql, params = []) => {
      statements.push({ sql, params });
      if (sql.includes('AS duplicate_valid_rows')) return [{ duplicate_valid_rows: 0, unrecoverable_etapa_rows: 0 }];
      if (sql.includes('AS valid_raw_vins')) return [{ valid_raw_vins: 0, canonical_rows: 0 }];
      if (sql.includes('AS integridad_tienda_fallida')) return [{ integridad_tienda_fallida: 0, integridad_dealer_fallida: 0 }];
      if (sql.includes('id, nro_operacion, razon_social')) return [];
      return [{}];
    };
    const result = await refreshVehiculoCanonicoV01({ execute, dry_run: false, affectedVins });
    assert.equal(result.strategy, 'INCREMENTAL_CURRENT_STATE');
    const base = statements.find(({sql}) => sql.includes('INSERT INTO public.vehiculo_canonico AS vc'));
    assert.deepEqual(base.params, [affectedVins]);
    assert.match(base.sql, /\$1::text\[\] IS NULL OR upper\(btrim\(vin_chasis\)\)/);
    const channel = statements.find(({sql}) => sql.includes('FROM final_resolution fr'));
    assert.deepEqual(channel.params[1], affectedVins);
    assert.match(channel.sql, /FROM scoped_vehicles vc/);
    const status = statements.find(({sql}) => sql.includes('SET resolution_status = CASE'));
    assert.deepEqual(status.params, [affectedVins]);
    const dates = statements.find(({sql}) => sql.includes('AS vin_con_fecha_reconocida'));
    assert.deepEqual(dates.params[3], affectedVins);
    assert.match(dates.sql, /vc\.vin = ANY\(\$4::text\[\]\)/);
    assert.ok(statements.some(({sql}) => sql.includes('AS valid_raw_vins')));
    await assert.rejects(refreshVehiculoCanonicoV01({ dry_run:true, execute,
      affectedVins:['unverified'] }), /INVALID_CANONICAL_AFFECTED_VINS/);
  } finally {
    if (oldUrl === undefined) delete process.env.AZURE_DATABASE_URL;
    else process.env.AZURE_DATABASE_URL = oldUrl;
  }
});

test('intraday selects highest complete pair and loads only sales and notes',async()=>{
 const container=fixtureContainer(),date='2026-10-23',day='2026_10_23',prefixes=SOURCE_PREFIXES.slice(1,3);
 container.listBlobsFlat=async function*({prefix}){for(const n of prefix.startsWith(prefixes[0])?[1,2,10,11]:[1,2,10])yield {name:prefix+n+'.xlsx'};};
 const selected=await inspectIntraday(container,date);assert.equal(selected.sequence,10);assert.deepEqual(selected.files.map(f=>f.Key),prefixes.map(p=>p+day+'_10.xlsx'));
 const db=fakeDatabase(),events=[];const got=await runSalesRawRefresh({dates:[date],pool:db.pool,container,loaders:fixtureLoaders(events),intraday:true});
 assert.deepEqual(events,[[date,1],[date,2]]);assert.equal(got[0].intraday_sequence,10);
 container.listBlobsFlat=async function*({prefix}){if(prefix.startsWith(prefixes[0]))yield {name:prefix+'1.xlsx'};};
 await assert.rejects(inspectIntraday(container,date),/No complete/);
});


test('sell-out product mismatch rolls back the day without publication', async () => {
  const db = fakeDatabase({ selloutMismatches: 1 });
  await assert.rejects(runSalesRefresh({ dates: ['2026-10-23'], pool: db.pool,
    container: fixtureContainer(), loaders: fixtureLoaders([]),
    refreshCanonical: async ({ dry_run }) => dry_run ? { before: { canonical_extra_before: 0 } } : { base: { rows_deleted: 0 } },
  }), /SELL_OUT_PRODUCT_RECONCILIATION_FAILED/);
  assert.equal(db.journal.size, 0);
  assert.ok(db.calls.some(([sql]) => sql === 'ROLLBACK'));
  assert.ok(!db.calls.some(([sql]) => sql === 'COMMIT'));
});
