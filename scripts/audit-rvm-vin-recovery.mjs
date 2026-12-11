// Manual diagnostic only. No production writes or changes to RVM authority.
import {getAzurePool,closeAzurePool} from '../lib/azure-postgres.js';
import {writeFileSync,mkdirSync} from 'node:fs';
import assert from 'node:assert/strict';
const norm=x=>String(x??'').trim().toUpperCase();
const chars='0123456789ABCDEFGHJKLMNPRSTUVWXYZ';
const values={};for(const [i,g] of ['AJ','BKS','CLT','DMU','ENV','FW','GPX','HY','RZ'].entries())for(const c of g)values[c]=i+1;
for(const c of '0123456789')values[c]=Number(c);
const weights=[8,7,6,5,4,3,2,10,0,9,8,7,6,5,4,3,2];
const valid=v=>/^[A-HJ-NPR-Z0-9]{17}$/.test(v)&&v[8]===String([...v].reduce((s,c,i)=>s+values[c]*weights[i],0)%11).replace(/^10$/,'X');
const deleted=v=>[...new Set([...v].map((_,i)=>v.slice(0,i)+v.slice(i+1)))];
const masks=v=>[...v].map((_,i)=>v.slice(0,i)+'*'+v.slice(i+1));
function add(map,key,vin){const old=map.get(key);if(old===undefined)map.set(key,vin);else if(old!==vin)map.set(key,null)}
function resolve(a,b,exact,missing,sub){
 const keys=[...new Set([norm(a),norm(b)].filter(Boolean))];
 const direct=new Set(keys.filter(k=>exact.has(k)));
 if(direct.size>1)return {method:'AMBIGUOUS'};
 const candidates=new Set();let ambiguous=false;
 for(const k of keys){
  if(exact.has(k)){candidates.add(k);continue}
  if(k.length===16&&missing.has(k)){const v=missing.get(k);if(v)candidates.add(v);else ambiguous=true}
  if(k.length===17&&!valid(k))for(const m of masks(k)){if(!sub.has(m))continue;const v=sub.get(m);if(v)candidates.add(v);else ambiguous=true}
 }
 if(ambiguous||candidates.size>1)return {method:'AMBIGUOUS'};
 if(candidates.size!==1)return null;
 const vin=[...candidates][0];return {vin,method:direct.size?'EXACTO':keys.some(k=>deleted(vin).includes(k))?'CARACTER_FALTANTE':'CARACTER_INCORRECTO'};
}
const testVin='LVAV2JVB3SE324279',testMissing=new Map(),testSub=new Map();
assert.ok(valid(testVin));for(const k of deleted(testVin))add(testMissing,k,testVin);for(const k of masks(testVin))add(testSub,k,testVin);
assert.equal(resolve('', 'LVAV2JVBSE324279',new Set([testVin]),testMissing,testSub).vin,testVin);
assert.equal(resolve('3',testVin,new Set([testVin]),testMissing,testSub).method,'EXACTO');
const substitute='LVAV2JVB9PE301256';const sm=new Map();for(const k of masks(substitute))add(sm,k,substitute);assert.equal(resolve('LVAV2HVB9PE301256','',new Set([substitute]),new Map(),sm)?.vin,substitute);
const csv=(rows,fields)=>[fields.join(','),...rows.map(r=>fields.map(k=>'"'+String(r[k]??'').replaceAll('"','""')+'"').join(','))].join('\n')+'\n';
const client=await getAzurePool().connect();
try{
 await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
 await client.query("SET LOCAL statement_timeout='480s'");
 const {rows:vehicles}=await client.query(`SELECT vin,marca_raw,modelo_raw,dealer_group_id,fecha_venta_reconocida::date AS factura,fecha_inscripcion_rvm, vendido AND canal_salida='DEALER' AND fecha_inscripcion_rvm IS NULL AS candidate FROM vehiculo_canonico`);
 const exact=new Set(vehicles.map(v=>norm(v.vin))),missing=new Map(),sub=new Map(),targets=new Map(),groups=new Map();
 // Index the entire canonical universe, not merely unsold dealer candidates.
 // Invalid canonical VINs also block unique approximate matches.
 for(const v of vehicles){const k=norm(v.vin);if(k.length===17){for(const d of deleted(k))add(missing,d,k);for(const m of masks(k))add(sub,m,k)}if(v.candidate){targets.set(k,v);const g=String(v.dealer_group_id??'0');const s=groups.get(g)??{dealer_group_id:g,stock_actual:0,recuperados:0};s.stock_actual+=v.factura?1:0;groups.set(g,s)}}
 const brandKey=x=>norm(x).replace(/[^A-Z0-9]/g,'');
 const brandAliases=(await client.query("SELECT valor_raw,marca_id FROM producto_aliases_v01 WHERE nivel='MARCA' AND estado='RESUELTO' UNION SELECT nombre_canonico,marca_id FROM marcas_master_v01")).rows;
 const brandMap=new Map();for(const a of brandAliases)add(brandMap,brandKey(a.valor_raw),String(a.marca_id));
 // Only fetch RVM records sharing a candidate's final six characters OR first eleven.
 // For one edit, at least one of these blocks survives unchanged; also retain exact matches.
 const keys=[...targets.keys()];
 const prefixes=[...new Set(keys.map(k=>k.slice(0,10)))],suffixes=[...new Set(keys.map(k=>k.slice(-6)))];
 const {rows:rvm}=await client.query(`WITH periods AS (SELECT date_trunc('month',fecha)::date AS period,bool_or(data_status='CONSOLIDATED') AS consolidated,max(snapshot_date) FILTER(WHERE data_status='PRELIMINARY') AS snapshot FROM rvm_raw WHERE fecha IS NOT NULL AND data_status IN ('CONSOLIDATED','PRELIMINARY') GROUP BY 1)
 SELECT r.vin,r.n_chasis,r.patente,r.fecha::text,r.marca,r.modelo_homologado,r.data_status
 FROM rvm_raw r JOIN periods p ON p.period=date_trunc('month',r.fecha)::date
 WHERE ((p.consolidated AND r.data_status='CONSOLIDATED') OR (NOT p.consolidated AND r.data_status='PRELIMINARY' AND r.snapshot_date=p.snapshot))
 AND upper(btrim(coalesce(r.preinscrito,'')))='NO'
 AND (left(upper(btrim(r.vin)),10)=ANY($1::text[]) OR left(upper(btrim(r.n_chasis)),10)=ANY($1::text[]) OR right(upper(btrim(r.vin)),6)=ANY($2::text[]) OR right(upper(btrim(r.n_chasis)),6)=ANY($2::text[]) OR left(upper(btrim(r.vin)),10)=ANY($3::text[]) OR left(upper(btrim(r.n_chasis)),10)=ANY($3::text[]))`,[prefixes,suffixes,[...new Set(keys.flatMap(k=>deleted(k).map(d=>d.slice(0,10))))]]);
 const evidence=new Map(),ambiguous=[];let incompatible=0;
 for(const r of rvm){const hit=resolve(r.vin,r.n_chasis,exact,missing,sub);if(!hit)continue;if(hit.method==='AMBIGUOUS'){ambiguous.push(r);continue}const v=targets.get(hit.vin);if(!v)continue;
 const bm=brandMap.get(brandKey(v.marca_raw)),br=brandMap.get(brandKey(r.marca));
 if(hit.method!=='EXACTO'&&(!valid(hit.vin)||!bm||bm!==br)){incompatible++;continue}
 const row={vin:hit.vin,metodo:hit.method,dealer_group_id:v.dealer_group_id,factura:v.factura?.toISOString?.().slice(0,10)??v.factura,marca_erp:v.marca_raw,modelo_erp:v.modelo_raw,vin_rvm:r.vin,n_chasis:r.n_chasis,patente:r.patente,fecha:r.fecha,marca_rvm:r.marca,modelo_rvm:r.modelo_homologado,data_status:r.data_status};
 const list=evidence.get(hit.vin)??[];list.push(row);evidence.set(hit.vin,list)}
 const recovered=[],conflicts=[];const rank={EXACTO:0,CARACTER_FALTANTE:1,CARACTER_INCORRECTO:2};
 for(const [vin,list] of evidence){const plates=new Set(list.map(r=>norm(r.patente)).filter(Boolean));if(plates.size>1){conflicts.push(...list);continue}list.sort((a,b)=>rank[a.metodo]-rank[b.metodo]||a.fecha.localeCompare(b.fecha));const row=list[0];recovered.push(row);if(targets.get(vin).factura)groups.get(String(row.dealer_group_id??'0')).recuperados++}
 const dealers=(await client.query('SELECT dealer_group_id,nombre_canonico FROM dealer_groups')).rows;const names=new Map(dealers.map(d=>[String(d.dealer_group_id),d.nombre_canonico]));
 const summary=[...groups.values()].map(g=>({...g,dealer:names.get(g.dealer_group_id)??'Sin identificar',stock_simulado:g.stock_actual-g.recuperados})).sort((a,b)=>b.recuperados-a.recuperados);
 const counts={};for(const r of recovered)counts[r.metodo]=(counts[r.metodo]??0)+1;
 mkdirSync('audit-rvm',{recursive:true});const fields=['vin','metodo','dealer_group_id','factura','marca_erp','modelo_erp','vin_rvm','n_chasis','patente','fecha','marca_rvm','modelo_rvm','data_status'];
 writeFileSync('audit-rvm/recuperados.csv',csv(recovered,fields));writeFileSync('audit-rvm/conflictos.csv',csv(conflicts,fields));writeFileSync('audit-rvm/ambiguos.csv',csv(ambiguous,['vin','n_chasis','patente','fecha','marca','modelo_homologado','data_status']));writeFileSync('audit-rvm/dealers.csv',csv(summary,['dealer_group_id','dealer','stock_actual','recuperados','stock_simulado']));
 const totals={candidates:targets.size,canonical:vehicles.length,rvm_candidates:rvm.length,recovered:recovered.length,methods:counts,ambiguous_rvm_rows:ambiguous.length,conflicting_evidence_rows:conflicts.length,incompatible_brand_or_checksum:incompatible,stock_actual:summary.reduce((s,g)=>s+g.stock_actual,0),stock_simulado:summary.reduce((s,g)=>s+g.stock_simulado,0)};
 writeFileSync('audit-rvm/resumen.json',JSON.stringify(totals,null,2));console.log(JSON.stringify(totals,null,2));
}finally{await client.query('ROLLBACK').catch(()=>{});client.release();await closeAzurePool()}
