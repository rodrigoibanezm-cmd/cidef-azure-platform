import { refreshDealerSellout } from '../../../lib/data-floor/refreshDealerSellout.js';
import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { getAzurePool } from '../../../lib/azure-postgres.js';
import { refreshVehiculoCanonicoV01 } from '../../../lib/canonical/refresh-vehiculo-canonico-v01.js';
import { fetchSales, observeSales } from '../../../lib/data-floor/salesCertifier.js';
import { prepareSalesInput } from '../../../lib/data-floor/sales/preparation.js';
import { run as vehicles } from './import-vehiculos.js';
import { run as sales } from './import-estadisticas-venta.js';
import { run as salesNotes } from './import-notas-venta.js';
import { run as creditNotes } from './import-notas-credito.js';
import { queryDb } from './db.js';
import { readSalesDateAdjustments, salesDateAdjustmentSignature } from './commercial-date-adjustments.js';
import { createContainer, inspectDay, inspectIntraday, validDate, withSourceContext, SOURCE_PREFIXES } from './source-io.js';

const TABLES = ['vehiculos_raw', 'ventas_raw', 'notas_venta_raw', 'notas_credito_raw'];
const LOADERS = [vehicles, sales, salesNotes, creditNotes];
// Also coordinates with the existing legacy Azure RAW synchronization.
const LOCK_NAME = 'cidef_ventas_raw_neon_azure_sync';

export function normalizeDates(dates) {
  if (!Array.isArray(dates) || !dates.length || dates.some(d => !validDate(d))) {
    throw new Error('At least one explicit YYYY-MM-DD source date is required');
  }
  if (new Set(dates).size !== dates.length) throw new Error('Duplicate SALES dates');
  return [...dates].sort();
}

export function sourceSignature(files, dateAdjustmentSignature) {
  const source = files.map(f => [f.Key, f.ETag, f.size]);
  return createHash('sha256').update(JSON.stringify(dateAdjustmentSignature ? [source, dateAdjustmentSignature] : source)).digest('hex');
}

function loaderDateSignature(loaders) {
  return loaders[1] === sales ? salesDateAdjustmentSignature(readSalesDateAdjustments()) : undefined;
}

export async function refreshDay({ client, container, date, loaders = LOADERS,
  refreshCanonical = refreshVehiculoCanonicoV01, runId = randomUUID() }) {
  const files = await inspectDay(container, date);
  const signature = sourceSignature(files, loaderDateSignature(loaders));
  const startedAt = Date.now();
  let stage = 'begin_transaction';
  await client.query('BEGIN');
  try {
    return await withSourceContext({ client, container, date, files }, async () => {
      await queryDb(`CREATE TABLE IF NOT EXISTS public.sales_refresh_runs (
        source_date date NOT NULL, source_signature text NOT NULL, run_id uuid NOT NULL,
        sources jsonb NOT NULL, result jsonb NOT NULL, vin_changes jsonb NOT NULL,
        completed_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (source_date, source_signature)
      )`);
      const previous = await queryDb(`SELECT result FROM public.sales_refresh_runs
        WHERE source_date=$1::date AND source_signature=$2`, [date, signature]);
      if (previous.length) {
        await client.query('COMMIT');
        return { date, runId, signature, status: 'ALREADY_LOADED', previous: previous[0].result };
      }
      const [latest] = await queryDb("SELECT max(source_date)::text AS date FROM public.sales_refresh_runs");
      if (latest.date && date < latest.date) {
        throw new Error('Historical replacement blocked: process corrections separately before ' + latest.date);
      }
      await queryDb('LOCK TABLE public.vehiculos_raw, public.ventas_raw, public.notas_venta_raw, public.notas_credito_raw, public.vehiculo_canonico IN SHARE ROW EXCLUSIVE MODE');
      await queryDb(`CREATE TEMP TABLE sales_canonical_before ON COMMIT DROP AS
        SELECT vin, to_jsonb(v) AS payload FROM public.vehiculo_canonico v`);
      const sources = {};
      for (let index = 0; index < LOADERS.length; index++) {
        stage = 'load_' + TABLES[index];
        sources[TABLES[index]] = await loaders[index]();
      }
      // Existing canonical SQL and recognition/resolution rules, on this same transaction.
      stage = 'canonical_preview';
      const preview = await refreshCanonical({ dry_run: true, execute: queryDb });
      assert.equal(Number(preview.before.canonical_extra_before), 0, 'Refresh would delete canonical VINs; blocked');
      stage = 'canonical_refresh';
      const canonical = await refreshCanonical({ dry_run: false, execute: queryDb });
      assert.equal(Number(canonical.base.rows_deleted), 0, 'Canonical refresh deleted records');
      const result = { engine: 'refresh_sales_sources_v01', version: 'azure-1', date, runId,
        signature, status: 'LOADED', strategy: 'FOUR_SOURCE_REFRESH_THEN_CANONICALIZE',
        sources, canonical, elapsedMs: Date.now() - startedAt };
      stage = 'refresh_dealer_sellout';
      const sellout = await refreshDealerSellout(queryDb);
      result.sellout = sellout;
      stage = 'save_sales_history';
      const [history] = await queryDb(`WITH changes AS (
        SELECT coalesce(b.vin, a.vin) AS vin, b.payload AS before, to_jsonb(a) AS after
        FROM sales_canonical_before b FULL JOIN public.vehiculo_canonico a USING(vin)
        WHERE (b.payload - 'canonicalized_at') IS DISTINCT FROM (to_jsonb(a) - 'canonicalized_at')
      ), inserted AS (
        INSERT INTO public.sales_refresh_runs (source_date, source_signature, run_id, sources, result, vin_changes)
        SELECT $1::date, $2, $3::uuid, $4::jsonb, $5::jsonb,
          coalesce(jsonb_agg(to_jsonb(changes) ORDER BY vin), '[]'::jsonb) FROM changes
        RETURNING jsonb_array_length(vin_changes) AS changed_vins
      ) SELECT changed_vins FROM inserted`,
      [date, signature, runId, JSON.stringify(files), JSON.stringify(result)]);
      stage = 'commit';
      await client.query('COMMIT');
      return { ...result, changedVins: history.changed_vins };
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw Object.assign(error, { salesStage: stage });
  }
}


// Raw row signatures, grouped by VIN; unkeyed changes trigger full fallback.
export const RAW_VIN_SIGNATURE_SQL = `
 SELECT source, vin, md5(string_agg(row_hash, '' ORDER BY row_hash)) AS signature FROM (
 SELECT 'vehiculos_raw'::text source, coalesce(upper(btrim(vin_chasis)),'') vin, md5(to_jsonb(v)::text) row_hash FROM public.vehiculos_raw v
 UNION ALL SELECT 'ventas_raw', coalesce(upper(btrim(nro_vin_chasis)),''), md5(to_jsonb(v)::text) FROM public.ventas_raw v
 UNION ALL SELECT 'notas_venta_raw', coalesce(upper(btrim(chasis)),''), md5(to_jsonb(n)::text) FROM public.notas_venta_raw n
 UNION ALL SELECT 'notas_credito_raw', ''::text, md5(to_jsonb(n)::text) FROM public.notas_credito_raw n
 ) raw_rows GROUP BY source, vin
`;
export const RAW_STATE_SIGNATURE_SQL = `
 WITH current_state AS (${RAW_VIN_SIGNATURE_SQL})
 SELECT md5(coalesce(string_agg(source||':'||vin||':'||signature, '' ORDER BY source,vin),'')) signature
 FROM current_state
`;
export async function captureRawVinDelta(execute = queryDb) {
 const [delta] = await execute(`
 WITH current_state AS (${RAW_VIN_SIGNATURE_SQL}),
 changed AS (SELECT coalesce(b.vin,c.vin) vin FROM sales_raw_vin_before b
 FULL JOIN current_state c ON b.source=c.source AND b.vin=c.vin
 WHERE b.signature IS DISTINCT FROM c.signature)
 SELECT coalesce(array_agg(DISTINCT vin) FILTER (WHERE length(vin)=17 AND vin ~ '^[A-HJ-NPR-Z0-9]{17}$'), ARRAY[]::text[]) changed_vins,
 coalesce(bool_or(length(vin)<>17 OR vin !~ '^[A-HJ-NPR-Z0-9]{17}$'),false) requires_full,
 (SELECT md5(coalesce(string_agg(source||':'||vin||':'||signature, '' ORDER BY source,vin),'')) FROM current_state) raw_state_signature,
 (SELECT md5(coalesce(string_agg(source||':'||vin||':'||signature, '' ORDER BY source,vin),'')) FROM sales_raw_vin_before) raw_before_signature
 FROM changed`);
 if (!delta || !Array.isArray(delta.changed_vins) || !delta.raw_state_signature || !delta.raw_before_signature) throw new Error('RAW VIN delta calculation failed');
 return { changedVins: delta.changed_vins, requiresFull: delta.requires_full === true,
   rawStateSignature: delta.raw_state_signature,
   rawBeforeSignature: delta.raw_before_signature };
}
// RAW-only mode deliberately has independent idempotence from full SALES refresh.
export async function refreshRawDay({ client, container, date, loaders = LOADERS, runId, intraday=false, notesOnly=false }) {
  const selected=notesOnly ? {files:await inspectNotes(container,date),sequence:null}
    : intraday?await inspectIntraday(container,date):{files:await inspectDay(container,date),sequence:null};
  const {files,sequence}=selected;
  const signature = notesOnly ? createHash('sha256').update('NV_BACKFILL:'+sourceSignature(files)).digest('hex') : sourceSignature(files, loaderDateSignature(loaders));
  const startedAt = Date.now();
  let stage = 'begin_transaction';
  await client.query('BEGIN');
  try {
    return await withSourceContext({ client, container, date, files }, async () => {
      await queryDb(`CREATE TABLE IF NOT EXISTS public.sales_raw_refresh_runs (
        source_date date NOT NULL, source_signature text NOT NULL, run_id uuid NOT NULL,
        sources jsonb NOT NULL, result jsonb NOT NULL,
        completed_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (source_date, source_signature)
      )`);
      const previous = await queryDb(`SELECT result FROM public.sales_raw_refresh_runs
        WHERE source_date=$1::date AND source_signature=$2`, [date, signature]);
      if (previous.length) {
        await client.query('COMMIT');
        return { date, runId, signature, status: 'ALREADY_LOADED', previous: previous[0].result };
      }
      const [latest] = await queryDb('SELECT max(source_date)::text AS date FROM public.sales_raw_refresh_runs');
      if (notesOnly && (!latest.date || date >= latest.date)) throw Error('NV backfill source must precede latest RAW date');
      if (!notesOnly && latest.date && date < latest.date) {
        throw new Error('Historical RAW replacement blocked: ' + date + ' before ' + latest.date);
      }
      if(intraday){
        const [prior]=await queryDb("SELECT max((result->>'intraday_sequence')::bigint) AS sequence FROM public.sales_raw_refresh_runs WHERE source_date=$1::date",[date]);
        if(Number(prior?.sequence||0)>sequence)throw Error('Older intraday pair blocked');
      }
      stage = 'load_raw';
      await queryDb('LOCK TABLE public.vehiculos_raw, public.ventas_raw, public.notas_venta_raw, public.notas_credito_raw IN SHARE ROW EXCLUSIVE MODE');
      await queryDb(`CREATE TEMP TABLE sales_raw_vin_before ON COMMIT DROP AS ${RAW_VIN_SIGNATURE_SQL}`);
      const sources = {};
      for (const index of notesOnly?[2]:intraday?[1,2]:[0,1,2,3]) {
        stage = 'load_' + TABLES[index];
        sources[TABLES[index]] = await loaders[index](notesOnly ? {historical:true} : index === 0 ? { skipRvmSync: true } : undefined);
      }
      const rawDelta = await captureRawVinDelta(queryDb);
      const result = { engine: 'refresh_sales_raw_v01', date, runId, signature,
        status: 'LOADED', ...(notesOnly?{notes_only:true}:{}), ...(intraday?{intraday_sequence:sequence}:{}), sources, rawDelta, elapsedMs: Date.now() - startedAt };
      stage = 'save_raw_history';
      await queryDb(`INSERT INTO public.sales_raw_refresh_runs
        (source_date, source_signature, run_id, sources, result)
        VALUES ($1::date,$2,$3::uuid,$4::jsonb,$5::jsonb)`,
      [date, signature, runId, JSON.stringify(files), JSON.stringify(result)]);
      stage = 'commit';
      await client.query('COMMIT');
      return result;
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw Object.assign(error, { salesStage: stage });
  }
}

export async function runSalesRawRefresh({ dates, container, pool, log = () => {}, loaders, intraday=false, notesOnly=false } = {}) {
  const ordered = normalizeDates(dates);
  if(notesOnly && (intraday || ordered.length!==1))throw Error('NV recovery requires one date and no intraday');
  if(intraday&&ordered.length!==1)throw Error('Intraday requires one explicit date');
  container ||= createContainer();
  if (!pool) {
    const connection = process.env.AZURE_DATABASE_URL;
    if (!connection || !new URL(connection).hostname.endsWith('.postgres.database.azure.com')) {
      throw new Error('AZURE_DATABASE_URL must point to PostgreSQL Azure; no database fallback');
    }
    pool = getAzurePool();
  }
  const client = await pool.connect();
  const runId = randomUUID();
  let locked = false;
  const results = [];
  try {
    const lock = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [LOCK_NAME]);
    locked = lock.rows[0].locked;
    if (!locked) throw new Error('Another SALES refresh/synchronization is running');
    for (const date of ordered) {
      log({ runId, date, status: 'RUNNING', mode: 'RAW_ONLY' });
      try {
        const result = await refreshRawDay({ client, container, date, loaders, runId, intraday, notesOnly });
        results.push(result);
        log(result);
      } catch (error) {
        log({ runId, date, status: 'FAILED', stage: error.salesStage, mode: 'RAW_ONLY' });
        throw Object.assign(error, { sourceDate: date, completedDates: results.map(r => r.date) });
      }
    }
    return results;
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_NAME]);
      client.release();
    } catch (error) { client.release(error); }
  }
}

// One recognition cutoff for the existing published history; replace only changed months.
export async function publishCurrentDealerSellin(period, cutoff, pool, transactionClient = null) {
  const client = transactionClient || await pool.connect();
  try {
    if (!transactionClient) await client.query('BEGIN');
    const {rows: existing} = await client.query(`SELECT period, dealer_group_id, brand_id,
      model_id, vin_sales, cutoff_date::text AS cutoff_date
      FROM dealer_monthly_model_sellin_snapshots ORDER BY period`);
    // A historical retry must not roll back a more recent publication.
    if (existing.some(row => row.cutoff_date > cutoff)) {
      if (!transactionClient) await client.query('COMMIT');
      return {period,status:'SKIPPED',reason:'NEWER_SELLIN_CUTOFF_EXISTS'};
    }
    const firstPeriod = existing[0]?.period ?? period;
    const filters = { commercial_universe: 'DEALERS', sales_source: 'SALES',
      date_from: firstPeriod + '-01', date_to: cutoff };
    const preparation = await prepareSalesInput();
    const evidence = await observeSales({ measure: 'VIN_SALES', filters }, preparation);
    const fetched = await fetchSales({
      filters, fields: ['sale_date', 'dealer_group_id', 'brand_id', 'model_id', 'quantity'],
    }, preparation);
    if (evidence.status !== 'CERTIFIED' || evidence.authority !== 'P1_CERTIFIED' ||
        !evidence.evidence_id || !fetched.quality?.validation?.valid ||
        fetched.rows.reduce((sum, row) => sum + Number(row.quantity), 0) !== evidence.payload.value) {
      throw new Error('P1_SALES_NOT_RECONCILED: ' + period);
    }
    const previous = new Map(), next = new Map(), periodCutoffs = new Map();
    for (const row of existing) {
      if (!previous.has(row.period)) previous.set(row.period, new Map());
      previous.get(row.period).set([row.dealer_group_id,row.brand_id,row.model_id].join('|'), Number(row.vin_sales));
      if (!periodCutoffs.has(row.period)) periodCutoffs.set(row.period, new Set());
      periodCutoffs.get(row.period).add(row.cutoff_date);
    }
    let unresolvedModels = 0;
    for (const sale of fetched.rows) {
      const salePeriod = String(sale.sale_date).slice(0, 7);
      const dealer = sale.dealer_group_id == null ? 0 : Number(sale.dealer_group_id);
      const brand = Number(sale.brand_id);
      const model = sale.model_id == null ? 0 : Number(sale.model_id);
      const quantity = Number(sale.quantity);
      if (salePeriod < firstPeriod || salePeriod > period || !Number.isSafeInteger(dealer) ||
          !Number.isSafeInteger(brand) || brand <= 0 ||
          !Number.isSafeInteger(model) || model < 0 || !Number.isSafeInteger(quantity)) {
        throw new Error('INVALID_SELLIN_DIMENSIONS: ' + salePeriod);
      }
      if (model === 0 && salePeriod === period) unresolvedModels += Number(sale.quantity);
      if (!next.has(salePeriod)) next.set(salePeriod, new Map());
      const groups = next.get(salePeriod);
      const key = [dealer, brand, model].join('|');
      groups.set(key, (groups.get(key) || 0) + quantity);
    }
    const changed = [];
    const periods = [...new Set([...previous.keys(), ...next.keys(), period])].sort();
    for (const month of periods) {
      const before = previous.get(month) ?? new Map();
      const groups = next.get(month) ?? new Map();
      const [year, monthNumber] = month.split('-').map(Number);
      const end = month === period ? cutoff :
        new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
      const dates = periodCutoffs.get(month);
      if (before.size === groups.size && [...groups].every(([key,value]) => before.get(key) === value) &&
          (!groups.size || (dates?.size === 1 && dates.has(end)))) continue;
      await client.query('DELETE FROM dealer_monthly_model_sellin_snapshots WHERE period=$1', [month]);
      for (const [key, units] of groups) {
        const [dealer, brand, model] = key.split('|').map(Number);
        await client.query(`INSERT INTO dealer_monthly_model_sellin_snapshots
          (period, dealer_group_id, brand_id, model_id, vin_sales, cutoff_date, sales_evidence_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [month, dealer, brand, model, units, end, evidence.evidence_id]);
      }
      changed.push({period:month,units:[...groups.values()].reduce((a,b)=>a+b,0)});
    }
    const current = next.get(period) ?? new Map();
    const {rows:[check]} = await client.query(`SELECT coalesce(sum(vin_sales),0)::text AS units
      FROM dealer_monthly_model_sellin_snapshots WHERE period BETWEEN $1 AND $2`,[firstPeriod,period]);
    if (Number(check.units) !== evidence.payload.value) throw new Error('SELLIN_PERSISTENCE_NOT_RECONCILED');
    if (!transactionClient) await client.query('COMMIT');
    return { period, status: 'UPDATED', units: [...current.values()].reduce((a,b)=>a+b,0),
      rows: current.size, unresolved_model_vin: unresolvedModels,
      recognition_cutoff:cutoff, history_from:firstPeriod, history_units:evidence.payload.value,
      sales_evidence_id:evidence.evidence_id, changed_periods:changed };
  } catch (error) { if (!transactionClient) await client.query('ROLLBACK'); throw error; }
  finally { if (!transactionClient) client.release(); }
}

export async function runSalesRefresh({ dates, container, pool, log = () => {},
  loaders, refreshCanonical } = {}) {
  const ordered = normalizeDates(dates);
  container ||= createContainer();
  if (!pool) {
    const connection = process.env.AZURE_DATABASE_URL;
    if (!connection || !new URL(connection).hostname.endsWith('.postgres.database.azure.com')) {
      throw new Error('AZURE_DATABASE_URL must point to PostgreSQL Azure; no database fallback');
    }
    pool = getAzurePool();
  }
  const client = await pool.connect();
  let locked = false;
  const results = [];
  const runId = randomUUID();
  try {
    const lock = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [LOCK_NAME]);
    locked = lock.rows[0].locked;
    if (!locked) throw new Error('Another SALES refresh/synchronization is running');
    for (const date of ordered) {
      log({ runId, date, status: 'RUNNING' });
      try {
        const result = await refreshDay({ client, container, date, loaders, refreshCanonical, runId });
        // SALES already refreshed the canonical (sell-out); publish open-month sell-in separately.
        const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Santiago', year: 'numeric', month: 'numeric' }).formatToParts(new Date());
        const currentMonth = parts.find(p => p.type === 'year').value + '-' + parts.find(p => p.type === 'month').value.padStart(2, '0');
        const dealerSnapshot = date.slice(0, 7) === currentMonth
          ? await publishCurrentDealerSellin(currentMonth, date, pool) : null;
        const completed = { ...result, ...(dealerSnapshot ? { dealerSnapshot } : {}) };
        results.push(completed);
        log(completed);
      } catch (error) {
        log({ runId, date, status: 'FAILED', completedDates: results.map(r => r.date) });
        throw Object.assign(error, { sourceDate: date, completedDates: results.map(r => r.date) });
      }
    }
    return results;
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_NAME]);
      client.release();
    } catch (error) {
      // Never put a connection that may still own a session lock back into the pool.
      client.release(error);
    }
  }
}

// Exact NV object, without requiring the other three historical workbooks.
async function inspectNotes(container,date) {
  if(!validDate(date)) throw Error('Invalid NV source date');
  const prefix=SOURCE_PREFIXES[2];
  for(const suffix of [date.replaceAll('-','_'),date.replaceAll('-','')]) {
    const Key=prefix+suffix+'.xlsx';
    try {
      const p=await container.getBlobClient(Key).getProperties();
      if(!p.etag||!p.contentLength)throw Error('Empty NV source');
      return [{Key,ETag:p.etag,LastModified:p.lastModified,size:p.contentLength,prefix}];
    } catch(e) {if(e.statusCode!==404)throw e;}
  }
  throw Error('NV source not found for '+date);
}
