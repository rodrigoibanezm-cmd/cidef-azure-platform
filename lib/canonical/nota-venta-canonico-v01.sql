-- One row per NV number + exact source creation serial (not per receipt/VIN).
-- This SELECT creates a temporary current-state candidate, not P1 certification.
CREATE TEMP TABLE nv_candidate_v01 ON COMMIT DROP AS
WITH source AS MATERIALIZED (
  SELECT
    btrim(nota_de_venta)::numeric::text AS nv,
    trim_scale(btrim(fecha_creacion_nv)::numeric) AS creation_serial,
    date '1899-12-30' + floor(btrim(fecha_creacion_nv)::numeric)::int AS creation_date,
    nullif(btrim(nro_operacion),'') AS op,
    nullif(upper(btrim(chasis)),'') AS vin,
    nullif(btrim(cliente),'') AS customer,
    upper(btrim(coalesce(razon_social,''))) AS customer_name,
    nullif(upper(btrim(desc_sucursal_vta)),'') AS store_raw,
    nullif(upper(btrim(vendedor)),'') AS seller_raw,
    nullif(upper(btrim(desc_mae_marca)),'') AS brand,
    nullif(upper(btrim(modelo)),'') AS model,
    nullif(upper(btrim(modelo_comercial)),'') AS version,
    CASE upper(btrim(esta_autorizado)) WHEN 'TRUE' THEN true WHEN 'FALSE' THEN false END AS authorized,
    CASE upper(btrim(esta_pendiente_entrega)) WHEN 'TRUE' THEN true WHEN 'FALSE' THEN false END AS pending_delivery,
    nullif(btrim(factura),'') AS invoice,
    nullif(btrim(numero_recibo),'') AS receipt,
    CASE WHEN btrim(importe)~'^[+-]?[0-9]+(\.[0-9]+)?$' THEN btrim(importe)::numeric END AS amount,
    CASE WHEN btrim(precio_vta_pesos_con_iva)~'^[0-9]+(\.[0-9]+)?$' THEN btrim(precio_vta_pesos_con_iva)::numeric END AS agreed_price,
    nullif(btrim(entidad_financiera),'') AS finance,
    nullif(btrim(etapa),'') AS stage
  FROM public.notas_venta_raw
), n AS MATERIALIZED (
  SELECT DISTINCT nv || '@' || creation_serial::text AS nv_id, * FROM source
), notes AS (
  SELECT nv_id,nv,creation_serial,creation_date,
    count(*)::int AS distinct_rows,count(DISTINCT customer)::int AS customers,
    count(DISTINCT store_raw)::int AS stores,count(DISTINCT seller_raw)::int AS sellers,
    count(DISTINCT op)::int AS operations,
    CASE WHEN count(DISTINCT customer)=1 THEN min(customer) END AS customer,
    CASE WHEN count(DISTINCT store_raw)=1 THEN min(store_raw) END AS store_raw,
    CASE WHEN count(DISTINCT seller_raw)=1 THEN min(seller_raw) END AS seller_raw,
    CASE WHEN count(DISTINCT authorized)=1 AND count(authorized)=count(*) THEN bool_or(authorized) END AS authorized,
    CASE WHEN count(DISTINCT pending_delivery)=1 AND count(pending_delivery)=count(*) THEN bool_or(pending_delivery) END AS pending_delivery,
    count(DISTINCT vin)::int AS vin_count,
    count(*) FILTER (WHERE invoice IS NOT NULL)::int AS invoice_rows,
    array_remove(array_agg(DISTINCT finance ORDER BY finance),null) AS finance_entities,
    array_remove(array_agg(DISTINCT op ORDER BY op),null) AS operation_ids
  FROM n GROUP BY nv_id,nv,creation_serial,creation_date
), sm AS (
  SELECT upper(btrim(valor_raw)) AS label,min(sucursal_id) AS store_id FROM public.sucursal_aliases
  WHERE fuente='notas_venta_raw' AND validated GROUP BY 1 HAVING count(DISTINCT sucursal_id)=1
), fm AS (
  SELECT upper(btrim(valor_raw)) AS label,min(sucursal_id) AS store_id FROM public.sucursal_aliases
  WHERE fuente='forum_raw' AND validated GROUP BY 1 HAVING count(DISTINCT sucursal_id)=1
), pm AS (
  SELECT upper(btrim(valor_raw)) AS label,min(persona_id) AS seller_id FROM public.persona_aliases
  WHERE validated GROUP BY 1 HAVING count(DISTINCT persona_id)=1
), versions AS (
  SELECT upper(btrim(contexto_marca_raw)) AS brand,upper(btrim(valor_raw)) AS version,min(version_id) AS version_id
  FROM public.producto_aliases_v01 WHERE fuente='notas_venta_raw' AND nivel='VERSION' AND estado='RESUELTO'
  GROUP BY 1,2 HAVING count(DISTINCT version_id)=1
), received AS (
  SELECT nv_id,customer,receipt, count(DISTINCT amount) AS distinct_amounts,
    count(*) FILTER(WHERE amount IS NULL) AS unknown_amounts,min(amount) AS amount
  FROM n WHERE receipt~'^[0-9]+$' GROUP BY 1,2,3
), shared_receipts AS (
  SELECT customer,receipt FROM received WHERE customer IS NOT NULL GROUP BY 1,2 HAVING count(DISTINCT nv_id)>1
), payments AS (
  SELECT r.nv_id,bool_or(r.amount>0) AS positive_observed,
    bool_or(sr.receipt IS NOT NULL OR r.distinct_amounts<>1 OR r.unknown_amounts>0 OR r.customer IS NULL OR r.amount<0) AS uncertain,
    sum(r.amount) FILTER(WHERE sr.receipt IS NULL AND r.distinct_amounts=1 AND r.unknown_amounts=0 AND r.amount>=0 AND r.customer IS NOT NULL) AS total,
    count(*)::int AS receipt_count
  FROM received r LEFT JOIN shared_receipts sr ON sr.customer=r.customer AND sr.receipt=r.receipt GROUP BY r.nv_id
), unkeyed_payments AS (
  SELECT nv_id,bool_or(coalesce(amount,0)<>0 OR (receipt IS NOT NULL AND receipt!~'^[0-9]+$')) AS uncertain
  FROM n WHERE receipt IS NULL OR receipt!~'^[0-9]+$' GROUP BY 1
), s AS MATERIALIZED (
  SELECT DISTINCT upper(btrim(nro_vin_chasis)) AS vin,btrim(nro_operacion) AS op,btrim(factura) AS invoice,btrim(nro_factura) AS invoice_number
  FROM public.ventas_raw WHERE nullif(btrim(nro_vin_chasis),'') IS NOT NULL
), lines AS MATERIALIZED (
  SELECT DISTINCT n.nv_id,n.vin,n.op,n.invoice,n.agreed_price,n.brand,n.model,n.version,n.stage,
    CASE WHEN c.producto_conflicto OR (c.version_id IS NOT NULL AND vm.version_id IS NOT NULL AND c.version_id<>vm.version_id)
      THEN NULL ELSE coalesce(vm.version_id,c.version_id) END AS version_id,
    c.vendido AS canonical_sold,c.version_id AS vehicle_version_id,c.bodega_fuente,c.etapa AS inventory_stage,
    c.fecha_eta,c.color_raw,c.fecha_inscripcion_rvm,
    CASE WHEN s.vin IS NOT NULL AND c.vendido AND c.numero_factura=s.invoice_number
          AND c.fecha_venta_reconocida::date <= $1::date THEN c.fecha_venta_reconocida::date END AS recognized_sale_date,
    CASE WHEN s.vin IS NOT NULL AND c.vendido AND c.numero_factura=s.invoice_number
          AND c.fecha_venta_reconocida::date <= $1::date THEN c.fecha_factura::date END AS vehicle_invoice_date
  FROM n LEFT JOIN public.vehiculo_canonico c ON c.vin=n.vin
  LEFT JOIN versions vm ON vm.brand=n.brand AND vm.version=n.version
  LEFT JOIN s ON s.vin=n.vin AND s.op=n.op AND s.invoice=n.invoice
), line_roll AS (
  SELECT nv_id,count(DISTINCT vin) FILTER(WHERE recognized_sale_date IS NOT NULL)::int AS recognized_vins,
    jsonb_agg(to_jsonb(l)-'nv_id' ORDER BY to_jsonb(l)::text) AS lines
  FROM lines l GROUP BY nv_id
), price_keys AS (
  SELECT DISTINCT l.nv_id,p.price_episode_id,p.commercial_condition_id,p.version_id,p.vigencia_desde,p.vigencia_hasta,
    p.precio_lista,p.precio_con_iva,p.precio_efectivo_final_con_iva,p.source_status
  FROM lines l JOIN notes n USING(nv_id) JOIN public.price_episode_canonico_v01 p
  ON p.version_id=l.version_id AND n.creation_date>=p.vigencia_desde AND (p.vigencia_hasta IS NULL OR n.creation_date<=p.vigencia_hasta)
), price_roll AS (
  SELECT nv_id,jsonb_agg(to_jsonb(p)-'nv_id' ORDER BY version_id,price_episode_id) AS price_episodes
  FROM price_keys p GROUP BY nv_id
), forum_latest AS (
  SELECT max(snapshot_date) AS snapshot_date FROM public.forum_funnel_raw
  WHERE snapshot_date <= $1::date
), forum_refs AS (
  -- Candidate only: the gateway operation ID is not an ERP operation ID.
  SELECT DISTINCT n.nv_id,f.numero_operacion::text AS forum_operation_id,f.snapshot_date,f.source_type,f.tipo_proceso,
    f.fecha_cotizacion::date,f.fecha_precurse::date,f.fecha_curse::date,f.monto_financiado
  FROM n JOIN public.forum_funnel_raw f ON f.snapshot_date=(SELECT snapshot_date FROM forum_latest)
    AND n.customer=left(regexp_replace(f.rut,'[^0-9Kk]','','g'),-1)
    AND n.customer_name<>'' AND n.customer_name=upper(btrim(f.nombre_completo))
    AND (n.store_raw=upper(btrim(f.sucursal)) OR EXISTS (SELECT 1 FROM sm JOIN fm USING(store_id) WHERE sm.label=n.store_raw AND fm.label=upper(btrim(f.sucursal))))
    AND (n.model=upper(btrim(f.modelo_vehiculo)) OR n.version=upper(btrim(f.version_vehiculo)))
    AND f.fecha_cotizacion::date BETWEEN n.creation_date-30 AND n.creation_date+30
    AND f.fecha_cotizacion::date<=$1::date
  WHERE f.numero_operacion IS NOT NULL
), forum_roll AS (
  SELECT nv_id,count(DISTINCT forum_operation_id)::int AS candidate_count,
    jsonb_agg(to_jsonb(f)-'nv_id' ORDER BY to_jsonb(f)::text) AS candidates
  FROM forum_refs f GROUP BY nv_id
), crm_refs AS (
  SELECT DISTINCT l.nv_id,b.crm_id::text AS legacy_crm_id,b.match_rule,b.vin
  FROM lines l JOIN public.crm_sales_vin_bridge_v01 b ON b.vin=l.vin
    AND b.nro_operacion::text=l.op AND b.nro_factura::text=substring(l.invoice FROM '[0-9]+$')
  WHERE b.status='MATCHED' AND l.recognized_sale_date IS NOT NULL
), crm_roll AS (
  SELECT nv_id,jsonb_agg(to_jsonb(c)-'nv_id' ORDER BY legacy_crm_id,vin) AS legacy_crm_refs FROM crm_refs c GROUP BY nv_id
), sf_refs AS (
  SELECT DISTINCT n.nv_id,sf.id AS lead_id,sf.opportunity_id,(sf.created_at AT TIME ZONE 'America/Santiago')::date AS created_date,sf.origin,sf.lead_status
  FROM n JOIN nv_sf_candidate_source sf ON
    ((n.customer=left(regexp_replace(coalesce(sf.rut,''),'[^0-9Kk]','','g'),-1) AND n.customer_name=upper(btrim(sf.name)))
      OR (n.customer=left(regexp_replace(coalesce(sf.company_rut,''),'[^0-9Kk]','','g'),-1) AND n.customer_name=upper(btrim(sf.company))))
    AND n.customer_name<>''
    AND (sf.created_at AT TIME ZONE 'America/Santiago')::date BETWEEN n.creation_date-30 AND n.creation_date+30
  WHERE (sf.created_at AT TIME ZONE 'America/Santiago')::date BETWEEN $4::date AND $1::date
), sf_roll AS (
  SELECT nv_id,count(*)::int AS candidate_count,jsonb_agg(to_jsonb(sf)-'nv_id' ORDER BY lead_id) AS candidates
  FROM sf_refs sf GROUP BY nv_id
), nc_refs AS (
  -- A credit note can be partial; references do not independently cancel a sale.
  SELECT DISTINCT n.nv_id,n.invoice,nc.numero::text AS credit_note,nc.fecha,nc.anulado
  FROM n JOIN public.notas_credito_raw nc ON btrim(nc.nfactura)=substring(n.invoice FROM '[0-9]+$')
    AND (n.customer=left(regexp_replace(nc.rut,'[^0-9Kk]','','g'),-1) OR n.customer=btrim(nc.rut))
  WHERE n.invoice IS NOT NULL
), nc_roll AS (
  SELECT nv_id,jsonb_agg(to_jsonb(c)-'nv_id' ORDER BY invoice,credit_note,fecha) AS candidates FROM nc_refs c GROUP BY nv_id
), history AS (
  -- The legacy event key alone is unsafe. Corroborate the creation serial inside its rows.
  SELECT n.nv_id,min(e.source_date) AS seen,
    min(e.source_date) FILTER(WHERE upper(r->>'esta_autorizado')='TRUE') AS authorized_seen,
    min(e.source_date) FILTER(WHERE r->>'numero_recibo'~'^[0-9]+$' AND
      CASE WHEN r->>'importe'~'^[0-9]+(\.[0-9]+)?$' THEN (r->>'importe')::numeric>0 ELSE false END) AS paid_seen
  FROM public.nv_history_events_v01 e
  JOIN notes n ON n.nv=e.nv
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.payload->'rows')='array' THEN e.payload->'rows' ELSE '[]'::jsonb END) r
  WHERE e.run_hash=$2 AND e.source_date BETWEEN n.creation_date AND $1::date AND n.customers=1 AND n.stores=1 AND e.event IN ('FIRST_OBSERVED','STATE_CHANGED','REAPPEARED')
    AND CASE WHEN r->>'fecha_creacion_nv'~'^[0-9]+(\.[0-9]+)?$' THEN (r->>'fecha_creacion_nv')::numeric=n.creation_serial ELSE false END
  GROUP BY n.nv_id
)
SELECT n.nv_id,n.nv AS nota_de_venta,n.creation_serial AS fecha_creacion_origen,n.creation_date AS fecha_creacion,
  sm.store_id AS sucursal_id,pm.seller_id AS persona_id,
  CASE WHEN n.customers<>1 OR n.stores<>1 OR n.sellers>1 THEN 'AMBIGUOUS'
    WHEN n.operations>1 THEN 'MULTIPLE_OPERATIONS' ELSE 'RESOLVED' END AS identity_status,
  n.authorized AS esta_autorizada,n.pending_delivery AS pendiente_entrega,
  coalesce(p.positive_observed,false) AS abono_observado,
  CASE WHEN coalesce(p.uncertain,false) OR coalesce(u.uncertain,false) OR n.customers<>1 THEN NULL ELSE coalesce(p.total,0) END AS abono_total,
  CASE WHEN coalesce(p.uncertain,false) OR coalesce(u.uncertain,false) OR n.customers<>1 THEN 'PARTIAL' ELSE 'RECEIPTS_OBSERVED' END AS abono_status,
  n.vin_count,l.recognized_vins,
  CASE WHEN n.customers<>1 OR n.stores<>1 OR n.sellers>1 OR n.operations>1 THEN 'IDENTITY_REVIEW'
    WHEN l.recognized_vins>0 AND l.recognized_vins=n.vin_count THEN 'INVOICED_RECOGNIZED'
    WHEN l.recognized_vins>0 THEN 'PARTIALLY_INVOICED'
    WHEN n.invoice_rows>0 THEN 'INVOICE_UNRECONCILED'
    ELSE 'NO_INVOICE_OBSERVED' END AS invoice_status,
  coalesce(h.seen,$1::date) AS primera_observacion,
  least(h.authorized_seen,CASE WHEN n.authorized THEN $1::date END) AS primera_autorizacion_observada,
  least(h.paid_seen,CASE WHEN p.positive_observed THEN $1::date END) AS primer_abono_observado,
  (SELECT snapshot_date FROM forum_latest) AS forum_cutoff,
  coalesce(f.candidate_count,0) AS forum_candidate_count,
  $3::text AS salesforce_source_status,$4::date AS salesforce_coverage_from,
  coalesce(sf.candidate_count,0) AS salesforce_candidate_count,
  jsonb_build_object('operations',n.operation_ids,'store_label',n.store_raw,'seller_label',n.seller_raw,
    'finance_entities',n.finance_entities,'receipt_count',coalesce(p.receipt_count,0),'source_distinct_rows',n.distinct_rows,
    'lines',l.lines,'price_episodes',coalesce(pr.price_episodes,'[]'::jsonb),
    'forum_candidates',coalesce(f.candidates,'[]'::jsonb),'salesforce_candidates',coalesce(sf.candidates,'[]'::jsonb),
    'legacy_crm_refs',coalesce(crm.legacy_crm_refs,'[]'::jsonb),'credit_note_candidates',coalesce(nc.candidates,'[]'::jsonb),
    'external_link_authority','CANDIDATE_ONLY','historical_time_authority','FIRST_OBSERVED_NOT_EXACT_EVENT') AS facts,
  $1::date AS source_date,true AS observed_in_raw
FROM notes n JOIN line_roll l USING(nv_id)
LEFT JOIN sm ON sm.label=n.store_raw LEFT JOIN pm ON pm.label=n.seller_raw
LEFT JOIN payments p USING(nv_id) LEFT JOIN unkeyed_payments u USING(nv_id)
LEFT JOIN price_roll pr USING(nv_id) LEFT JOIN forum_roll f USING(nv_id)
LEFT JOIN sf_roll sf USING(nv_id) LEFT JOIN crm_roll crm USING(nv_id)
LEFT JOIN nc_roll nc USING(nv_id) LEFT JOIN history h USING(nv_id)
