// Invalidation only. All commercial output still comes from the existing MCP
// contracts. Reuse P1's captured preparation and field mapping to fingerprint
// the actual SALES slice, including LAST recognition at each historical cutoff.
import { prepareSalesInput } from '../data-floor/sales/preparation.js';
import { field, match } from '../data-floor/sales/dataset.js';
import { FIELDS } from '../data-floor/sales/contract.js';
import { FORUM_FROM, DEALER_IDENTITY_JOINS, DEALER_GROUP_SQL, STORE_IDENTITY_JOIN, NETWORK_SQL } from '../data-floor/forum/query.js';
import { NETWORKS } from './projection.js';
import { digest, bundleKey, periodsFor, sourceCutoffs } from './incremental.js';

const identityTables=['sucursales_master','dealers_master','dealer_groups','dealer_aliases',
  'sucursal_aliases','producto_aliases_v01','marcas_master_v01','modelos_master_v01',
  'versiones_master_v01','personas_master','persona_aliases','persona_roles','persona_sucursal'];
// The signature includes unresolved raw operations. A later identity correction
// moves an operation from unresolved to resolved in the affected month/network.
export function forumInputsFor(rows,network,period,cutoff) {
  const inputs=[];
  for(const r of rows){
    if(r.network!==network)continue;
    const identity=network==='OWN_STORES'
      ? [r.brand_id,r.brand_label,r.sucursal,r.store_id,r.store_label]
      : [r.brand_id,r.brand_label,r.dealer_group_id,r.dealer_label,r.dealer_candidates];
    if(r.fecha_cotizacion?.startsWith(period+'-')&&r.fecha_cotizacion<=cutoff)
      inputs.push(['QUOTATION',r.numero_operacion,r.fecha_cotizacion,r.estado_actual,identity]);
    if(r.has_curse_evidence&&r.fecha_curse?.startsWith(period+'-')&&r.fecha_curse<=cutoff)
      inputs.push(['CURSE',r.numero_operacion,r.fecha_curse,r.ufi_curse,identity]);
  }
  return inputs;
}

export function salesIdentityInputs(rows,maps,customers,financeRows,cutoff,network) {
  const ids={brands:'brand_id',groups:'dealer_group_id',models:'model_id',sellers:'seller_id'};
  const labels=Object.fromEntries(Object.entries(ids).map(([catalog,fieldName])=>[
    catalog,[...new Set((catalog==='groups'&&network!=='DEALERS'?[]:rows)
      .map(r=>String(r[fieldName])))].sort().map(id=>[id,maps[catalog][id]??null])]));
  const vins=new Set(rows.map(r=>String(r.vin??'').trim().toUpperCase()).filter(Boolean));
  return {labels,metadata:rows.map(r=>[r.vin,customers.get(r.vin)||'']),
    finance:financeRows.filter(r=>r.periodo<=cutoff.slice(0,7) &&
      vins.has(String(r.vin??'').trim().toUpperCase()))};
}

export async function captureDependencies(client,{year,cutoffs,engine}) {
  const periods=periodsFor(year,cutoffs);
  const {rows:[financeTable]}=await client.query("SELECT to_regclass('public.finanzas_ventas')::text AS name");
  const financeRows=financeTable.name?(await client.query(
    "SELECT f.periodo,f.fila_excel,f.vin,f.cantidad,f.fecha_documento::text,f.numero_documento,a.sha256 FROM public.finanzas_ventas f JOIN public.finanzas_cierre_archivos a USING(periodo) ORDER BY f.periodo,f.fila_excel")).rows:[];
  const financePeriods=[...new Set(financeRows.map(r=>r.periodo))];
  const prepared=await prepareSalesInput();
  const identities={};
  for(const table of identityTables){
    const {rows:[r]}=await client.query(`SELECT count(*)::int n,md5(coalesce(string_agg(h,'' ORDER BY h),'')) hash FROM (SELECT md5(t::text) h FROM public.${table} t) q`);
    identities[table]=r;
  }
  const {rows:[definition]}=await client.query("SELECT pg_get_viewdef('public.forum_funnel_universe_v01'::regclass,true) definition");
  const maps={};
  for(const [key,query] of Object.entries({brands:'SELECT marca_id::text id,nombre_canonico label FROM marcas_master_v01',groups:'SELECT dealer_group_id::text id,nombre_canonico label FROM dealer_groups',models:'SELECT modelo_id::text id,nombre_canonico label FROM modelos_master_v01',sellers:'SELECT persona_id::text id,nombre_canonico label FROM personas_master'}))maps[key]=Object.fromEntries((await client.query(query)).rows.map(r=>[r.id,r.label]));
  const customerRows=(await client.query(`SELECT DISTINCT ON(upper(btrim(vin_chasis))) upper(btrim(vin_chasis)) vin,rut FROM vehiculos_raw WHERE nullif(btrim(vin_chasis),'') IS NOT NULL ORDER BY upper(btrim(vin_chasis)),fecha_factura DESC NULLS LAST`)).rows;
  const customers=new Map(customerRows.map(r=>[r.vin,r.rut]));
  // Hash only inputs used by dated FORUM measures, excluding ingestion timestamps
  // and repeated snapshot evidence counts. This SELECT computes no KPI.
  // Apply the same P1 joins used by FORUM observations and the dealer UFI pivot.
  // Keep all matching dealer candidates: P1's dealer alias lateral has LIMIT 1
  // without ordering, so adding an alternative must also invalidate its label.
  const forumRows=(await client.query(`SELECT numero_operacion,fecha_cotizacion::text,fecha_curse::text,
    estado_actual,has_curse_evidence,ufi_curse,distribuidor,sucursal,modelo_vehiculo,version_vehiculo,
    ${NETWORK_SQL} AS network,forum_product.brand_id::text AS brand_id,
    forum_brand.nombre_canonico AS brand_label,forum_store.sucursal_id::text AS store_id,
    forum_store.nombre_canonico AS store_label,
    coalesce(forum_dealer_group.dealer_group_id,forum_dealer_direct.dealer_group_id)::text AS dealer_group_id,
    ${DEALER_GROUP_SQL} AS dealer_label,forum_dealer_candidates.candidates AS dealer_candidates
    FROM ${FORUM_FROM} ${DEALER_IDENTITY_JOINS} ${STORE_IDENTITY_JOIN}
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_array(da.dealer_id,g.dealer_group_id,g.nombre_canonico)
        ORDER BY da.dealer_id,g.dealer_group_id,g.nombre_canonico) AS candidates
      FROM dealer_aliases da
      JOIN dealers_master d ON d.dealer_id=da.dealer_id
      JOIN dealer_groups g ON g.dealer_group_id=d.dealer_group_id
      WHERE da.fuente='forum_funnel' AND da.tipo_alias='distribuidor'
        AND da.validated=true AND da.valor_normalizado=master_norm(distribuidor::text)
    ) forum_dealer_candidates ON true
    ORDER BY numero_operacion`)).rows;
  const forum_signatures={};
  for(const network of NETWORKS)for(const period of periods){
    const cutoff=sourceCutoffs(period,cutoffs).forum;
    forum_signatures[bundleKey({network,period})]=digest({
      // A changed view definition may change P1's meaning even if today's rows match.
      definition,cutoff,inputs:forumInputsFor(forumRows,network,period,cutoff)});
  }
  const sales_signatures={}, sales_facts={};
  for(const network of NETWORKS)for(const period of periods){
    const cutoff=sourceCutoffs(period,cutoffs).sales;
    const certified=prepared.recognize({commercial_universe:network,cutoff_date:cutoff});
    if(!certified.u.validation.valid)throw new Error('SALES_INVALIDATION_NOT_CERTIFIED');
    const facts=certified.base.filter(row=>match(row,'date_from',year+'-01-01'));
    const rows=facts.map(row=>Object.fromEntries(FIELDS.map(k=>[k,field(row,k)])));
    const key=bundleKey({network,period});
    sales_facts[key]=rows;
    sales_signatures[key]=digest({
      cutoff,rows,network:facts.map(row=>certified.network(row)),
      validation:certified.u.validation,warnings:certified.u.warnings,
      ...salesIdentityInputs(rows,maps,customers,financeRows,cutoff,network)});
  }
  const guard=digest({prepared:prepared.content_fingerprint,identities,definition,forumRows,customerRows,financeRows,cutoffs,engine});
  return {engine,year,cutoffs,periods,maps,customers,sales_signatures,forum_signatures,sales_facts,financePeriods,guard};
}
