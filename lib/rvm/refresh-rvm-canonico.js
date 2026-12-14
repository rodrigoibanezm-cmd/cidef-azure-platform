import { VENTAS_CONTEXT_SELECT } from '../ventas/loadVentasRows.js';
import { resolveVentasRecognition } from '../ventas/resolveVentasRecognition.js';
import { loadHistoricalSalesChannelMap, loadDealerBuyerMap, certifyRecognizedSaleCommercially } from '../ventas-commercial/buildVentasCommercialContext.js';

// RVM-first commercial identity. Source labels and every authoritative row are preserved.
const norm=x=>String(x??'').trim().toUpperCase();
const values={};for(const [i,g] of ['AJ','BKS','CLT','DMU','ENV','FW','GPX','HY','RZ'].entries())for(const c of g)values[c]=i+1;
for(const c of '0123456789')values[c]=Number(c);
const weights=[8,7,6,5,4,3,2,10,0,9,8,7,6,5,4,3,2];
const valid=v=>/^[A-HJ-NPR-Z0-9]{17}$/.test(v)&&v[8]===String([...v].reduce((s,c,i)=>s+values[c]*weights[i],0)%11).replace(/^10$/,'X');
const variants=(v,mask)=>[...new Set([...v].map((_,i)=>v.slice(0,i)+mask+v.slice(i+1)))];
function add(map,k,v){if(!map.has(k))map.set(k,new Set());map.get(k).add(v)}
export function buildResolver(vehicles, sales = new Map()){
 const exact=new Map(),missing=new Map(),sub=new Map();
 for(const v of vehicles){const k=norm(v.vin);if(!/^[A-HJ-NPR-Z0-9]{17}$/.test(k))continue;exact.set(k,v);for(const d of variants(k,''))add(missing,d,k);for(const d of variants(k,'*'))add(sub,d,k)}
 return row=>{
  const keys=[...new Set([norm(row.vin),norm(row.n_chasis)].filter(Boolean))];
  const direct=new Set(keys.filter(k=>exact.has(k))),near=new Set();
  for(const k of keys){if(exact.has(k))continue;if(k.length===16)for(const v of missing.get(k)??[])near.add(v);else if(k.length===17&&!valid(k))for(const d of variants(k,'*'))for(const v of sub.get(d)??[])near.add(v)}
  const all=new Set([...direct,...near]);
  if(all.size>1)return {estado:'AMBIGUO'};
  if(!all.size){
   const matches=keys.filter(k=>sales.has(k));
   if(matches.length>1)return {estado:'AMBIGUO'};
   if(!matches.length)return {estado:'SIN_VIN'};
   const vin=matches[0],sale=sales.get(vin);
   if(row.marca_id&&sale.marca_id&&String(row.marca_id)!==String(sale.marca_id))return {estado:'AMBIGUO'};
   const canal=sale.canal_salida==='TIENDA_PROPIA'?'RED_PROPIA':sale.canal_salida==='DEALER'?'DEALER':null;
   const tienda=canal==='RED_PROPIA'?sale.sucursal_venta_nombre:canal==='DEALER'?sale.dealer_group_nombre:null;
   return {vin_resuelto:vin,metodo:'EXACTO_SALES',canal,tienda,estado:canal&&tienda?'RESUELTO':'SIN_CANAL_TIENDA'};
  }
  const vin=[...all][0],v=exact.get(vin);
  if(!direct.size&&(!valid(vin)||!row.marca_id||String(row.marca_id)!==String(v.marca_id)))return {estado:'SIN_VIN'};
  if(direct.size&&row.marca_id&&v.marca_id&&String(row.marca_id)!==String(v.marca_id))return {estado:'AMBIGUO'};
  const metodo=direct.size?'EXACTO':keys.some(k=>variants(vin,'').includes(k))?'CARACTER_FALTANTE':'CARACTER_INCORRECTO';
  const canal=v.vendido&&v.canal_salida==='DEALER'?'DEALER':v.vendido&&v.canal_salida==='TIENDA_PROPIA'?'RED_PROPIA':null;
  const tienda=canal==='DEALER'?v.dealer:canal==='RED_PROPIA'?v.sucursal:null;
  return {vin_resuelto:vin,metodo,canal,tienda,estado:canal&&tienda?'RESUELTO':'SIN_CANAL_TIENDA'};
 };
}
// Called within the existing Derivadas stage transaction. No RAW updates.
export async function refreshRvmCanonico(execute){
 const vehicles=await execute(`SELECT v.vin,v.vendido,v.canal_salida,g.nombre_canonico AS dealer,s.nombre_canonico AS sucursal,
 coalesce(m.marca_id,a.marca_id) AS marca_id
 FROM vehiculo_canonico v LEFT JOIN dealer_groups g ON g.dealer_group_id=v.dealer_group_id
 LEFT JOIN sucursales_master s ON s.sucursal_id=v.sucursal_venta_id
 LEFT JOIN versiones_master_v01 p ON p.version_id=v.version_id LEFT JOIN modelos_master_v01 m ON m.modelo_id=p.modelo_id
 LEFT JOIN LATERAL (SELECT CASE WHEN count(DISTINCT marca_id)=1 THEN min(marca_id) END AS marca_id
 FROM producto_aliases_v01 WHERE nivel='MARCA' AND estado='RESUELTO' AND upper(btrim(valor_normalizado))=upper(btrim(v.marca_raw))) a ON true`);
 const rows=await execute(`WITH periods AS (
 SELECT date_trunc('month',fecha)::date AS period,bool_or(data_status='CONSOLIDATED') AS consolidated,max(snapshot_date) FILTER(WHERE data_status='PRELIMINARY') AS snapshot
 FROM rvm_raw WHERE fecha IS NOT NULL AND data_status IN ('CONSOLIDATED','PRELIMINARY') GROUP BY 1),
 own_models AS (SELECT DISTINCT p.modelo_id FROM vehiculo_canonico v JOIN versiones_master_v01 p ON p.version_id=v.version_id WHERE v.vendido AND v.canal_salida IN ('DEALER','TIENDA_PROPIA')),
 portfolio AS (SELECT upper(btrim(a.contexto_marca_raw)) AS marca,upper(btrim(a.valor_normalizado)) AS modelo,
 CASE WHEN count(DISTINCT m.marca_id)=1 THEN min(m.marca_id) END AS marca_id,
 CASE WHEN count(DISTINCT m.modelo_id)=1 THEN min(m.modelo_id) END AS modelo_id
 FROM producto_aliases_v01 a JOIN modelos_master_v01 m ON m.modelo_id=a.modelo_id JOIN own_models o ON o.modelo_id=m.modelo_id
 WHERE a.fuente='rvm_raw' AND a.nivel='MODELO' AND a.estado='RESUELTO' GROUP BY 1,2)
 SELECT r.vin,r.n_chasis,r.patente,r.fecha::text AS fecha,r.marca,r.modelo_homologado,r.cantidad,r.data_status,r.snapshot_date::text AS snapshot_date,r.documento_origen,r.source_row,
 a.marca_id,a.modelo_id,r.preinscrito
 FROM rvm_raw r JOIN periods p ON p.period=date_trunc('month',r.fecha)::date
 JOIN portfolio a ON a.marca=upper(btrim(r.marca)) AND a.modelo=upper(btrim(r.modelo_homologado))
 WHERE ((p.consolidated AND r.data_status='CONSOLIDATED') OR (NOT p.consolidated AND r.data_status='PRELIMINARY' AND r.snapshot_date=p.snapshot))`);
 if(!rows.length)throw Error('RVM_CANONICO_EMPTY_PORTFOLIO');
 const canonicalResolve=buildResolver(vehicles);
 const candidates=[...new Set(rows.filter(row=>canonicalResolve(row).estado==='SIN_VIN').flatMap(row=>[norm(row.vin),norm(row.n_chasis)]).filter(v=>/^[A-HJ-NPR-Z0-9]{17}$/.test(v)))];
 const known=new Set(vehicles.map(v=>norm(v.vin)));
 const sales=new Map();
 if(candidates.length){
  const sql={query:execute};
  const [source,branches,buyers,brands]=await Promise.all([
   execute(VENTAS_CONTEXT_SELECT+' AND upper(btrim(nro_vin_chasis)) = ANY($1::text[])',[candidates]),
   loadHistoricalSalesChannelMap(sql),loadDealerBuyerMap(sql),
   execute("SELECT upper(btrim(valor_normalizado)) AS label, min(marca_id) AS marca_id FROM producto_aliases_v01 WHERE nivel='MARCA' AND estado='RESUELTO' GROUP BY 1 HAVING count(DISTINCT marca_id)=1")
  ]);
  const brandMap=new Map(brands.map(b=>[b.label,b.marca_id]));
  for(const sale of resolveVentasRecognition(source).recognizedSales){
   const vin=norm(sale.vin);
   if(!vin||known.has(vin))continue;
   const certified=certifyRecognizedSaleCommercially(sale,new Map(),branches,buyers);
   sales.set(vin,{...certified,marca_id:brandMap.get(norm(sale.marca))??null});
  }
 }
 const resolve=buildResolver(vehicles,sales);
 const resolved=rows.map(row=>({...row,...resolve(row)}));
 // One row per source observation; do not deduplicate or discard unresolved identities.
 await execute(`CREATE TABLE IF NOT EXISTS public.rvm_canonico (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, vin text,n_chasis text,patente text,fecha date,marca text,modelo_homologado text,cantidad integer,data_status text,snapshot_date date,documento_origen text,source_row integer,marca_id bigint,modelo_id bigint,preinscrito text,
 vin_resuelto text,metodo text,canal text,tienda text,estado text NOT NULL)`);
 await execute('DELETE FROM public.rvm_canonico');
 const fields='vin,n_chasis,patente,fecha,marca,modelo_homologado,cantidad,data_status,snapshot_date,documento_origen,source_row,marca_id,modelo_id,preinscrito,vin_resuelto,metodo,canal,tienda,estado';
 for(let i=0;i<resolved.length;i+=2000)await execute(`INSERT INTO public.rvm_canonico (${fields}) SELECT ${fields} FROM jsonb_to_recordset($1::jsonb) AS x(vin text,n_chasis text,patente text,fecha date,marca text,modelo_homologado text,cantidad integer,data_status text,snapshot_date date,documento_origen text,source_row integer,marca_id bigint,modelo_id bigint,preinscrito text,vin_resuelto text,metodo text,canal text,tienda text,estado text)`,[JSON.stringify(resolved.slice(i,i+2000))]);
 const [audit]=await execute('SELECT count(*)::int AS n,coalesce(sum(cantidad),0)::bigint AS units FROM public.rvm_canonico');
 if(Number(audit.n)!==rows.length||Number(audit.units)!==rows.reduce((s,r)=>s+Number(r.cantidad??0),0))throw Error('RVM_CANONICO_RECONCILIATION_FAILED');
 const counts={};for(const row of resolved)counts[row.estado]=(counts[row.estado]??0)+1;
 return {rows:rows.length,units:Number(audit.units),coverage:counts};
}
