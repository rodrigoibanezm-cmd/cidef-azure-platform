import { readFileSync } from 'node:fs';
import { validDate } from '../../src/loaders/sales/source-io.js';
const SQL=readFileSync(new URL('./nota-venta-canonico-v01.sql',import.meta.url),'utf8');
const table='public.nota_venta_canonica_v01';
const cols=['nv_id','nota_de_venta','fecha_creacion_origen','fecha_creacion','sucursal_id','persona_id','identity_status',
  'esta_autorizada','pendiente_entrega','abono_observado','abono_total','abono_status','vin_count','recognized_vins','invoice_status',
  'primera_observacion','primera_autorizacion_observada','primer_abono_observado','forum_cutoff','forum_candidate_count',
  'salesforce_source_status','salesforce_coverage_from','salesforce_candidate_count','facts','source_date','observed_in_raw'];
const firsts=['primera_observacion','primera_autorizacion_observada','primer_abono_observado'];
const earliest=c=>`least(${table}.${c},excluded.${c})`;
const assignments=cols.slice(1).map(c=>`${c}=${firsts.includes(c)?earliest(c):'excluded.'+c}`).join(',');
const changed=cols.slice(1).map(c=>`${table}.${c} IS DISTINCT FROM ${firsts.includes(c)?earliest(c):'excluded.'+c}`).join(' OR ');

// The caller owns the transaction and the existing SALES advisory lock/ledger.
// No PII is materialized in this public schema: no customer names, RUT, contact fields or Salesforce source rows.
export async function refreshNotaVentaCanonicoV01({cutoff,execute,historyRun=null,salesforce}) {
  if(!validDate(cutoff)||typeof execute!=='function'||!salesforce||!validDate(salesforce.from)||!Array.isArray(salesforce.rows))
    throw Error('NV_INVALID_REFRESH_INPUT');
  const [integrity]=await execute(`SELECT count(*)::int AS row_count,
    count(*) FILTER(WHERE nota_de_venta IS NULL OR btrim(nota_de_venta)!~'^[0-9]+$'
      OR fecha_creacion_nv IS NULL OR CASE WHEN btrim(fecha_creacion_nv)~'^[0-9]+(\\.[0-9]+)?$'
        THEN (btrim(fecha_creacion_nv)::numeric NOT BETWEEN 1 AND 100000 OR floor(btrim(fecha_creacion_nv)::numeric)>($1::date-date '1899-12-30')) ELSE true END)::int AS invalid
    FROM public.notas_venta_raw`,[cutoff]);
  if(!integrity.row_count||integrity.invalid) throw Error('NV_SOURCE_IDENTITY_INVALID');
  const [expected]=await execute(`SELECT count(*)::int AS notes FROM (SELECT DISTINCT
    btrim(nota_de_venta)::numeric,trim_scale(btrim(fecha_creacion_nv)::numeric) FROM public.notas_venta_raw) x`);
  await execute(`CREATE TABLE IF NOT EXISTS ${table} (
    nv_id text PRIMARY KEY,nota_de_venta text NOT NULL,fecha_creacion_origen numeric NOT NULL,fecha_creacion date NOT NULL,
    sucursal_id bigint,persona_id bigint,identity_status text NOT NULL,esta_autorizada boolean,pendiente_entrega boolean,
    abono_observado boolean NOT NULL,abono_total numeric,abono_status text NOT NULL,
    vin_count integer NOT NULL,recognized_vins integer NOT NULL CHECK(recognized_vins BETWEEN 0 AND vin_count),
    invoice_status text NOT NULL,primera_observacion date NOT NULL,primera_autorizacion_observada date,primer_abono_observado date,
    forum_cutoff date,forum_candidate_count integer NOT NULL,salesforce_source_status text NOT NULL,salesforce_coverage_from date,
    salesforce_candidate_count integer NOT NULL,facts jsonb NOT NULL,source_date date NOT NULL,observed_in_raw boolean NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),UNIQUE(nota_de_venta,fecha_creacion_origen))`);
  await execute(`REVOKE ALL ON ${table} FROM PUBLIC`);
  await execute(`CREATE INDEX IF NOT EXISTS nota_venta_canonica_v01_current_idx ON ${table}(observed_in_raw,sucursal_id,fecha_creacion)`);
  // Salesforce query records have minimal fields and exist only in a transaction-local table.
  await execute(`CREATE TEMP TABLE nv_sf_candidate_source (id text,name text,company text,rut text,company_rut text,
    opportunity_id text,created_at timestamptz,origin text,lead_status text) ON COMMIT DROP`);
  if(salesforce.status==='COMPLETE_VISIBLE_LEADS'&&salesforce.rows.length)
    await execute(`INSERT INTO nv_sf_candidate_source SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(
      id text,name text,company text,rut text,company_rut text,opportunity_id text,created_at timestamptz,origin text,lead_status text)`,
      [JSON.stringify(salesforce.rows)]);
  await execute(SQL,[cutoff,historyRun,salesforce.status,salesforce.from]);
  const [coverage]=await execute(`SELECT count(*)::int AS notes,count(DISTINCT nv_id)::int AS unique_notes,
    count(*) FILTER(WHERE identity_status<>'RESOLVED')::int AS identity_review,
    count(*) FILTER(WHERE sucursal_id IS NULL)::int AS unresolved_store,
    count(*) FILTER(WHERE persona_id IS NULL)::int AS unresolved_seller,
    count(*) FILTER(WHERE abono_status='PARTIAL')::int AS partial_abono,
    count(*) FILTER(WHERE forum_candidate_count>0)::int AS forum_candidates,
    count(*) FILTER(WHERE salesforce_candidate_count>0)::int AS salesforce_candidates,
    max(forum_cutoff)::text AS forum_cutoff FROM nv_candidate_v01`);
  if(coverage.notes!==expected.notes || coverage.unique_notes!==expected.notes || !coverage.notes)
    throw Error('NV_CANONICAL_CARDINALITY_MISMATCH');
  await execute(`INSERT INTO ${table} (${cols.join(',')}) SELECT ${cols.join(',')} FROM nv_candidate_v01
    ON CONFLICT(nv_id) DO UPDATE SET ${assignments},updated_at=now() WHERE ${changed}`);
  // A note absent from the current source is not proven cancelled. Retain its previous
  // observed facts and explicitly remove it from the currently observed population.
  await execute(`UPDATE ${table} n SET observed_in_raw=false,updated_at=now()
    WHERE n.observed_in_raw AND NOT EXISTS(SELECT 1 FROM nv_candidate_v01 s WHERE s.nv_id=n.nv_id)`);
  const [published]=await execute(`SELECT count(*)::int AS notes FROM ${table} WHERE observed_in_raw`);
  if(published.notes!==expected.notes) throw Error('NV_CANONICAL_PUBLISHED_MISMATCH');
  return {authority:'DERIVED_CURRENT_STATE_PENDING_P1_VALIDATION',source_date:cutoff,raw_rows:integrity.row_count,
    ...coverage,salesforce_status:salesforce.status,salesforce_coverage_from:salesforce.from,
    history_run:historyRun??null,external_link_authority:'CANDIDATE_ONLY'};
}
