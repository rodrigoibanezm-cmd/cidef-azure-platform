import { readFileSync } from 'node:fs';
import { prepareNvSalesRecognition } from './nv-sales-recognition.js';
import { validDate } from '../../src/loaders/sales/source-io.js';
const INPUT_SQL=readFileSync(new URL('./nota-venta-source-v01.sql',import.meta.url),'utf8');
const SQL=readFileSync(new URL('./nota-venta-canonico-v01.sql',import.meta.url),'utf8');
const PREVIEW_DIAGNOSTICS_SQL=readFileSync(new URL('./nv-preview-impact.sql',import.meta.url),'utf8');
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
export async function refreshNotaVentaCanonicoV01({cutoff,execute,historyRun=null,salesforce,previewOnly=false,emit=event=>console.log(JSON.stringify(event))}) {
  if(typeof previewOnly!=='boolean'||!validDate(cutoff)||typeof execute!=='function'||!salesforce||!validDate(salesforce.from)||!Array.isArray(salesforce.rows))
    throw Error('NV_INVALID_REFRESH_INPUT');

  // Bound each SQL phase independently; never spend ten minutes on one pathological plan.
  await execute("SET LOCAL statement_timeout='45s'");
  await execute("SET LOCAL jit=off");
  const phase=async(name,work)=>{
    const started=Date.now();
    emit({stage:'NV_CANONICAL_TIMING',phase:name,status:'RUNNING'});
    try { const result=await work(); emit({stage:'NV_CANONICAL_TIMING',phase:name,status:'COMPLETED',elapsed_ms:Date.now()-started}); return result; }
    catch(error){error.message='NV_PHASE_'+name+': '+error.message;throw error;}
  };
  const [integrity]=await execute(`SELECT count(*)::int AS row_count,
    count(*) FILTER(WHERE nota_de_venta IS NULL OR btrim(nota_de_venta)!~'^[0-9]+$'
      OR fecha_creacion_nv IS NULL OR CASE WHEN btrim(fecha_creacion_nv)~'^[0-9]+(\\.[0-9]+)?$'
        THEN (btrim(fecha_creacion_nv)::numeric NOT BETWEEN 1 AND 100000 OR floor(btrim(fecha_creacion_nv)::numeric)>($1::date-date '1899-12-30')) ELSE true END)::int AS invalid
    FROM public.notas_venta_raw`,[cutoff]);
  if(!integrity.row_count||integrity.invalid) throw Error('NV_SOURCE_IDENTITY_INVALID');
  const [expected]=await execute(`SELECT count(*)::int AS notes FROM (SELECT DISTINCT
    btrim(nota_de_venta)::numeric,trim_scale(btrim(fecha_creacion_nv)::numeric) FROM public.notas_venta_raw) x`);
  if(!previewOnly){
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
  }
  // Salesforce query records have minimal fields and exist only in a transaction-local table.
  await execute(`CREATE TEMP TABLE nv_sf_candidate_source (id text,name text,company text,rut text,company_rut text,
    opportunity_id text,created_at timestamptz,origin text,lead_status text) ON COMMIT DROP`);
  if(salesforce.status==='COMPLETE_VISIBLE_LEADS'&&salesforce.rows.length)
    await execute(`INSERT INTO nv_sf_candidate_source SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(
      id text,name text,company text,rut text,company_rut text,opportunity_id text,created_at timestamptz,origin text,lead_status text)`,
      [JSON.stringify(salesforce.rows)]);
  // Materialize normalized keys and provide PostgreSQL actual row counts before joins.
  await phase('nv_source',async()=>{
    await execute(INPUT_SQL);
    await execute('CREATE INDEX ON nv_input_v01(nv_id)');
    await execute('CREATE INDEX ON nv_input_v01(customer,customer_name)');
    await execute('ANALYZE nv_input_v01');
  });
  await phase('history_keys',async()=>{
    // Expand each historical event once, before joining to current NV identities.
    await execute(`CREATE TEMP TABLE nv_history_roll ON COMMIT DROP AS
      WITH extracted AS MATERIALIZED (
       SELECT e.nv,e.source_date,
         CASE WHEN r->>'fecha_creacion_nv'~'^[0-9]+(\\.[0-9]+)?$' THEN (r->>'fecha_creacion_nv')::numeric END AS creation_serial,
         upper(r->>'esta_autorizado')='TRUE' AS authorized,
         r->>'numero_recibo'~'^[0-9]+$' AND CASE WHEN r->>'importe'~'^[0-9]+(\\.[0-9]+)?$'
          THEN (r->>'importe')::numeric>0 ELSE false END AS paid
       FROM public.nv_history_events_v01 e CROSS JOIN LATERAL jsonb_array_elements(
         CASE WHEN jsonb_typeof(e.payload->'rows')='array' THEN e.payload->'rows' ELSE '[]'::jsonb END) r
       WHERE e.run_hash=$2 AND e.source_date<=$1::date AND e.event IN ('FIRST_OBSERVED','STATE_CHANGED','REAPPEARED')
      )
      SELECT nv,creation_serial,min(source_date) AS seen,
       min(source_date) FILTER(WHERE authorized) AS authorized_seen,min(source_date) FILTER(WHERE paid) AS paid_seen
      FROM extracted WHERE CASE WHEN creation_serial BETWEEN 1 AND 100000
       THEN source_date>=date '1899-12-30'+floor(creation_serial)::int ELSE false END
      GROUP BY nv,creation_serial`,[cutoff,historyRun]);
    await execute('CREATE UNIQUE INDEX ON nv_history_roll(nv,creation_serial)');
    await execute('ANALYZE nv_history_roll');
  });
  await phase('external_keys',async()=>{
    await execute(`CREATE TEMP TABLE nv_sf_identity ON COMMIT DROP AS
      WITH keys AS (
       SELECT id,opportunity_id,(created_at AT TIME ZONE 'America/Santiago')::date AS created_date,origin,lead_status,
        left(regexp_replace(coalesce(rut,''),'[^0-9Kk]','','g'),-1) AS customer,upper(btrim(name)) AS customer_name
       FROM nv_sf_candidate_source
       UNION
       SELECT id,opportunity_id,(created_at AT TIME ZONE 'America/Santiago')::date,origin,lead_status,
        left(regexp_replace(coalesce(company_rut,''),'[^0-9Kk]','','g'),-1),upper(btrim(company))
       FROM nv_sf_candidate_source
      ) SELECT * FROM keys WHERE customer<>'' AND customer_name<>'' AND created_date BETWEEN $1::date AND $2::date`,
      [salesforce.from,cutoff]);
    await execute('CREATE INDEX ON nv_sf_identity(customer,customer_name)');
    await execute('ANALYZE nv_sf_identity');
    await execute(`CREATE TEMP TABLE nv_forum_identity ON COMMIT DROP AS
      WITH fm AS (SELECT upper(btrim(valor_raw)) label,min(sucursal_id) store_id FROM public.sucursal_aliases
        WHERE fuente='forum_raw' AND validated GROUP BY 1 HAVING count(DISTINCT sucursal_id)=1),
      forum_alias AS (SELECT upper(btrim(valor_raw)) label,CASE WHEN count(DISTINCT modelo_id)=1 THEN min(modelo_id) END model_id FROM public.producto_aliases_v01
        WHERE fuente='forum_funnel' AND nivel='MODELO' AND estado='RESUELTO' AND modelo_id IS NOT NULL
        GROUP BY 1),
      master_model AS (SELECT upper(btrim(nombre_canonico)) label,min(modelo_id) model_id FROM public.modelos_master_v01
        GROUP BY 1 HAVING count(DISTINCT modelo_id)=1)
      SELECT DISTINCT f.numero_operacion::text forum_operation_id,f.snapshot_date,f.source_type,f.tipo_proceso,
        f.fecha_cotizacion::date,f.fecha_precurse::date,f.fecha_curse::date,f.monto_financiado,
        left(regexp_replace(f.rut,'[^0-9Kk]','','g'),-1) customer,upper(btrim(f.nombre_completo)) customer_name,
        upper(btrim(f.sucursal)) store_raw,fm.store_id,upper(btrim(f.modelo_vehiculo)) model,upper(btrim(f.version_vehiculo)) version,
        CASE WHEN fa.label IS NOT NULL THEN fa.model_id ELSE mm.model_id END model_id
      FROM public.forum_funnel_raw f LEFT JOIN fm ON fm.label=upper(btrim(f.sucursal))
      LEFT JOIN forum_alias fa ON fa.label=upper(btrim(f.modelo_vehiculo))
      LEFT JOIN master_model mm ON mm.label=upper(btrim(f.modelo_vehiculo))
      WHERE f.snapshot_date=(SELECT max(snapshot_date) FROM public.forum_funnel_raw WHERE snapshot_date<=$1::date)
        AND f.fecha_cotizacion::date<=$1::date AND f.numero_operacion IS NOT NULL`,[cutoff]);
    await execute('CREATE INDEX ON nv_forum_identity(customer,customer_name)');
    await execute('ANALYZE nv_forum_identity');
    await execute(`CREATE TEMP TABLE nv_nc_identity ON COMMIT DROP AS
      SELECT DISTINCT btrim(nfactura) invoice_number,btrim(rut) customer,numero::text credit_note,fecha,anulado
      FROM public.notas_credito_raw
      UNION SELECT DISTINCT btrim(nfactura),left(regexp_replace(rut,'[^0-9Kk]','','g'),-1),numero::text,fecha,anulado
      FROM public.notas_credito_raw`);
    await execute('CREATE INDEX ON nv_nc_identity(customer,invoice_number)');
    await execute('ANALYZE nv_nc_identity');
  });
  const salesRecognition=await phase('sales_recognition',()=>prepareNvSalesRecognition({cutoff,execute}));
  // The remaining joins all use equality keys; avoid a quadratic nested-loop plan.
  await execute("SET LOCAL enable_nestloop=off");
  await phase('canonical_join',()=>execute(SQL,[cutoff,salesforce.status,salesforce.from]));


  const [coverage]=await execute(`SELECT count(*)::int AS notes,count(DISTINCT nv_id)::int AS unique_notes,
    count(*) FILTER(WHERE identity_status<>'RESOLVED')::int AS identity_review,
    coalesce(sum(recognized_vins),0)::int AS recognized_vins,
    count(*) FILTER(WHERE sucursal_id IS NULL)::int AS unresolved_store,
    count(*) FILTER(WHERE persona_id IS NULL)::int AS unresolved_seller,
    count(*) FILTER(WHERE abono_status='PARTIAL')::int AS partial_abono,
    count(*) FILTER(WHERE forum_candidate_count>0)::int AS forum_candidates,
    count(*) FILTER(WHERE salesforce_candidate_count>0)::int AS salesforce_candidates,
    max(forum_cutoff)::text AS forum_cutoff FROM nv_candidate_v01`);
  if(coverage.notes!==expected.notes || coverage.unique_notes!==expected.notes || !coverage.notes)
    throw Error('NV_CANONICAL_CARDINALITY_MISMATCH');
  if(previewOnly){
    // Compare only factual NV-to-SALES state, not the optional external candidates.
    const [impact]=await execute(`WITH before_rows AS (
      SELECT nv_id,recognized_vins,invoice_status FROM ${table} WHERE observed_in_raw
    ), compared AS (
      SELECT b.nv_id AS before_id,n.nv_id AS after_id,coalesce(b.recognized_vins,0) AS before_vins,
        coalesce(n.recognized_vins,0) AS after_vins
      FROM before_rows b FULL JOIN nv_candidate_v01 n USING(nv_id)
    ) SELECT count(*) FILTER(WHERE before_id IS NOT NULL)::int AS before_notes,
      count(*) FILTER(WHERE after_id IS NOT NULL)::int AS after_notes,
      count(*) FILTER(WHERE before_vins>0)::int AS before_recognized_notes,
      count(*) FILTER(WHERE after_vins>0)::int AS after_recognized_notes,
      coalesce(sum(before_vins),0)::int AS before_vins,coalesce(sum(after_vins),0)::int AS after_vins,
      count(*) FILTER(WHERE after_vins>before_vins)::int AS increased_notes,
      count(*) FILTER(WHERE after_vins<before_vins)::int AS decreased_notes,
      count(*) FILTER(WHERE before_id IS NULL)::int AS new_notes,
      count(*) FILTER(WHERE after_id IS NULL)::int AS absent_notes FROM compared`);
    const changes=await execute(`SELECT coalesce(b.invoice_status,'ABSENT') AS before_status,
      coalesce(n.invoice_status,'ABSENT') AS after_status,count(*)::int AS notes
      FROM (SELECT nv_id,invoice_status,recognized_vins FROM ${table} WHERE observed_in_raw) b
      FULL JOIN nv_candidate_v01 n USING(nv_id)
      WHERE b.invoice_status IS DISTINCT FROM n.invoice_status OR b.recognized_vins IS DISTINCT FROM n.recognized_vins
      GROUP BY 1,2 ORDER BY 1,2`);
    const [detail]=await execute(PREVIEW_DIAGNOSTICS_SQL,[cutoff]);
    return {authority:'NV_SALES_RECOGNITION_PREVIEW_NOT_PUBLISHED',cutoff,impact,changes,sales_recognition:salesRecognition,diagnostics:detail.diagnostics};
  }
  await phase('publish',()=>execute(`INSERT INTO ${table} (${cols.join(',')}) SELECT ${cols.join(',')} FROM nv_candidate_v01
    ON CONFLICT(nv_id) DO UPDATE SET ${assignments},updated_at=now() WHERE ${changed}`));
  // A note absent from the current source is not proven cancelled. Retain its previous
  // observed facts and explicitly remove it from the currently observed population.
  await execute(`UPDATE ${table} n SET observed_in_raw=false,updated_at=now()
    WHERE n.observed_in_raw AND NOT EXISTS(SELECT 1 FROM nv_candidate_v01 s WHERE s.nv_id=n.nv_id)`);
  const [published]=await execute(`SELECT count(*)::int AS notes FROM ${table} WHERE observed_in_raw`);
  if(published.notes!==expected.notes) throw Error('NV_CANONICAL_PUBLISHED_MISMATCH');
  return {authority:'DERIVED_CURRENT_STATE_PENDING_P1_VALIDATION',source_date:cutoff,raw_rows:integrity.row_count,
    ...coverage,sales_recognition:salesRecognition,salesforce_status:salesforce.status,salesforce_coverage_from:salesforce.from,
    history_run:historyRun??null,external_link_authority:'CANDIDATE_ONLY'};
}
