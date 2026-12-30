import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { getAzurePool, closeAzurePool, azureCompatibleSql } from '../lib/azure-postgres.js';
import { refreshVehiculoCanonicoV01 } from '../lib/canonical/refresh-vehiculo-canonico-v01.js';
import { publishDealerInventorySnapshot } from '../lib/data-floor/inventoryCertifier.js';
import { refreshRvmCanonico } from '../lib/rvm/refresh-rvm-canonico.js';
import { refreshDealerSellout } from '../lib/data-floor/refreshDealerSellout.js';
import { validDate } from '../src/loaders/sales/source-io.js';
import { refreshIncrementalSalesRawMirror } from '../src/loaders/sales/raw-mirror.js';
import { syncVehiculosFromRvm } from '../src/loaders/sales/sync-vehiculos-rvm.js';
import { publishCurrentDealerSellin, RAW_STATE_SIGNATURE_SQL } from '../src/loaders/sales/refresh.js';
import { prepareSalesforceSnapshot, pushSalesforceSnapshot } from './publish-salesforce-snapshot.js';
import { prepareCommercialSnapshots } from './prepare-salesforce-commercial.js';
import { pushCommercialSnapshots } from './publish-salesforce-commercial.js';
import { engineSignature } from '../lib/forum-snapshot/incremental.js';
import { refreshNotaVentaCanonicoV01 } from '../lib/canonical/refresh-nota-venta-canonico-v01.js';
import { readNvSalesforceCandidates } from '../lib/canonical/nv-salesforce-candidates.js';

const LOCK = 'cidef_ventas_raw_neon_azure_sync';
const INPUTS = ['vehiculos_raw', 'ventas_raw', 'notas_venta_raw', 'notas_credito_raw',
  'producto_aliases_v01', 'dealers_master', 'dealer_groups', 'dealer_aliases',
  'sucursales_master', 'sucursal_aliases'];
const emit = value => console.log(JSON.stringify(value));
const FORUM_INPUTS = ['forum_funnel_raw', 'ventas_raw', 'vehiculos_raw',
  'sucursales_master','dealers_master','dealer_groups','dealer_aliases',
  'sucursal_aliases','producto_aliases_v01','marcas_master_v01','modelos_master_v01',
  'versiones_master_v01','personas_master','persona_aliases','persona_roles','persona_sucursal'];
async function publishForumSnapshot() {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['scripts/refresh-forum-ventas-snapshot-azure.js', '--publish-sales'], {
      stdio: 'inherit', env: { ...process.env, FORUM_SNAPSHOT_PUBLISHER: 'azure-platform' },
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve() :
      reject(new Error('FORUM_SNAPSHOT_NOT_PUBLISHED: ' + (signal || code))));
  });
  return { published: true };
}
const sql = (client, text, values = []) =>
  client.query(azureCompatibleSql(text), values).then(result => result.rows);

async function fingerprint(client, tables) {
  const parts = [];
  for (const table of tables) {
    // Full source content, not timestamps or row counts: changed values invalidate a stage.
    emit({ stage: 'fingerprint', table, status: 'RUNNING' });
    const started = Date.now();
    // Fingerprint the massive RVM source from PostgreSQL mutation metadata,
    // not a full scan/hash of millions of rows (previously timed out at 120s).
    // Physical relfilenode identifies rewrites; mutation counters detect inserts,
    // updates, deletes and truncation between executions.
    const query = table === 'rvm_raw'
      ? `SELECT c.relfilenode::text AS storage_id,
          s.n_tup_ins::text AS inserted, s.n_tup_upd::text AS updated,
          s.n_tup_del::text AS deleted, s.n_tup_hot_upd::text AS hot_updated,
          s.n_live_tup::text AS live_estimate
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_stat_all_tables s ON s.relid = c.oid
         WHERE n.nspname = 'public' AND c.relname = 'rvm_raw'`
      : `SELECT md5(coalesce(string_agg(h, '' ORDER BY h), '')) AS digest
         FROM (SELECT md5(to_jsonb(t)::text) AS h FROM public.${table} t) s`;
    const [row] = await sql(client, query);
    if (table === 'rvm_raw' && !row) throw new Error('RVM source metadata unavailable');
    parts.push([table, row]);
    emit({ stage: 'fingerprint', table, status: 'COMPLETED', elapsed_ms: Date.now() - started });
  }
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

async function runStage(client, date, stage, signature, work, { currentOnly=false }={}) {
  const [previous] = await sql(client, `SELECT result FROM public.sales_derived_refresh_stages
    WHERE source_date=$1::date AND stage=$2 AND input_signature=$3 AND status='COMPLETED'
      AND (NOT $4::boolean OR input_signature=(SELECT input_signature FROM public.sales_derived_refresh_stages
        WHERE stage=$2 AND status='COMPLETED' ORDER BY completed_at DESC LIMIT 1))`,
  [date, stage, signature, currentOnly]);
  if (previous) {
    emit({ date, stage, status: 'SKIPPED', reason: 'UNCHANGED_SIGNATURE', signature });
    return { skipped: true, result: previous.result };
  }
  emit({ date, stage, status: 'RUNNING', signature });
  const started = Date.now();
  await client.query(currentOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
  try {
    await sql(client, "SET LOCAL statement_timeout = '600s'");
    const result = await work();
    await sql(client, `INSERT INTO public.sales_derived_refresh_stages
      (source_date,stage,input_signature,status,result,completed_at)
      VALUES ($1::date,$2,$3,'COMPLETED',$4::jsonb,now())
      ON CONFLICT (source_date,stage,input_signature) DO UPDATE
      SET status='COMPLETED',result=excluded.result,completed_at=now()`,
    [date, stage, signature, JSON.stringify(result)]);
    await client.query('COMMIT');
    emit({ date, stage, status: 'COMPLETED', signature, elapsed_ms: Date.now()-started,
      result });
    return { skipped: false, result };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    await sql(client, `INSERT INTO public.sales_derived_refresh_stages
      (source_date,stage,input_signature,status,result)
      VALUES ($1::date,$2,$3,'FAILED',$4::jsonb)
      ON CONFLICT (source_date,stage,input_signature) DO UPDATE
      SET status='FAILED',result=excluded.result`,
    [date, stage, signature, JSON.stringify(derivedErrorDiagnostic(error))]);
    emit({ date, stage, status: 'FAILED', ...derivedErrorDiagnostic(error) });
    throw error;
  }
}

// Only a complete, continuous and unchanged RAW fingerprint chain is safe to scope.
// Capture actionable diagnostics without logging SQL parameters, connection strings or stacks.
export function derivedErrorDiagnostic(error) {
  const redact = value => String(value ?? '').replace(/(?:postgres(?:ql)?|https?):\/\/[^\s]+/gi,'[redacted-url]').replace(/(?:password|passwd|secret|token)\s*[=:]\s*[^\s,;]+/gi,'[redacted]').slice(0,1000);
  return {code: error?.code || error?.name || 'Error', message: redact(error?.message || error),
    ...(error?.constraint ? {constraint: redact(error.constraint)} : {}),
    ...(error?.table ? {table: redact(error.table)} : {})};
}

// Effective aliases, using the same keys and ambiguity rule as canonical resolution.
async function productAliasState(client) {
  return sql(client, `SELECT fuente,upper(btrim(contexto_marca_raw)) AS brand,
    upper(btrim(valor_raw)) AS model,min(version_id)::text AS version
    FROM producto_aliases_v01 WHERE nivel='VERSION' AND estado='RESUELTO'
      AND fuente IN ('vehiculos_raw','ventas_raw','notas_venta_raw')
      AND contexto_marca_raw IS NOT NULL
    GROUP BY 1,2,3 HAVING count(DISTINCT version_id)=1 ORDER BY 1,2,3`);
}
async function changedAliasVins(client, before, after) {
  const key = r => JSON.stringify([r.fuente,r.brand,r.model]);
  const old = new Map(before.map(r=>[key(r),r]));
  const next = new Map(after.map(r=>[key(r),r]));
  const keys = [...new Set([...old.keys(),...next.keys()])]
    .filter(k=>old.get(k)?.version!==next.get(k)?.version);
  if (!keys.length) return [];
  const rows = await sql(client, `WITH keys AS (
    SELECT * FROM jsonb_to_recordset($1::jsonb) AS k(fuente text,brand text,model text)
  ), candidates AS (
    SELECT upper(btrim(v.vin_chasis)) AS vin FROM vehiculos_raw v JOIN keys k
      ON k.fuente='vehiculos_raw' AND k.brand=upper(btrim(v.marca)) AND k.model=upper(btrim(v.modelo))
    UNION
    SELECT upper(btrim(v.nro_vin_chasis)) FROM ventas_raw v JOIN keys k
      ON k.fuente='ventas_raw' AND k.brand=upper(btrim(v.desc_mae_marca)) AND k.model=upper(btrim(v.desc_articulo))
    UNION
    SELECT upper(btrim(n.chasis)) FROM notas_venta_raw n JOIN keys k
      ON k.fuente='notas_venta_raw' AND k.brand=upper(btrim(n.desc_mae_marca)) AND k.model=upper(btrim(n.modelo_comercial))
  ) SELECT DISTINCT c.vin FROM candidates c JOIN vehiculos_raw v ON upper(btrim(v.vin_chasis))=c.vin
    WHERE c.vin ~ '^[A-HJ-NPR-Z0-9]{17}$'`,[JSON.stringify(keys.map(k=>next.get(k)||old.get(k)))]);
  return rows.map(r=>r.vin);
}

export async function planCanonicalScope(client, { masterSignature, codeSignature,
    currentRawSignature, rvmStage, aliasState = null, otherMasterSignature = null }) {
  const full = reason => ({ affectedVins: null, reason });
  if (!rvmStage?.skipped && Number(rvmStage?.result?.rows_updated || 0) !== 0)
    return full('RVM_UPDATED');
  const [baseline] = await sql(client, `SELECT completed_at, result
    FROM public.sales_derived_refresh_stages
    WHERE stage='vehiculo_canonico' AND status='COMPLETED'
    ORDER BY completed_at DESC LIMIT 1`);
  if (!baseline?.result?.raw_state_signature ||
      baseline.result.code_signature !== codeSignature)
    return full('NO_COMPATIBLE_BASELINE');
  const mastersChanged = baseline.result.master_signature !== masterSignature;
  if (mastersChanged && (!Array.isArray(aliasState) ||
      !Array.isArray(baseline.result.product_alias_state) || !otherMasterSignature ||
      baseline.result.other_master_signature !== otherMasterSignature))
    return full('NO_COMPATIBLE_BASELINE');
  const runs = await sql(client, `SELECT result FROM public.sales_raw_refresh_runs
    WHERE completed_at > $1::timestamptz ORDER BY completed_at, run_id`,
    [baseline.completed_at]);
  if (!runs.length && baseline.result.raw_state_signature !== currentRawSignature) return full('NO_NEW_RAW_CHANGE_SET');
  let previousHash = baseline.result.raw_state_signature;
  const changed = new Set();
  for (const { result } of runs) {
    const delta = result?.rawDelta;
    if (!delta || delta.requiresFull !== false || !Array.isArray(delta.changedVins) ||
        !delta.rawBeforeSignature || !delta.rawStateSignature ||
        delta.rawBeforeSignature !== previousHash)
      return full('RAW_CHAIN_NOT_CERTIFIED');
    for (const vin of delta.changedVins) {
      if (typeof vin !== 'string' || !/^[A-HJ-NPR-Z0-9]{17}$/.test(vin))
        return full('INVALID_CHANGED_VIN');
      changed.add(vin);
    }
    previousHash = delta.rawStateSignature;
  }
  if (previousHash !== currentRawSignature) return full('RAW_CHANGED_OUTSIDE_LEDGER');
  if (mastersChanged) {
    for (const vin of await changedAliasVins(client, baseline.result.product_alias_state, aliasState)) changed.add(vin);
  }
  return { affectedVins: [...changed].sort(), reason: mastersChanged ? 'VERIFIED_PRODUCT_ALIAS_DELTA' : 'VERIFIED_RAW_DELTA' };
}
// Finalize previously published months that never reached their closing cutoff.
// Do not rebuild already closed periods or invent missing historical coverage.
export async function incompleteClosedSellinPeriods(client, currentMonth) {
  return sql(client, `SELECT period,
    (to_date(period||'-01','YYYY-MM-DD') + interval '1 month - 1 day')::date::text AS cutoff
    FROM public.dealer_monthly_model_sellin_snapshots
    WHERE period < $1 AND period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
    GROUP BY period
    HAVING min(cutoff_date) < (to_date(period||'-01','YYYY-MM-DD') + interval '1 month - 1 day')::date
    ORDER BY period`, [currentMonth]);
}

export async function refreshDerived({ sourceDates, pool = getAzurePool() }) {
  if (!Array.isArray(sourceDates) || !sourceDates.length ||
      sourceDates.some(d => !validDate(d)) || new Set(sourceDates).size !== sourceDates.length) {
    throw new Error('Expected distinct YYYY-MM-DD source dates');
  }
  const ordered = [...sourceDates].sort();
  const cutoff = ordered.at(-1);
  const client = await pool.connect();
  let locked = false;
  try {
    const [lock] = await sql(client, 'SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [LOCK]);
    locked = lock.ok;
    if (!locked) throw new Error('Another SALES refresh is running');
    const { rows } = await client.query(`SELECT source_date::text AS date, source_signature
      FROM public.sales_raw_refresh_runs WHERE source_date = ANY($1::date[])
      ORDER BY source_date, completed_at DESC`, [ordered]);
    const latest = new Map();
    for (const row of rows) if (!latest.has(row.date)) latest.set(row.date, row.source_signature);
    if (ordered.some(d => !latest.has(d))) throw new Error('RAW source date missing from ledger');
    const [max] = await sql(client, 'SELECT max(source_date)::text AS date FROM public.sales_raw_refresh_runs');
    if (max.date !== cutoff) throw new Error('Only the latest loaded RAW date can produce current-state derivations');
    for (const date of ordered) emit({ date, status: 'SOURCE_INCLUDED',
      signature: latest.get(date), historical_snapshot: false });
    await sql(client, `CREATE TABLE IF NOT EXISTS public.sales_derived_refresh_stages (
      source_date date NOT NULL, stage text NOT NULL, input_signature text NOT NULL,
      status text NOT NULL, result jsonb NOT NULL DEFAULT '{}'::jsonb,
      completed_at timestamptz, PRIMARY KEY(source_date,stage,input_signature))`);
    // RAW-only SALES explicitly skips RVM; synchronize lifecycle before canonical.
    // Change-only updates avoid invalidating downstream stages on an unchanged retry.
    const incrementalEnabled = process.env.SALES_CANONICAL_INCREMENTAL_ENABLED === 'true';
    const rawBeforeRvm = incrementalEnabled
      ? (await sql(client, RAW_STATE_SIGNATURE_SQL))[0]?.signature : null;
    const rvmSignature = await fingerprint(client, ['rvm_raw', 'vehiculos_raw']);
    const rvmStage = await runStage(client, cutoff, 'vehiculos_raw_rvm_sync', rvmSignature, async () => {
      const synced = await syncVehiculosFromRvm((text, values) => sql(client, text, values),
        { onlyChanged: true });
      const [dates] = await sql(client, `SELECT
        (SELECT max(fecha)::text FROM public.rvm_raw) AS latest_rvm_registration,
        (SELECT max(fecha_ingesta)::text FROM public.rvm_raw) AS latest_rvm_ingestion,
        (SELECT max(fecha_actualizacion_rvm)::text FROM public.vehiculos_raw)
          AS latest_vehicle_rvm_sync`);
      return { ...synced, ...dates };
    });
    // Current-state canonical may use a verified VIN scope; legacy/full remains the safe fallback.
    // A change in current SALES recognition must invalidate the canonical stage
    // even when all daily XLS inputs are byte-identical.
    const canonicalCodeSignature = createHash('sha256');
    for (const path of [
      '../lib/ventas/loadVentasRows.js',
      '../lib/canonical/vehiculo-salida-v01.js',
      '../lib/canonical/refresh-vehiculo-canonico-v01.js',
      '../lib/ventas/resolveVentasRecognition.js',
      '../lib/ventas/ventasContextUtils.js',
      '../lib/ventas/parseFechaFactura.js',
    ]) canonicalCodeSignature.update(readFileSync(new URL(path, import.meta.url)));
    const codeSignature = canonicalCodeSignature.digest('hex');
    const canonicalSignature = createHash('sha256')
      .update(await fingerprint(client, INPUTS))
      .update(codeSignature).update('product-alias-scope-v1').digest('hex');
    let scope = { affectedVins: null, reason: 'INCREMENTAL_DISABLED' };
    let masterSignature = null;
    let rawAfterRvm = null;
    let aliasState = null;
    let otherMasterSignature = null;
    if (incrementalEnabled) {
      masterSignature = await fingerprint(client, [
        'producto_aliases_v01','dealers_master','dealer_aliases',
        'sucursales_master','sucursal_aliases','dealer_groups',
      ]);
      aliasState = await productAliasState(client);
      otherMasterSignature = await fingerprint(client, ['dealers_master','dealer_aliases',
        'sucursales_master','sucursal_aliases','dealer_groups']);
      const rvmChanged = !rvmStage.skipped && Number(rvmStage.result?.rows_updated || 0) !== 0;
      rawAfterRvm = rvmChanged
        ? (await sql(client, RAW_STATE_SIGNATURE_SQL))[0]?.signature
        : rawBeforeRvm;
      if (!rawBeforeRvm || !rawAfterRvm) throw new Error('RAW_STATE_SIGNATURE_MISSING');
      scope = await planCanonicalScope(client, {
        masterSignature, codeSignature, currentRawSignature: rawBeforeRvm, rvmStage, aliasState, otherMasterSignature,
      });
    }
    emit({ date: cutoff, stage: 'canonical_scope', reason: scope.reason,
      affected_vin_count: scope.affectedVins?.length ?? null });
    await runStage(client, cutoff, 'vehiculo_canonico', canonicalSignature, async () => {
      const execute = (text, values) => sql(client, text, values);
      const affectedVins = scope.affectedVins;
      const preview = await refreshVehiculoCanonicoV01({ dry_run: true, execute, affectedVins });
      if (Number(preview.before.canonical_extra_before) !== 0)
        throw new Error('Canonical refresh would remove VINs');
      const result = await refreshVehiculoCanonicoV01({ dry_run: false, execute, affectedVins });
      if (Number(result.base.rows_deleted) !== 0) throw new Error('Canonical deleted VINs');
      return { rows_upserted: result.base.rows_upserted, rows_deleted: result.base.rows_deleted,
        strategy: result.strategy, affected_vin_count: affectedVins?.length ?? null,
        scope_reason: scope.reason, code_signature: codeSignature,
        master_signature: masterSignature, raw_state_signature: rawAfterRvm,
        product_alias_state: aliasState, other_master_signature: otherMasterSignature };
    });
    const rvmCanonicalSignature = createHash('sha256')
      .update(await fingerprint(client, ['rvm_raw','vehiculo_canonico','ventas_raw','vehiculos_raw','dealers_master','producto_aliases_v01','versiones_master_v01','modelos_master_v01','dealer_groups','sucursales_master']))
      .update(readFileSync(new URL('../lib/rvm/refresh-rvm-canonico.js', import.meta.url)))
      .update(readFileSync(new URL('../lib/ventas/loadVentasRows.js', import.meta.url)))
      .update(readFileSync(new URL('../lib/ventas/resolveVentasRecognition.js', import.meta.url)))
      .update(readFileSync(new URL('../lib/ventas-commercial/buildVentasCommercialContext.js', import.meta.url)))
      .update(readFileSync(new URL('../lib/ventas/commercialDateAdjustments.js', import.meta.url)))
      .update(readFileSync(new URL('../lib/ventas/ventasContextUtils.js', import.meta.url)))
      .update(readFileSync(new URL('../lib/ventas/commercialMonth.js', import.meta.url))).digest('hex');
    await runStage(client, cutoff, 'rvm_canonico', rvmCanonicalSignature,
      () => refreshRvmCanonico((text, values) => sql(client, text, values)));
    const selloutSignature = createHash('sha256').update(rvmCanonicalSignature).update(await fingerprint(client, ['vehiculo_canonico','versiones_master_v01','modelos_master_v01'])).update(readFileSync(new URL('../lib/data-floor/refreshDealerSellout.js', import.meta.url))).digest('hex');
    await runStage(client, cutoff, 'dealer_monthly_sellout_snapshots', selloutSignature,
      () => refreshDealerSellout((text, values) => sql(client, text, values)));
    const inventorySignature = createHash('sha256')
      .update(await fingerprint(client, ['vehiculo_canonico','versiones_master_v01','modelos_master_v01','marcas_master_v01','producto_aliases_v01']))
      .update(readFileSync(new URL('../lib/data-floor/inventoryCertifier.js', import.meta.url))).digest('hex');
    await runStage(client, cutoff, 'dealer_inventory_daily_snapshots', inventorySignature,
      () => publishDealerInventorySnapshot(cutoff, (text, values) => sql(client, text, values)));
    const month = cutoff.slice(0, 7);
    const incompleteSellin = await incompleteClosedSellinPeriods(client, month);
    const sellinSignature = createHash('sha256')
      .update(await fingerprint(client, [...INPUTS,'vehiculo_canonico',
        'marcas_master_v01','modelos_master_v01','versiones_master_v01']))
      .update(JSON.stringify(incompleteSellin))
      .update(process.env.SALES_COMMERCIAL_DATE_ADJUSTMENTS ?? '')
      .update(process.env.SALES_HISTORICAL_UNRESOLVED_VINS ?? '')
      .update('sellin-common-cutoff-v1').digest('hex');
    await runStage(client, cutoff, 'dealer_monthly_model_sellin_snapshots', sellinSignature, async () => {
      const repaired = [];
      for (const {period, cutoff: end} of incompleteSellin)
        repaired.push(await publishCurrentDealerSellin(period, end, pool, client));
      return {...await publishCurrentDealerSellin(month, cutoff, pool, client), repaired};
    });
    // The existing publisher already performs certified P1 reconciliation, per-bundle
    // signatures, selective rebuild and atomic publication. Never duplicate its formulas.
    const optionalFinance = (await sql(client, `SELECT to_regclass('public.finanzas_ventas') AS t`))[0].t
      ? ['finanzas_ventas','finanzas_cierre_archivos'] : [];
    const forumDataSignature = await fingerprint(client, [...FORUM_INPUTS, 'vehiculo_canonico',
      'dealer_monthly_model_sellin_snapshots', ...optionalFinance]);
    const forumSignature = createHash('sha256').update(forumDataSignature +
      await engineSignature()).digest('hex');
    await runStage(client, cutoff, 'forum_ventas_snapshot_v01', forumSignature,
      () => publishForumSnapshot());
    // Separate retryable delivery stage: P1 publication is already committed.
    const salesforceEnabled = process.env.SALESFORCE_SNAPSHOT_PUSH_ENABLED === 'true';
    if (salesforceEnabled) {
      const prepared = await prepareSalesforceSnapshot(client, month);
      await runStage(client, cutoff, 'salesforce_sales_snapshot', prepared.signature,
        () => pushSalesforceSnapshot(prepared.records));
      // New domain-neutral aggregate follows the existing, already-certified delivery.
      // Failure preserves the committed SALES/FORUM snapshots for independent retry.
      const global = await prepareCommercialSnapshots(client, month);
      await runStage(client, cutoff, 'salesforce_commercial_aggregate', global.signature,
        () => pushCommercialSnapshots(global.records));
    }
    // NV uses the existing lock, stage ledger and authoritative SALES/RVM/Forum dependencies.
    // Read Salesforce once as a separate, bounded candidate source; do not requery per NV.
    const nvStarted=Date.now();
    const sfNv=await readNvSalesforceCandidates(cutoff);
    emit({date:cutoff,stage:'nv_salesforce_candidates',status:sfNv.status,elapsed_ms:Date.now()-nvStarted});
    const [history]=await sql(client,`SELECT run_hash FROM public.nv_history_runs_v01
      WHERE source_to<=$1::date ORDER BY source_to DESC,created_at DESC LIMIT 1`,[cutoff]);
    const nvSignature=createHash('sha256').update(canonicalSignature).update(rvmCanonicalSignature)
      .update(forumDataSignature).update(forumSignature).update(await fingerprint(client,['price_episode_canonico_v01','crm_sales_vin_bridge_v01']))
      .update(history?.run_hash??'NO_HISTORY').update(sfNv.signature)
      .update(readFileSync(new URL('../lib/canonical/refresh-nota-venta-canonico-v01.js',import.meta.url)))
      .update(readFileSync(new URL('../lib/canonical/nota-venta-canonico-v01.sql',import.meta.url)))
      .update(readFileSync(new URL('../lib/canonical/nota-venta-source-v01.sql',import.meta.url)))
      .update(readFileSync(new URL('../lib/canonical/nv-salesforce-candidates.js',import.meta.url)))
      .update(readFileSync(new URL('../lib/canonical/nv-sales-recognition.js',import.meta.url))).digest('hex');
    await runStage(client, cutoff, 'nota_venta_canonica_v01', nvSignature,
      () => refreshNotaVentaCanonicoV01({cutoff,execute:(text,values)=>sql(client,text,values),
        historyRun:history?.run_hash??null,salesforce:sfNv}),{currentOnly:true});
    return { status: 'COMPLETED', source_dates: ordered, current_state_date: cutoff,
      stages: ['vehiculos_raw_rvm_sync','vehiculo_canonico','rvm_canonico','dealer_monthly_sellout_snapshots',
        'dealer_inventory_daily_snapshots','dealer_monthly_model_sellin_snapshots','forum_ventas_snapshot_v01',
        ...(salesforceEnabled ? ['salesforce_sales_snapshot','salesforce_commercial_aggregate'] : []),'nota_venta_canonica_v01'] };
  } finally {
    try { if (locked) await sql(client, 'SELECT pg_advisory_unlock(hashtext($1))', [LOCK]); }
    finally { client.release(); }
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({ args: argv, options: { dates: { type: 'string' } } });
  if (!values.dates) throw new Error('Use --dates YYYY-MM-DD[,YYYY-MM-DD]');
  const url = process.env.AZURE_DATABASE_URL;
  if (!url || new URL(url).hostname !== 'cidef-postgres-prod.postgres.database.azure.com')
    throw new Error('Production Azure PostgreSQL connection required');
  try {
    const derived = await refreshDerived({ sourceDates: values.dates.split(',') });
    // Independent mirror: previous commercial stages have committed and released
    // the SALES lock. On failure all completed work and mirror files are retained.
    const stage = 'sales_raw_mirror_v01', date = derived.current_state_date;
    const started = Date.now();
    emit({ date, stage, status: 'RUNNING' });
    try {
      const result = await refreshIncrementalSalesRawMirror({ pool: getAzurePool(),
        log: entry => emit({ date, stage, ...entry }) });
      emit({ date, stage, status: result.pending ? 'COMPLETED' : 'SKIPPED',
        elapsed_ms: Date.now()-started, result });
      return { ...derived, stages: [...derived.stages, stage], mirror: result };
    } catch (error) {
      // Do not propagate provider or PostgreSQL error details containing PII.
      const safe = [error?.code,error?.message].find(x => typeof x === 'string' && /^[A-Z0-9_]{1,80}$/.test(x)) || 'MIRROR_REFRESH_FAILED';
      emit({ date, stage, status: 'FAILED', code: safe });
      throw new Error('SALES_RAW_MIRROR_FAILED: ' + safe);
    }
  } finally { await closeAzurePool(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(error => { emit({ status: 'FAILED', ...derivedErrorDiagnostic(error) }); process.exitCode = 1; });
