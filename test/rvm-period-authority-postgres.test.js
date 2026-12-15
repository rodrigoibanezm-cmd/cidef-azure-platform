import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { syncVehiculosFromRvm } from '../lib/rvm/sync-vehiculos-rvm.js';
import { syncVehiculosFromRvm as salesSync } from '../src/loaders/sales/sync-vehiculos-rvm.js';
import { refreshDealerSellout } from '../lib/data-floor/refreshDealerSellout.js';

test('RVM authority, stale preliminary removal, historical safety, SELL_OUT and idempotence', async () => {
  const url = process.env.PG_TEST_DATABASE_URL;
  assert.ok(url, 'Dedicated PostgreSQL fixture required');
  const target = new URL(url);
  assert.ok(['localhost','127.0.0.1'].includes(target.hostname) && target.pathname === '/fixture', 'Fixture only');
  const client = new pg.Client({connectionString:url});
  await client.connect();
  const execute = async (sql, params=[]) => (await client.query(sql,params)).rows;
  try {
    await execute('BEGIN');
    // Prior SALES fixture leaves tables behind; isolate this test transactionally.
    await execute('DROP TABLE IF EXISTS public.rvm_monthly_market_snapshots, public.producto_aliases_v01, public.vehiculos_raw, public.rvm_raw, public.rvm_canonico, public.vehiculo_canonico, public.dealer_monthly_sellout_snapshots, public.dealer_monthly_product_sellout_snapshots, public.versiones_master_v01, public.modelos_master_v01');
    await execute('CREATE TABLE public.vehiculos_raw (vin_chasis text PRIMARY KEY)');
    await execute('CREATE TABLE public.rvm_raw (vin text, n_chasis text, fecha date, patente text, data_status text, snapshot_date date, fecha_ingesta timestamptz)');
    await execute('CREATE TABLE public.vehiculo_canonico (vin text PRIMARY KEY, fecha_inscripcion_rvm date, dealer_group_id bigint, marca_raw text, canal_salida text, vendido boolean, version_id bigint, modelo_raw text, producto_conflicto boolean)');
    await execute('CREATE TABLE public.modelos_master_v01 (modelo_id bigint PRIMARY KEY, familia text, nombre_canonico text)');
    await execute('CREATE TABLE public.versiones_master_v01 (version_id bigint PRIMARY KEY, modelo_id bigint, nombre_canonico text)');
    await execute("INSERT INTO public.modelos_master_v01 VALUES (1,'TRUCK','G7')");
    await execute("INSERT INTO public.versiones_master_v01 VALUES (1,1,'V1'),(2,1,'V2')");
    await syncVehiculosFromRvm(execute,{onlyChanged:true});
    await execute(`INSERT INTO public.vehiculos_raw(vin_chasis,fecha_inscripcion_rvm,patente_rvm,rvm_data_status) VALUES
      ('A','2026-10-01','OLD','PRELIMINARY'), ('B','2026-10-01','OLD','PRELIMINARY'),
      ('C','2026-11-01','OLD','PRELIMINARY'), ('D','2026-11-01','OLD','PRELIMINARY'),
      ('E','2026-09-01','KEEP','CONSOLIDATED'), ('F','2026-08-01','KEEP','PRELIMINARY'),
      ('G',NULL,NULL,NULL), ('H','2026-10-01','OLD','PRELIMINARY')`);
    await execute(`INSERT INTO public.rvm_raw VALUES
      ('A',NULL,'2026-10-01','OLD','PRELIMINARY','2026-10-18',now()),
      ('B',NULL,'2026-10-02','NEW','CONSOLIDATED',NULL,now()),
      ('C',NULL,'2026-11-01','OLD','PRELIMINARY','2026-11-10',now()),
      ('D',NULL,'2026-11-03','NEW','PRELIMINARY','2026-11-20',now()),
      ('E',NULL,'2026-11-04','NEW','PRELIMINARY','2026-11-20',now()),
      (NULL,'G','2026-10-05','NEW','CONSOLIDATED',NULL,now()),
      ('H',NULL,'2026-11-05','NEW','PRELIMINARY','2026-11-20',now())`);
    await execute("INSERT INTO public.vehiculo_canonico(vin,fecha_inscripcion_rvm,dealer_group_id,marca_raw,canal_salida,vendido,version_id) SELECT vin_chasis,fecha_inscripcion_rvm,1,'FOTON','DEALER',true,CASE WHEN vin_chasis IN ('B','D','E') THEN 1 WHEN vin_chasis IN ('G','H') THEN 2 ELSE NULL END FROM public.vehiculos_raw");
    assert.equal((await syncVehiculosFromRvm(execute,{onlyChanged:true})).rows_updated,6);
    const rows = await execute("SELECT vin_chasis,fecha_inscripcion_rvm::text AS date,rvm_data_status AS status,patente_rvm AS plate FROM public.vehiculos_raw ORDER BY vin_chasis");
    assert.deepEqual(rows.map(r=>[r.vin_chasis,r.date,r.status,r.plate]),[
      ['A',null,null,null],['B','2026-10-02','CONSOLIDATED','NEW'],
      ['C',null,null,null],['D','2026-11-03','PRELIMINARY','NEW'],
      ['E','2026-09-01','CONSOLIDATED','KEEP'],['F','2026-08-01','PRELIMINARY','KEEP'],
      ['G','2026-10-05','CONSOLIDATED','NEW'],['H','2026-11-05','PRELIMINARY','NEW']]);
    assert.equal((await salesSync(execute,{onlyChanged:true})).rows_updated,0);
    // Execute the actual canonical date update extracted from its existing refresh module.
    const {readFile} = await import('node:fs/promises');
    const source = await readFile(new URL('../lib/canonical/refresh-vehiculo-canonico-v01.js',import.meta.url),'utf8');
    const statement = source.match(/WITH synced AS \(\s*UPDATE public\.vehiculo_canonico[\s\S]*?SELECT count\(\*\)::int AS updated FROM synced/);
    assert.ok(statement);
    assert.equal((await execute(statement[0]))[0].updated,6);
    // Simulate authoritative canonical RVM observations, including chassis-only matches.
    await execute('ALTER TABLE public.rvm_raw ADD COLUMN documento_origen text, ADD COLUMN source_row integer, ADD COLUMN region_propietario text, ADD COLUMN marca text, ADD COLUMN modelo_homologado text, ADD COLUMN descripcion_segmento text, ADD COLUMN cantidad integer');
    await execute(`UPDATE public.rvm_raw SET documento_origen='fixture',
      source_row=ascii(coalesce(vin,n_chasis)),
      region_propietario=CASE coalesce(vin,n_chasis) WHEN 'B' THEN 'Valparaíso' WHEN 'G' THEN 'VALPARAÍSO' WHEN 'D' THEN 'MAULE' WHEN 'H' THEN 'MAULE' ELSE 'ATACAMA' END`);
    await execute(`CREATE TABLE public.rvm_canonico AS
      SELECT coalesce(vin,n_chasis) AS vin_resuelto,fecha,documento_origen,source_row,data_status,snapshot_date
      FROM public.rvm_raw WHERE coalesce(vin,n_chasis) IN ('B','D','H')`);
    await execute("UPDATE public.rvm_raw SET marca='FOTON',modelo_homologado='FOTON G7',descripcion_segmento='CAMIONETA',cantidad=1");
    // Another brand is included in the market, not in the CIDEF numerator.
    await execute(`INSERT INTO public.rvm_raw(fecha,data_status,snapshot_date,region_propietario,marca,modelo_homologado,descripcion_segmento,cantidad)
      VALUES ('2026-10-02','CONSOLIDATED',NULL,'VALPARAÍSO','OTHER','PICKUP','CAMIONETA',3),
      ('2026-10-02','CONSOLIDATED',NULL,'VALPARAÍSO','OTHER','SUV','SUV',4)`);
    await execute('CREATE TABLE public.producto_aliases_v01 (contexto_marca_raw text,valor_normalizado text,modelo_id bigint,fuente text,nivel text,estado text,valor_raw text)');
    await execute("INSERT INTO public.producto_aliases_v01 VALUES ('FOTON','FOTON G7',1,'rvm_raw','MODELO','RESUELTO','FOTON G7'),('FOTON','G7 TEST',1,'ventas_raw','MODELO','RESUELTO','G7 TEST')");
    await execute("UPDATE public.vehiculo_canonico SET modelo_raw='G7 TEST' WHERE vin='F'");
    // Exercise migration of the existing table without changing its primary key.
    await execute(`CREATE TABLE public.rvm_monthly_market_snapshots (
      period text NOT NULL,region text NOT NULL,segment text NOT NULL,
      units bigint NOT NULL,data_status text NOT NULL,snapshot_date date,
      refreshed_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(period,region,segment))`);
    const publication=await refreshDealerSellout(execute);
    assert.deepEqual(await execute(`SELECT period,segment,sum(units)::int AS units
      FROM public.rvm_monthly_market_snapshots GROUP BY 1,2 ORDER BY 1,2`),[
      {period:'2026-10',segment:'CAMIONETA',units:5},
      {period:'2026-10',segment:'SUV',units:4},
      {period:'2026-11',segment:'CAMIONETA',units:3}]);
    assert.deepEqual(await execute(`SELECT p.brand,p.model,sum(p.units)::int AS units
      FROM public.rvm_monthly_market_snapshots s
      CROSS JOIN LATERAL jsonb_to_recordset(s.brand_models) AS p(brand text,model text,units bigint)
      WHERE s.period='2026-10' AND s.region='VALPARAÍSO' AND s.segment='CAMIONETA'
      GROUP BY 1,2 ORDER BY 1,2`),[
      {brand:'FOTON',model:'FOTON G7',units:2},{brand:'OTHER',model:'PICKUP',units:3}]);
    const marketAudit=await execute(`SELECT count(*)::int AS mismatches
      FROM public.rvm_monthly_market_snapshots s
      WHERE s.units IS DISTINCT FROM (SELECT sum(p.units) FROM jsonb_to_recordset(s.brand_models) AS p(units bigint))`);
    assert.equal(marketAudit[0].mismatches,0);
    assert.deepEqual(await execute("SELECT segment,sum(vin_count)::int AS units FROM public.dealer_monthly_product_sellout_snapshots GROUP BY 1 ORDER BY segment NULLS LAST"),[
      {segment:'CAMIONETA',units:6}]);
    assert.equal(publication.region_reconciliation_mismatches,0);
    // G is recovered via chassis directly from authoritative RAW, even without a canonical RVM row.
    // E and F have retained historical dates without source rows; report rather than invent regions.
    assert.equal(publication.unresolved_regions.reduce((n,r)=>n+r.units,0),2);
    assert.deepEqual(await execute(`SELECT region,sum(units::int)::int AS n
      FROM public.dealer_monthly_product_sellout_snapshots
      CROSS JOIN LATERAL jsonb_each_text(owner_regions) AS r(region,units)
      GROUP BY region ORDER BY region COLLATE "C"`),[
      {region:'MAULE',n:2},{region:'Sin identificar',n:2},{region:'VALPARAÍSO',n:2}]);
    assert.deepEqual(await execute("SELECT period,vin_count FROM public.dealer_monthly_sellout_snapshots ORDER BY period"),[
      {period:'2026-08',vin_count:1},{period:'2026-09',vin_count:1},
      {period:'2026-10',vin_count:2},{period:'2026-11',vin_count:2}]);
    assert.deepEqual(await execute("SELECT version_id::int AS version_id,sum(vin_count)::int AS n FROM public.dealer_monthly_product_sellout_snapshots GROUP BY 1 ORDER BY 1"),[
      {version_id:0,n:1},{version_id:1,n:3},{version_id:2,n:2}]);
    const marketBefore=await execute('SELECT period,region,segment,brand_models FROM public.rvm_monthly_market_snapshots ORDER BY 1,2,3');
    assert.equal((await refreshDealerSellout(execute)).product_reconciliation_mismatches,0);
    assert.deepEqual(await execute('SELECT period,region,segment,brand_models FROM public.rvm_monthly_market_snapshots ORDER BY 1,2,3'),marketBefore);
  } finally { await client.query('ROLLBACK'); await client.end(); }
});
