import { getAzurePool } from '../azure-postgres.js';

// Materialized once per SALES/RVM canonical refresh, never recomputed by an MCP request.
export async function refreshDealerSellout(execute) {
  if (!execute) {
    const client=await getAzurePool().connect();
    try {
      await client.query('BEGIN');
      const result=await refreshDealerSellout(async (sql,params)=> (await client.query(sql,params)).rows);
      await client.query('COMMIT');
      return result;
    } catch(error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  await execute(`CREATE TABLE IF NOT EXISTS public.dealer_monthly_sellout_snapshots (
    period text NOT NULL, dealer_group_id bigint NOT NULL,
    brand text NOT NULL, vin_count integer NOT NULL,
    refreshed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (period, dealer_group_id, brand)
  )`);
  await execute(`DELETE FROM public.dealer_monthly_sellout_snapshots`);
  const rows = await execute(`
    INSERT INTO public.dealer_monthly_sellout_snapshots
      (period, dealer_group_id, brand, vin_count, refreshed_at)
    SELECT to_char(fecha_inscripcion_rvm, 'YYYY-MM'),
      coalesce(dealer_group_id, 0),
      CASE
        WHEN upper(btrim(marca_raw)) LIKE 'FOTON%' THEN 'FOTON'
        WHEN upper(btrim(marca_raw)) IN ('DFM','DFLM','DONGFENG','DONG FENG','ZNA DONGFENG') THEN 'DONGFENG'
        ELSE 'UNRESOLVED'
      END,
      count(DISTINCT vin)::int, now()
    FROM public.vehiculo_canonico
    WHERE fecha_inscripcion_rvm IS NOT NULL AND canal_salida = 'DEALER' AND vendido = true
    GROUP BY 1,2,3
    RETURNING vin_count
  `);
  await execute(`CREATE TABLE IF NOT EXISTS public.dealer_monthly_product_sellout_snapshots (
    period text NOT NULL, dealer_group_id bigint NOT NULL, brand text NOT NULL,
    canal text NOT NULL DEFAULT 'DEALERS', family text, model_id bigint NOT NULL, model text, version_id bigint NOT NULL, version text,
    vin_count integer NOT NULL CHECK (vin_count > 0), refreshed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(period,canal,dealer_group_id,brand,model_id,version_id)
  )`);
  await execute(`ALTER TABLE public.dealer_monthly_product_sellout_snapshots
    ADD COLUMN IF NOT EXISTS canal text NOT NULL DEFAULT 'DEALERS'`);
  await execute(`DO $migration$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.dealer_monthly_product_sellout_snapshots'::regclass AND contype='p' AND pg_get_constraintdef(oid) LIKE '%canal%') THEN
      ALTER TABLE public.dealer_monthly_product_sellout_snapshots DROP CONSTRAINT dealer_monthly_product_sellout_snapshots_pkey,
        ADD PRIMARY KEY(period,canal,dealer_group_id,brand,model_id,version_id);
    END IF;
  END; $migration$`);
  // Preserve the existing product grain and all existing P1 readers.
  await execute(`ALTER TABLE public.dealer_monthly_product_sellout_snapshots
    ADD COLUMN IF NOT EXISTS owner_regions jsonb NOT NULL DEFAULT '{}'::jsonb`);
  await execute(`DELETE FROM public.dealer_monthly_product_sellout_snapshots`);
  await execute(`
    WITH periods AS (
      SELECT date_trunc('month',fecha)::date AS month,
        bool_or(data_status='CONSOLIDATED') AS consolidated,
        max(snapshot_date) FILTER (WHERE data_status='PRELIMINARY') AS snapshot
      FROM public.rvm_raw WHERE fecha IS NOT NULL
        AND data_status IN ('CONSOLIDATED','PRELIMINARY') GROUP BY 1
    ), owner_region AS (
      SELECT upper(btrim(coalesce(nullif(btrim(r.vin),''),nullif(btrim(r.n_chasis),'')))) AS vin_resuelto,r.fecha,
        CASE WHEN count(DISTINCT nullif(upper(btrim(r.region_propietario)),''))=1
          THEN min(nullif(upper(btrim(r.region_propietario)),'')) END AS region
      FROM public.rvm_raw r JOIN periods p ON date_trunc('month',r.fecha)::date=p.month
      JOIN public.vehiculo_canonico v ON upper(btrim(v.vin))=upper(btrim(coalesce(nullif(btrim(r.vin),''),nullif(btrim(r.n_chasis),''))))
        AND v.fecha_inscripcion_rvm=r.fecha
      WHERE (p.consolidated AND r.data_status='CONSOLIDATED')
         OR (NOT p.consolidated AND r.data_status='PRELIMINARY' AND r.snapshot_date=p.snapshot)
      GROUP BY 1,2
    ), model_alias AS (
      SELECT CASE
        WHEN upper(btrim(contexto_marca_raw)) LIKE 'FOTON%' THEN 'FOTON'
        WHEN upper(btrim(contexto_marca_raw)) IN ('DFM','DFLM','DONGFENG','DONG FENG','ZNA DONGFENG') THEN 'DONGFENG'
        ELSE upper(btrim(contexto_marca_raw)) END AS brand,
        upper(btrim(valor_raw)) AS label,min(modelo_id) AS model_id
      FROM public.producto_aliases_v01
      WHERE fuente IN ('vehiculos_raw','ventas_raw') AND nivel IN ('MODELO','VERSION')
        AND estado='RESUELTO' AND modelo_id IS NOT NULL
      GROUP BY 1,2 HAVING count(DISTINCT modelo_id)=1
    ), regional AS (
    SELECT to_char(v.fecha_inscripcion_rvm,'YYYY-MM') AS period,coalesce(v.dealer_group_id,0) AS dealer_group_id,
      CASE
        WHEN upper(btrim(v.marca_raw)) LIKE 'FOTON%' THEN 'FOTON'
        WHEN upper(btrim(v.marca_raw)) IN ('DFM','DFLM','DONGFENG','DONG FENG','ZNA DONGFENG') THEN 'DONGFENG'
        ELSE 'UNRESOLVED'
      END AS brand,
      m.familia AS family,coalesce(m.modelo_id,0) AS model_id,m.nombre_canonico AS model,
      coalesce(p.version_id,0) AS version_id,p.nombre_canonico AS version,
      CASE WHEN v.canal_salida='TIENDA_PROPIA' THEN 'OWN_STORES' ELSE 'DEALERS' END AS canal,
      coalesce(o.region,'Sin identificar') AS region,
      count(DISTINCT v.vin)::int AS vin_count
    FROM public.vehiculo_canonico v
    LEFT JOIN public.versiones_master_v01 p ON p.version_id=v.version_id
    LEFT JOIN model_alias a ON p.version_id IS NULL AND NOT coalesce(v.producto_conflicto,false)
      AND a.label=upper(btrim(v.modelo_raw))
      AND a.brand=CASE
        WHEN upper(btrim(v.marca_raw)) LIKE 'FOTON%' THEN 'FOTON'
        WHEN upper(btrim(v.marca_raw)) IN ('DFM','DFLM','DONGFENG','DONG FENG','ZNA DONGFENG') THEN 'DONGFENG'
        ELSE upper(btrim(v.marca_raw)) END
    LEFT JOIN public.modelos_master_v01 m ON m.modelo_id=coalesce(p.modelo_id,a.model_id)
    LEFT JOIN owner_region o ON o.vin_resuelto=upper(btrim(v.vin)) AND o.fecha=v.fecha_inscripcion_rvm
    WHERE v.fecha_inscripcion_rvm IS NOT NULL AND v.canal_salida IN ('DEALER','TIENDA_PROPIA') AND v.vendido=true
    GROUP BY 1,2,3,4,5,6,7,8,9,10
    )
    INSERT INTO public.dealer_monthly_product_sellout_snapshots
      (period,dealer_group_id,brand,family,model_id,model,version_id,version,canal,vin_count,owner_regions)
    SELECT period,dealer_group_id,brand,family,model_id,model,version_id,version,canal,
      sum(vin_count)::int,jsonb_object_agg(region,vin_count)
    FROM regional GROUP BY 1,2,3,4,5,6,7,8,9
  `);
  const [audit] = await execute(`
    WITH detail AS (
      SELECT period,dealer_group_id,brand,sum(vin_count) AS vin_count
      FROM public.dealer_monthly_product_sellout_snapshots WHERE canal='DEALERS' GROUP BY 1,2,3
    )
    SELECT count(*) FILTER (WHERE d.vin_count IS DISTINCT FROM b.vin_count)::int AS mismatches
    FROM detail d FULL JOIN public.dealer_monthly_sellout_snapshots b USING(period,dealer_group_id,brand)
  `);
  if (!audit || Number(audit.mismatches)!==0) throw new Error('SELL_OUT_PRODUCT_RECONCILIATION_FAILED');
  const [regions] = await execute(`
    SELECT count(*) FILTER (WHERE s.vin_count IS DISTINCT FROM r.units)::int AS mismatches
    FROM public.dealer_monthly_product_sellout_snapshots s
    CROSS JOIN LATERAL (SELECT coalesce(sum(value::int),0)::int AS units
      FROM jsonb_each_text(s.owner_regions)) r
  `);
  if (!regions || Number(regions.mismatches)!==0) throw new Error('SELL_OUT_REGION_RECONCILIATION_FAILED');
  const unresolvedRegions=await execute(`SELECT period,brand,model,
    sum((owner_regions->>'Sin identificar')::int)::int AS units
    FROM public.dealer_monthly_product_sellout_snapshots
    WHERE owner_regions ? 'Sin identificar' GROUP BY 1,2,3 ORDER BY 1,2,3`);
  if(unresolvedRegions.length) console.warn('SELL_OUT_UNRESOLVED_REGIONS',JSON.stringify(unresolvedRegions));
  // RVM market uses the same monthly authority as the RVM certifier:
  // consolidated when available, otherwise the latest preliminary snapshot.
  await execute(`CREATE TABLE IF NOT EXISTS public.rvm_monthly_market_snapshots (
    period text NOT NULL, region text NOT NULL, segment text NOT NULL,
    units bigint NOT NULL, data_status text NOT NULL, snapshot_date date,
    refreshed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(period,region,segment))`);
  // Keep the published monthly/region/segment grain and its existing readers.
  await execute(`ALTER TABLE public.rvm_monthly_market_snapshots
    ADD COLUMN IF NOT EXISTS brand_models jsonb NOT NULL DEFAULT '[]'::jsonb`);
  await execute('DELETE FROM public.rvm_monthly_market_snapshots');
  await execute(`
    WITH authority AS (
      SELECT date_trunc('month',fecha)::date AS month,
        bool_or(data_status='CONSOLIDATED') AS consolidated,
        max(snapshot_date) FILTER (WHERE data_status='PRELIMINARY') AS snapshot
      FROM public.rvm_raw WHERE fecha >= '2025-01-01'
        AND data_status IN ('CONSOLIDATED','PRELIMINARY') GROUP BY 1
    ), products AS (
    SELECT to_char(a.month,'YYYY-MM') AS period,
      coalesce(nullif(upper(btrim(r.region_propietario)),''),'Sin identificar') AS region,
      coalesce(nullif(upper(btrim(r.descripcion_segmento)),''),'Sin identificar') AS segment,
      coalesce(nullif(upper(btrim(r.marca)),''),'Sin identificar') AS brand,
      coalesce(nullif(upper(btrim(r.modelo_homologado)),''),'Sin identificar') AS model,
      coalesce(sum(r.cantidad),0)::bigint AS units,
      CASE WHEN a.consolidated THEN 'CONSOLIDATED' ELSE 'PRELIMINARY' END AS data_status,
      CASE WHEN NOT a.consolidated THEN a.snapshot END AS snapshot_date
    FROM public.rvm_raw r JOIN authority a ON date_trunc('month',r.fecha)::date=a.month
    WHERE (a.consolidated AND r.data_status='CONSOLIDATED')
       OR (NOT a.consolidated AND r.data_status='PRELIMINARY' AND r.snapshot_date=a.snapshot)
    GROUP BY 1,2,3,4,5,7,8
    )
    INSERT INTO public.rvm_monthly_market_snapshots(period,region,segment,units,data_status,snapshot_date,brand_models)
    SELECT period,region,segment,sum(units)::bigint,data_status,snapshot_date,
      jsonb_agg(jsonb_build_object('brand',brand,'model',model,'units',units) ORDER BY brand,model)
    FROM products GROUP BY 1,2,3,5,6
  `);
  // Reuse resolved product aliases. Explicit business classifications for
  // models with absent or conflicting RVM aliases are kept at publication.
  await execute(`ALTER TABLE public.dealer_monthly_product_sellout_snapshots
    ADD COLUMN IF NOT EXISTS segment text`);
  await execute(`
    WITH labels AS (
      SELECT DISTINCT upper(btrim(contexto_marca_raw)) AS brand,
        upper(btrim(valor_normalizado)) AS model,modelo_id
      FROM public.producto_aliases_v01
      WHERE fuente='rvm_raw' AND nivel='MODELO' AND estado='RESUELTO'
    ), observed AS (
      SELECT DISTINCT upper(btrim(marca)) AS brand,upper(btrim(modelo_homologado)) AS model,
        nullif(upper(btrim(descripcion_segmento)),'') AS segment
      FROM public.rvm_raw WHERE fecha >= '2025-01-01'
        AND data_status IN ('CONSOLIDATED','PRELIMINARY')
    ), resolved AS (
      SELECT l.modelo_id, CASE WHEN count(DISTINCT o.segment)=1 THEN min(o.segment) END AS segment
      FROM labels l JOIN observed o USING(brand,model) GROUP BY 1
    )
    UPDATE public.dealer_monthly_product_sellout_snapshots s SET segment=coalesce(
      CASE s.model_id WHEN 208 THEN 'VEHÍCULO COMERCIAL'
        WHEN 811 THEN 'SUV' WHEN 859 THEN 'VEHÍCULO DE PASAJEROS' WHEN 860 THEN 'SUV' END,
      (SELECT r.segment FROM resolved r WHERE r.modelo_id=s.model_id))
  `);
  return { unresolved_regions:unresolvedRegions, region_reconciliation_mismatches:0, snapshots: rows.length, vins: rows.reduce((sum, row) => sum + Number(row.vin_count), 0), product_reconciliation_mismatches:0 };
}
