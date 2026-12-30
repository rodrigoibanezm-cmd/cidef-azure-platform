-- One row per NV number + exact source creation serial (not per receipt/VIN).
-- This SELECT creates a temporary current-state candidate, not P1 certification.
CREATE TEMP TABLE nv_candidate_v01 ON COMMIT DROP AS
WITH n AS NOT MATERIALIZED (SELECT * FROM nv_input_v01), notes AS (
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
), erp_sellers AS (
  -- NV.vendedor is an ERP username, not a display name.
  SELECT upper(btrim(usuario_canonico)) label,CASE WHEN count(DISTINCT persona_id)=1 THEN min(persona_id) END seller_id
  FROM public.personas_master WHERE validated AND nullif(btrim(usuario_canonico),'') IS NOT NULL
  GROUP BY 1
), seller_aliases AS (
  SELECT upper(btrim(valor_raw)) label,min(persona_id) seller_id FROM public.persona_aliases
  WHERE validated GROUP BY 1 HAVING count(DISTINCT persona_id)=1
), pm AS (
  SELECT label,seller_id FROM erp_sellers
  UNION ALL SELECT a.label,a.seller_id FROM seller_aliases a WHERE NOT EXISTS(SELECT 1 FROM erp_sellers e WHERE e.label=a.label)
), nv_models AS (
  -- Reuse exact, resolved aliases across ERP sources at model grain only.
  SELECT upper(btrim(contexto_marca_raw)) brand,upper(btrim(valor_raw)) label,min(modelo_id) model_id
  FROM public.producto_aliases_v01
  WHERE fuente IN ('ventas_raw','vehiculos_raw','notas_venta_raw') AND estado='RESUELTO' AND modelo_id IS NOT NULL
  GROUP BY 1,2 HAVING count(DISTINCT modelo_id)=1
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
), p1_winners AS MATERIALIZED (
  -- A normalized VIN with more than one P1 winner is ambiguous; do not choose one.
  SELECT p.* FROM nv_sales_link_input p JOIN (
    SELECT vin FROM nv_sales_link_input WHERE sale_date IS NOT NULL GROUP BY vin HAVING count(*)=1
  ) w USING(vin) WHERE p.sale_date IS NOT NULL AND p.invoice IS NOT NULL AND p.invoice_number IS NOT NULL
), nv_sale_candidates AS MATERIALIZED (
  SELECT DISTINCT n.nv_id,n.vin,n.op,n.invoice,p.source_id,p.sale_date,
    p.invoice AS recognized_invoice,p.invoice_number AS recognized_invoice_number,
    p.store_id AS recognized_store_id,
    CASE WHEN p.invoice=n.invoice THEN 'P1_EXACT_INVOICE'
         ELSE 'P1_SAME_OPERATION_CUSTOMER_STORE' END AS recognition_match_rule
  FROM n JOIN notes note USING(nv_id) JOIN p1_winners p ON p.vin=n.vin AND p.op=n.op AND p.customer=n.customer
  LEFT JOIN sm branch ON branch.label=n.store_raw
  WHERE n.invoice IS NOT NULL AND n.customer IS NOT NULL AND n.creation_date<=p.sale_date
    AND note.customers=1 AND note.stores=1 AND note.sellers<=1 AND note.operations<=1
    AND ((p.category='Cliente General' AND p.store_id IS NOT NULL AND p.store_id=branch.store_id)
      OR (p.category='Concesionaria' AND p.invoice=n.invoice))
    AND EXISTS (SELECT 1 FROM nv_sales_link_input anchor
      WHERE anchor.vin=p.vin AND anchor.op=p.op AND anchor.customer=p.customer
        AND anchor.invoice=n.invoice AND anchor.category=p.category
        AND (p.category='Concesionaria' OR anchor.store_id=p.store_id))
), nv_sale_matches AS MATERIALIZED (
  -- A P1 source sale cannot be counted against more than one NV identity.
  SELECT a.* FROM nv_sale_candidates a JOIN (
    SELECT source_id FROM nv_sale_candidates GROUP BY source_id HAVING count(DISTINCT nv_id)=1
  ) unique_link USING(source_id)
), lines AS MATERIALIZED (
  SELECT DISTINCT n.nv_id,n.vin,n.op,n.invoice,n.agreed_price,n.brand,n.model,n.version,n.stage,
    CASE WHEN c.producto_conflicto OR (c.version_id IS NOT NULL AND vm.version_id IS NOT NULL AND c.version_id<>vm.version_id)
      THEN NULL ELSE coalesce(vm.version_id,c.version_id) END AS version_id,
    CASE WHEN c.producto_conflicto OR (cv.modelo_id IS NOT NULL AND vmodel.modelo_id IS NOT NULL AND cv.modelo_id<>vmodel.modelo_id)
      OR (coalesce(cv.modelo_id,vmodel.modelo_id) IS NOT NULL AND nm.model_id IS NOT NULL AND coalesce(cv.modelo_id,vmodel.modelo_id)<>nm.model_id)
      THEN NULL ELSE coalesce(cv.modelo_id,vmodel.modelo_id,nm.model_id) END AS model_id,
    c.vendido AS canonical_sold,c.version_id AS vehicle_version_id,c.bodega_fuente,c.etapa AS inventory_stage,
    c.fecha_eta,c.color_raw,c.fecha_inscripcion_rvm,
    s.sale_date AS recognized_sale_date,s.recognized_invoice,s.recognized_invoice_number,
    s.source_id AS recognized_sale_source_id,s.recognized_store_id,s.recognition_match_rule,
    -- Physical invoice date is vehicle metadata, not the commercial date.
    CASE WHEN s.source_id IS NOT NULL AND c.vendido AND c.numero_factura=s.recognized_invoice_number
      THEN c.fecha_factura::date END AS vehicle_invoice_date
  FROM n LEFT JOIN public.vehiculo_canonico c ON c.vin=n.vin
  LEFT JOIN versions vm ON vm.brand=n.brand AND vm.version=n.version
  LEFT JOIN public.versiones_master_v01 cv ON cv.version_id=c.version_id
  LEFT JOIN public.versiones_master_v01 vmodel ON vmodel.version_id=vm.version_id
  LEFT JOIN nv_models nm ON nm.brand=n.brand AND nm.label=n.version
  LEFT JOIN nv_sale_matches s ON s.nv_id=n.nv_id AND s.vin=n.vin AND s.op=n.op AND s.invoice=n.invoice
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
  SELECT max(snapshot_date) AS snapshot_date FROM public.forum_funnel_raw WHERE snapshot_date <= $1::date
), note_models AS (
  SELECT DISTINCT nv_id,model_id FROM lines WHERE model_id IS NOT NULL
), forum_refs AS (
  -- Hash-join on normalized identity; product equality is certified model identity, not label similarity.
  -- The external operation remains a candidate even with model corroboration.
  SELECT DISTINCT n.nv_id,f.forum_operation_id,f.snapshot_date,f.source_type,f.tipo_proceso,
    f.fecha_cotizacion,f.fecha_precurse,f.fecha_curse,f.monto_financiado,
    m.model_id,'RUT_NAME_STORE_CANONICAL_MODEL_30D'::text AS match_rule
  FROM n JOIN nv_forum_identity f ON n.customer=f.customer AND n.customer_name=f.customer_name
  JOIN note_models m ON m.nv_id=n.nv_id AND m.model_id=f.model_id
  LEFT JOIN sm ON sm.label=n.store_raw
  WHERE n.customer_name<>'' AND (n.store_raw=f.store_raw OR sm.store_id=f.store_id)
    AND f.fecha_cotizacion BETWEEN n.creation_date-30 AND n.creation_date+30
    AND n.creation_date BETWEEN f.fecha_cotizacion-30 AND f.fecha_cotizacion+30
), forum_roll AS (
  SELECT nv_id,count(DISTINCT forum_operation_id)::int AS candidate_count,
    jsonb_agg(to_jsonb(f)-'nv_id' ORDER BY to_jsonb(f)::text) AS candidates
  FROM forum_refs f GROUP BY nv_id
), crm_refs AS (
  SELECT DISTINCT l.nv_id,b.crm_id::text AS legacy_crm_id,b.match_rule,b.vin
  FROM lines l JOIN public.crm_sales_vin_bridge_v01 b ON b.vin=l.vin
    AND b.nro_operacion::text=l.op AND b.nro_factura::text=l.recognized_invoice_number
  WHERE b.status='MATCHED' AND l.recognized_sale_date IS NOT NULL
), crm_roll AS (
  SELECT nv_id,jsonb_agg(to_jsonb(c)-'nv_id' ORDER BY legacy_crm_id,vin) AS legacy_crm_refs FROM crm_refs c GROUP BY nv_id
), sf_refs AS (
  SELECT DISTINCT n.nv_id,sf.id AS lead_id,sf.opportunity_id,sf.created_date,sf.origin,sf.lead_status
  FROM n JOIN nv_sf_identity sf ON n.customer=sf.customer AND n.customer_name=sf.customer_name
  WHERE n.customer_name<>'' AND n.creation_date BETWEEN $3::date-30 AND $1::date
    AND sf.created_date BETWEEN n.creation_date-30 AND n.creation_date+30
), sf_roll AS (
  SELECT nv_id,count(*)::int AS candidate_count,jsonb_agg(to_jsonb(sf)-'nv_id' ORDER BY lead_id) AS candidates
  FROM sf_refs sf GROUP BY nv_id
), nc_refs AS (
  -- The two NC identity forms are normalized separately, no OR join.
  SELECT DISTINCT n.nv_id,n.invoice,nc.credit_note,nc.fecha,nc.anulado
  FROM n JOIN nv_nc_identity nc ON n.customer=nc.customer AND nc.invoice_number=substring(n.invoice FROM '[0-9]+$')
  WHERE n.invoice IS NOT NULL
  UNION
  SELECT DISTINCT n.nv_id,l.recognized_invoice,nc.credit_note,nc.fecha,nc.anulado
  FROM n JOIN lines l ON l.nv_id=n.nv_id AND l.vin=n.vin AND l.op=n.op AND l.invoice=n.invoice
  JOIN nv_nc_identity nc ON n.customer=nc.customer AND nc.invoice_number=l.recognized_invoice_number
  WHERE l.recognized_sale_date IS NOT NULL
), nc_roll AS (
  SELECT nv_id,jsonb_agg(to_jsonb(c)-'nv_id' ORDER BY invoice,credit_note,fecha) AS candidates FROM nc_refs c GROUP BY nv_id
), history AS (
  SELECT n.nv_id,h.seen,h.authorized_seen,h.paid_seen
  FROM notes n JOIN nv_history_roll h ON h.nv=n.nv AND h.creation_serial=n.creation_serial
  WHERE n.customers=1 AND n.stores=1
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
  $2::text AS salesforce_source_status,$3::date AS salesforce_coverage_from,
  coalesce(sf.candidate_count,0) AS salesforce_candidate_count,
  jsonb_build_object('operations',n.operation_ids,'store_label',n.store_raw,'seller_label',n.seller_raw,
    'finance_entities',n.finance_entities,'receipt_count',coalesce(p.receipt_count,0),'source_distinct_rows',n.distinct_rows,
    'lines',l.lines,'price_episodes',coalesce(pr.price_episodes,'[]'::jsonb),
    'forum_candidates',coalesce(f.candidates,'[]'::jsonb),'salesforce_candidates',coalesce(sf.candidates,'[]'::jsonb),
    'legacy_crm_refs',coalesce(crm.legacy_crm_refs,'[]'::jsonb),'credit_note_candidates',coalesce(nc.candidates,'[]'::jsonb),
    'sales_recognition_authority','P1_SALES_CURRENT_CUT','sales_recognition_cutoff',$1::date,
    'external_link_authority','CANDIDATE_ONLY','historical_time_authority','FIRST_OBSERVED_NOT_EXACT_EVENT') AS facts,
  $1::date AS source_date,true AS observed_in_raw
FROM notes n JOIN line_roll l USING(nv_id)
LEFT JOIN sm ON sm.label=n.store_raw LEFT JOIN pm ON pm.label=n.seller_raw
LEFT JOIN payments p USING(nv_id) LEFT JOIN unkeyed_payments u USING(nv_id)
LEFT JOIN price_roll pr USING(nv_id) LEFT JOIN forum_roll f USING(nv_id)
LEFT JOIN sf_roll sf USING(nv_id) LEFT JOIN crm_roll crm USING(nv_id)
LEFT JOIN nc_roll nc USING(nv_id) LEFT JOIN history h USING(nv_id)
