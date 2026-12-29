CREATE TEMP TABLE nv_input_v01 ON COMMIT DROP AS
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
), n AS (
  SELECT DISTINCT nv || '@' || creation_serial::text AS nv_id, * FROM source
) SELECT * FROM n