import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);

test('derived runner reuses certified publishers without reloading RAW', async () => {
  const runner = await readFile(new URL('scripts/refresh-sales-derived-azure.js', root), 'utf8');
  assert.doesNotMatch(runner, /runSalesRawRefresh|runSalesRefresh/);
  for (const stage of ['vehiculo_canonico', 'dealer_monthly_sellout_snapshots',
    'dealer_monthly_model_sellin_snapshots', 'forum_ventas_snapshot_v01', 'nota_venta_canonica_v01']) {
    assert.match(runner, new RegExp('runStage\\(client, cutoff, [\\x27\\x22]' + stage));
  }
  assert.match(runner, /publishCurrentDealerSellin\(month, cutoff, pool, client\)/);
  assert.match(runner, /refresh-forum-ventas-snapshot-azure\.js/);
  assert.match(runner, /source_date,stage,input_signature/);
  assert.ok(runner.indexOf("runStage(client, cutoff, 'vehiculos_raw_rvm_sync'") < runner.indexOf("runStage(client, cutoff, 'vehiculo_canonico'"));
  assert.match(runner, /syncVehiculosFromRvm\(\(text, values\) => sql\(client, text, values\)/);
  assert.match(runner, /onlyChanged: true/);
  assert.match(runner, /latest_rvm_ingestion/);
  assert.match(runner, /pg_stat_all_tables/);
  assert.match(runner, /relfilenode/);
  assert.doesNotMatch(runner, /FROM \(SELECT md5\(to_jsonb\(t\)::text\) h FROM public\.rvm_raw t\)/);
  assert.match(runner, /ROLLBACK/);
});

test('existing full SALES flow and derived transaction contract remain supported', async () => {
  const code = await readFile(new URL('src/loaders/sales/refresh.js', root), 'utf8');
  assert.match(code, /publishCurrentDealerSellin\(currentMonth, date, pool\)/);
  assert.match(code, /publishCurrentDealerSellin\(period, cutoff, pool, transactionClient = null\)/);
  assert.match(code, /if \(!transactionClient\) await client\.query\('BEGIN'\)/);
  assert.match(code, /if \(!transactionClient\) await client\.query\('COMMIT'\)/);
  assert.match(code, /if \(!transactionClient\) client\.release\(\)/);
});

test('RVM sync is change-only for derived runs; existing default is unchanged', async () => {
  const { syncVehiculosFromRvm } = await import('../src/loaders/sales/sync-vehiculos-rvm.js');
  const statements = [];
  const execute = async (sql, params = []) => {
    statements.push({ sql, params });
    return sql.includes('SELECT count(*)::int AS rows_updated') ? [{ rows_updated: 3 }] : [];
  };
  assert.deepEqual(await syncVehiculosFromRvm(execute, { onlyChanged: true }), { rows_updated: 3 });
  assert.deepEqual(statements.at(-1).params, [true]);
  assert.match(statements.at(-1).sql, /IS DISTINCT FROM \(p.new_date, p.new_plate, p.new_status\)/);
  statements.length = 0;
  await syncVehiculosFromRvm(execute);
  assert.deepEqual(statements.at(-1).params, [false]);
});

test('sell-in preserves certified VINs whose model identity is unresolved', async () => {
  const code = await readFile(new URL('src/loaders/sales/refresh.js', root), 'utf8');
  assert.match(code, /sale\.model_id == null \? 0 : Number\(sale\.model_id\)/);
  assert.match(code, /if \(model === 0 && salePeriod === period\) unresolvedModels \+= Number\(sale\.quantity\)/);
  assert.match(code, /unresolved_model_vin: unresolvedModels/);
  assert.match(code, /!Number\.isSafeInteger\(brand\) \|\| brand <= 0/);
  assert.match(code, /!Number\.isSafeInteger\(model\) \|\| model < 0/);
  assert.doesNotMatch(code.slice(code.indexOf('export async function publishCurrentDealerSellin'),
    code.indexOf('export async function runSalesRefresh')), /model <= 0/);
});

test('verified RAW fingerprint chain scopes canonical VIN updates', async () => {
  const { planCanonicalScope } = await import('../scripts/refresh-sales-derived-azure.js');
  const vin = 'LVAV2JVB4TE322929';
  const client = { async query(sql) {
    if (sql.includes("stage='vehiculo_canonico'"))
      return { rows: [{ completed_at: '2026-11-25T00:00:00Z', result: {
        master_signature: 'masters', code_signature: 'engine', raw_state_signature: 'before',
      }}] };
    if (sql.includes('FROM public.sales_raw_refresh_runs'))
      return { rows: [{ result: { rawDelta: {
        rawBeforeSignature: 'before', rawStateSignature: 'after',
        requiresFull: false, changedVins: [vin],
      }}}] };
    throw new Error('Unexpected SQL: ' + sql);
  }};
  const input = { masterSignature: 'masters', codeSignature: 'engine',
    currentRawSignature: 'after', rvmStage: { skipped:true } };
  assert.deepEqual(await planCanonicalScope(client,input),
    { affectedVins: [vin], reason: 'VERIFIED_RAW_DELTA' });
  assert.deepEqual((await planCanonicalScope(client, { ...input, codeSignature:'new-code' })).reason,
    'NO_COMPATIBLE_BASELINE');
  assert.deepEqual((await planCanonicalScope(client, { ...input,
    currentRawSignature:'out-of-band' })).reason, 'RAW_CHANGED_OUTSIDE_LEDGER');
  assert.deepEqual((await planCanonicalScope(client, { ...input,
    rvmStage:{ skipped:false, result:{rows_updated:1} } })).reason, 'RVM_UPDATED');
});

test('unkeyed or discontinuous RAW snapshots cannot enter selective mode', async () => {
  const { planCanonicalScope } = await import('../scripts/refresh-sales-derived-azure.js');
  for (const delta of [
    { rawBeforeSignature:'before', rawStateSignature:'after', changedVins:[], requiresFull:true },
    { rawBeforeSignature:'untracked', rawStateSignature:'after', changedVins:[], requiresFull:false },
  ]) {
    const client = { async query(sql) {
      return { rows: sql.includes("stage='vehiculo_canonico'")
        ? [{completed_at:'2026-11-25T00:00:00Z', result:{
          raw_state_signature:'before', master_signature:'masters', code_signature:'engine',
        }}] : [{result:{rawDelta:delta}}] };
    }};
    const result = await planCanonicalScope(client, {
      masterSignature:'masters', codeSignature:'engine',
      currentRawSignature:'after', rvmStage:{skipped:true},
    });
    assert.equal(result.affectedVins, null);
    assert.equal(result.reason, 'RAW_CHAIN_NOT_CERTIFIED');
  }
});

test('product alias additions, removals and remaps scope VINs without a new RAW run', async () => {
  const { planCanonicalScope } = await import('../scripts/refresh-sales-derived-azure.js');
  const vin = 'LVAV2JVB4TE322929';
  const before = [
    {fuente:'vehiculos_raw',brand:'DFM',model:'A',version:'1'},
    {fuente:'ventas_raw',brand:'DFM',model:'B',version:'2'},
    {fuente:'notas_venta_raw',brand:'DFM',model:'D',version:'4'},
  ];
  const after = [
    {...before[0],version:'3'},
    {fuente:'vehiculos_raw',brand:'DFM',model:'C',version:'3'},
    before[2],
  ];
  const client = {async query(sql,params) {
    if (sql.includes("stage='vehiculo_canonico'")) return {rows:[{
      completed_at:'2026-12-11T00:00:00Z',result:{
        master_signature:'old',other_master_signature:'other',product_alias_state:before,
        code_signature:'code',raw_state_signature:'raw',
      }}]};
    if (sql.includes('FROM public.sales_raw_refresh_runs')) return {rows:[]};
    if (sql.includes('jsonb_to_recordset')) {
      assert.deepEqual(JSON.parse(params[0]).map(r=>r.model).sort(),['A','B','C']);
      return {rows:[{vin}]};
    }
    throw new Error('Unexpected SQL');
  }};
  const input = {masterSignature:'new',codeSignature:'code',currentRawSignature:'raw',
    rvmStage:{skipped:true},aliasState:after,otherMasterSignature:'other'};
  assert.deepEqual(await planCanonicalScope(client,input),
    {affectedVins:[vin],reason:'VERIFIED_PRODUCT_ALIAS_DELTA'});
  assert.equal((await planCanonicalScope(client,{...input,otherMasterSignature:'changed'})).affectedVins,null);
  assert.equal((await planCanonicalScope(client,{...input,currentRawSignature:'untracked'})).affectedVins,null);
});

test('closed sell-in snapshots are selected only when their closing cutoff is incomplete', async () => {
  const { incompleteClosedSellinPeriods } = await import('../scripts/refresh-sales-derived-azure.js');
  const rows = [{period:'2026-11',cutoff:'2026-11-30'}];
  const client = { async query(statement, params) {
    assert.deepEqual(params,['2026-12']);
    assert.match(statement,/WHERE period < \$1/);
    assert.match(statement,/HAVING min\(cutoff_date\) </);
    return {rows};
  }};
  assert.deepEqual(await incompleteClosedSellinPeriods(client,'2026-12'),rows);
  const runner = await readFile(new URL('scripts/refresh-sales-derived-azure.js', root),'utf8');
  assert.match(runner,/publishCurrentDealerSellin\(period, end, pool, client\)/);
  assert.match(runner,/JSON\.stringify\(incompleteSellin\)/);
});


test('Derivadas CLI runs the incremental mirror only after commercial stages finish', async () => {
  const runner = await readFile(new URL('scripts/refresh-sales-derived-azure.js', root),'utf8');
  const main = runner.slice(runner.indexOf('export async function main'));
  assert.ok(main.indexOf('await refreshDerived(') < main.indexOf('await refreshIncrementalSalesRawMirror('));
  assert.match(main,/sales_raw_mirror_v01/);
  assert.match(main,/result.pending \? 'COMPLETED' : 'SKIPPED'/);
  assert.match(main,/throw new Error\('SALES_RAW_MIRROR_FAILED:/);
  assert.match(main,/finally \{ await closeAzurePool\(\); \}/);
});
