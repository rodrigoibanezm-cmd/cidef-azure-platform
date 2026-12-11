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
  await execute(`DELETE FROM public.dealer_monthly_product_sellout_snapshots`);
  await execute(`
    INSERT INTO public.dealer_monthly_product_sellout_snapshots
      (period,dealer_group_id,brand,family,model_id,model,version_id,version,canal,vin_count)
    SELECT to_char(v.fecha_inscripcion_rvm,'YYYY-MM'),coalesce(v.dealer_group_id,0),
      CASE
        WHEN upper(btrim(v.marca_raw)) LIKE 'FOTON%' THEN 'FOTON'
        WHEN upper(btrim(v.marca_raw)) IN ('DFM','DFLM','DONGFENG','DONG FENG','ZNA DONGFENG') THEN 'DONGFENG'
        ELSE 'UNRESOLVED'
      END,
      m.familia,coalesce(m.modelo_id,0),m.nombre_canonico,coalesce(p.version_id,0),p.nombre_canonico,
      CASE WHEN v.canal_salida='TIENDA_PROPIA' THEN 'OWN_STORES' ELSE 'DEALERS' END,
      count(DISTINCT v.vin)::int
    FROM public.vehiculo_canonico v
    LEFT JOIN public.versiones_master_v01 p ON p.version_id=v.version_id
    LEFT JOIN public.modelos_master_v01 m ON m.modelo_id=p.modelo_id
    WHERE v.fecha_inscripcion_rvm IS NOT NULL AND v.canal_salida IN ('DEALER','TIENDA_PROPIA') AND v.vendido=true
    GROUP BY 1,2,3,4,5,6,7,8,9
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
  return { snapshots: rows.length, vins: rows.reduce((sum, row) => sum + Number(row.vin_count), 0), product_reconciliation_mismatches:0 };
}
