-- Preview-only aggregate diagnostics; no customer or VIN identifiers leave the transaction.
SELECT jsonb_build_object(
 'changes_by_creation_year',(SELECT coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) FROM (
   SELECT extract(year FROM n.fecha_creacion)::int AS year,
      count(*) FILTER(WHERE n.recognized_vins>coalesce(b.recognized_vins,0))::int AS gained_notes,
      count(*) FILTER(WHERE n.recognized_vins<coalesce(b.recognized_vins,0))::int AS lost_notes,
      sum(n.recognized_vins-coalesce(b.recognized_vins,0))::int AS net_vins
   FROM nv_candidate_v01 n LEFT JOIN public.nota_venta_canonica_v01 b ON b.nv_id=n.nv_id AND b.observed_in_raw
   WHERE b.recognized_vins<>n.recognized_vins
   GROUP BY 1 ORDER BY 1) t),
 'current_month',(SELECT to_jsonb(t) FROM (
   SELECT count(*) FILTER(WHERE n.recognized_vins>coalesce(b.recognized_vins,0))::int AS gained_notes,
      count(*) FILTER(WHERE n.recognized_vins<coalesce(b.recognized_vins,0))::int AS lost_notes,
      coalesce(sum(n.recognized_vins-coalesce(b.recognized_vins,0)),0)::int AS net_vins
   FROM nv_candidate_v01 n LEFT JOIN public.nota_venta_canonica_v01 b ON b.nv_id=n.nv_id AND b.observed_in_raw
   WHERE n.fecha_creacion>=date_trunc('month',$1::date)::date
     AND n.fecha_creacion<=( $1::date )) t),
 'gains_by_match_rule',(SELECT coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) FROM (
   SELECT l->>'recognition_match_rule' AS rule,p.category,count(DISTINCT (n.nv_id,l->>'vin'))::int AS gained_links
   FROM nv_candidate_v01 n LEFT JOIN public.nota_venta_canonica_v01 b ON b.nv_id=n.nv_id AND b.observed_in_raw
   CROSS JOIN LATERAL jsonb_array_elements(n.facts->'lines') l
   JOIN nv_sales_link_input p ON p.source_id=l->>'recognized_sale_source_id' AND p.sale_date IS NOT NULL
   WHERE n.recognized_vins>coalesce(b.recognized_vins,0)
     AND l->>'recognized_sale_date' IS NOT NULL
     AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(b.facts->'lines') old
       WHERE old->>'vin'=l->>'vin' AND old->>'recognized_sale_date' IS NOT NULL)
   GROUP BY 1,2 ORDER BY 1,2) t),
 'lost_links_by_reason',(SELECT coalesce(jsonb_agg(to_jsonb(t)),'[]'::jsonb) FROM (
   WITH lost AS MATERIALIZED (
     SELECT DISTINCT b.nv_id,old->>'vin' AS vin,n.identity_status,n.sucursal_id
     FROM nv_candidate_v01 n LEFT JOIN public.nota_venta_canonica_v01 b ON b.nv_id=n.nv_id AND b.observed_in_raw
     CROSS JOIN LATERAL jsonb_array_elements(b.facts->'lines') old
     WHERE n.recognized_vins<coalesce(b.recognized_vins,0)
       AND old->>'recognized_sale_date' IS NOT NULL
       AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(n.facts->'lines') new
         WHERE new->>'vin'=old->>'vin' AND new->>'recognized_sale_date' IS NOT NULL)
   ), checks AS (
     SELECT l.*,
       coalesce(p.count,0) AS winner_count,coalesce(k.current_rows,0) AS current_rows,
       k.same_op,k.same_customer,k.date_valid,k.channel_store_valid,k.anchor_valid
     FROM lost l
     LEFT JOIN LATERAL (
       SELECT count(*)::int AS count FROM nv_sales_link_input s WHERE s.vin=l.vin AND s.sale_date IS NOT NULL
     ) p ON true
     LEFT JOIN LATERAL (
       SELECT count(DISTINCT n.*)::int AS current_rows,
         bool_or(s.op=n.op) AS same_op,
         bool_or(s.op=n.op AND s.customer=n.customer) AS same_customer,
         bool_or(s.op=n.op AND s.customer=n.customer AND n.creation_date<=s.sale_date) AS date_valid,
         bool_or(s.op=n.op AND s.customer=n.customer AND n.creation_date<=s.sale_date
           AND ((s.category='Cliente General' AND s.store_id=l.sucursal_id)
             OR (s.category='Concesionaria' AND s.invoice=n.invoice))) AS channel_store_valid,
         bool_or(s.op=n.op AND s.customer=n.customer AND n.creation_date<=s.sale_date
           AND s.invoice IS NOT NULL AND s.invoice_number IS NOT NULL
           AND ((s.category='Cliente General' AND s.store_id=l.sucursal_id)
             OR (s.category='Concesionaria' AND s.invoice=n.invoice))
           AND EXISTS(SELECT 1 FROM nv_sales_link_input a
             WHERE a.vin=s.vin AND a.op=s.op AND a.customer=s.customer AND a.invoice=n.invoice
               AND a.category=s.category AND (s.category='Concesionaria' OR a.store_id=s.store_id))) AS anchor_valid
       FROM nv_input_v01 n LEFT JOIN nv_sales_link_input s ON s.vin=n.vin AND s.sale_date IS NOT NULL
       WHERE n.nv_id=l.nv_id AND n.vin=l.vin
     ) k ON true
   ), explained AS (
     SELECT *,CASE
       WHEN identity_status<>'RESOLVED' THEN 'NV_IDENTITY_REVIEW'
       WHEN current_rows=0 THEN 'VIN_ABSENT_FROM_CURRENT_NV'
       WHEN winner_count=0 THEN 'NO_CURRENT_P1_WINNER'
       WHEN winner_count>1 THEN 'MULTIPLE_P1_WINNERS'
       WHEN NOT coalesce(same_op,false) THEN 'OPERATION_MISMATCH'
       WHEN NOT coalesce(same_customer,false) THEN 'CUSTOMER_MISMATCH'
       WHEN NOT coalesce(date_valid,false) THEN 'SALE_BEFORE_NV_CREATION'
       WHEN NOT coalesce(channel_store_valid,false) THEN 'STORE_OR_DEALER_INVOICE_MISMATCH'
       WHEN NOT coalesce(anchor_valid,false) THEN 'MISSING_ELIGIBLE_INVOICE_ANCHOR'
       ELSE 'OTHER_OR_COMPETING_NV' END AS reason
     FROM checks
   )
   SELECT reason,count(*)::int AS lost_links,count(DISTINCT nv_id)::int AS affected_notes
   FROM explained GROUP BY 1 ORDER BY 1) t)
) AS diagnostics