import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { refreshNotaVentaCanonicoV01 } from '../lib/canonical/refresh-nota-venta-canonico-v01.js';
import { guardNvPreviewStatement } from '../lib/canonical/nv-preview-query-guard.js';
import { readNvSalesforceCandidates } from '../lib/canonical/nv-salesforce-candidates.js';

const cutoff='2026-12-29';
const serial=(date)=>String((Date.parse(date)-Date.parse('1899-12-30'))/86400000);
const creation=serial('2026-12-20')+'.5', old=serial('2023-12-20')+'.5';
const sf={status:'COMPLETE_VISIBLE_LEADS',from:'2026-09-30',rows:[
 {id:'00Q000000000001AAA',opportunity_id:'006000000000001AAA',rut:'12.345.678-5',name:'CLIENT A',company:null,
 created_at:'2026-12-20T15:00:00.000Z',origin:'Web',lead_status:'Converted'}]};
const missing={status:'SF_CREDENTIALS_UNAVAILABLE',from:'2026-09-30',rows:[]};
const a='LVAV2JVB4TE322929',b='LVAV2JVB4TE322930';
const fields='nota_de_venta fecha_creacion_nv nro_operacion chasis cliente razon_social desc_sucursal_vta vendedor desc_mae_marca modelo modelo_comercial esta_autorizado esta_pendiente_entrega factura numero_recibo importe precio_vta_pesos_con_iva entidad_financiera etapa'.split(' ');

test('canonical NV separates reused numbers, dedupes receipts and does not certify external candidates',async t=>{
 if(!process.env.PG_TEST_DATABASE_URL)return t.skip('Isolated PostgreSQL required');
 const client=new pg.Client({connectionString:process.env.PG_TEST_DATABASE_URL});
 await client.connect();
 const exec=async(sql,params=[])=> (await client.query(sql,params)).rows;
 const insert=async(overrides={})=>{
   const row={nota_de_venta:'100',fecha_creacion_nv:creation,nro_operacion:'O1',chasis:a,cliente:'12345678',razon_social:'CLIENT A',
     desc_sucursal_vta:'STORE A',vendedor:'SELLER A',desc_mae_marca:'FOTON',modelo:'G7 2.0 LITE',modelo_comercial:'G7 V',
     esta_autorizado:'TRUE',esta_pendiente_entrega:'TRUE',factura:'FVE - X-1-1234',numero_recibo:'555',importe:'100000',
     precio_vta_pesos_con_iva:'15000000',entidad_financiera:'FORUM',etapa:'PATIO',...overrides};
   await exec(`INSERT INTO public.notas_venta_raw VALUES (${fields.map((_,i)=>'$'+(i+1)).join(',')})`,fields.map(k=>row[k]));
 };
 try{
  await exec('BEGIN');
  await exec(`CREATE TABLE public.notas_venta_raw (${fields.map(x=>x+' text').join(',')});
  CREATE TABLE public.sucursal_aliases(fuente text,valor_raw text,sucursal_id bigint,validated boolean);
  CREATE TABLE public.persona_aliases(valor_raw text,persona_id bigint,validated boolean);
  CREATE TABLE public.personas_master(usuario_canonico text,persona_id bigint,validated boolean);
  CREATE TABLE public.producto_aliases_v01(fuente text,nivel text,estado text,contexto_marca_raw text,valor_raw text,version_id bigint,modelo_id bigint);
  CREATE TABLE public.versiones_master_v01(version_id bigint,modelo_id bigint);
  CREATE TABLE public.modelos_master_v01(modelo_id bigint,nombre_canonico text);
  CREATE TABLE public.ventas_raw(id bigserial PRIMARY KEY,nro_vin_chasis text,nro_operacion text,factura text,nro_factura text,
    cliente text,fecha_factura text,id_sucursal_vta text,categoria_cliente text,razon_social text,articulo text,desc_articulo text,
    nombre_usuario text,precio_vta text,precio_vta_pesos_con_iva text,desc_sucursal_vta text,id_mae_marca text,desc_mae_marca text,
    nro_propuesta text,entidad_financiera text);
  CREATE TABLE public.vehiculos_raw(vin_chasis text,vigente text,esta_reservado text,numero_factura text,fecha_factura text);
  CREATE TABLE public.sucursales_master(id_sucursal_vta text,sucursal_id bigint,tipo_canal text,nombre_canonico text);
  INSERT INTO public.sucursales_master VALUES ('S1',1,'CIDEF','STORE A'),('S2',2,'CIDEF','STORE B');
  CREATE TABLE public.vehiculo_canonico(vin text PRIMARY KEY,producto_conflicto boolean,version_id bigint,vendido boolean,
    numero_factura text,bodega_fuente text,etapa text,fecha_eta timestamp,color_raw text,fecha_inscripcion_rvm date,
    fecha_venta_reconocida timestamp,fecha_factura timestamp);
  CREATE TABLE public.price_episode_canonico_v01(price_episode_id bigint,commercial_condition_id bigint,version_id bigint,
    vigencia_desde date,vigencia_hasta date,precio_lista numeric,precio_con_iva numeric,precio_efectivo_final_con_iva numeric,source_status text);
  CREATE TABLE public.forum_funnel_raw(snapshot_date date,numero_operacion bigint,source_type text,tipo_proceso text,
    fecha_cotizacion timestamp,fecha_precurse timestamp,fecha_curse timestamp,monto_financiado bigint,rut text,nombre_completo text,
    sucursal text,modelo_vehiculo text,version_vehiculo text);
  CREATE TABLE public.crm_sales_vin_bridge_v01(crm_id text,match_rule text,vin text,nro_operacion text,nro_factura text,status text);
  CREATE TABLE public.notas_credito_raw(nfactura text,rut text,numero text,fecha text,anulado text);
  CREATE TABLE public.nv_history_events_v01(run_hash text,nv text,source_date date,event text,payload jsonb);
  INSERT INTO public.sucursal_aliases VALUES ('notas_venta_raw','STORE A',1,true),('forum_raw','FORUM STORE',1,true);
  INSERT INTO public.persona_aliases VALUES ('SELLER A',999,true);
  INSERT INTO public.personas_master VALUES ('SELLER A',2,true);
  INSERT INTO public.producto_aliases_v01 VALUES ('notas_venta_raw','VERSION','RESUELTO','FOTON','G7 V',3,88),('forum_funnel','MODELO','RESUELTO',null,'G7',null,88);
  INSERT INTO public.versiones_master_v01 VALUES (3,88);
  INSERT INTO public.modelos_master_v01 VALUES (88,'G7');
  INSERT INTO public.ventas_raw(nro_vin_chasis,nro_operacion,factura,nro_factura,cliente,fecha_factura,id_sucursal_vta,categoria_cliente)
    VALUES ('${a}','O1','FVE - X-1-1234','1234','12345678','2026-12-21','S1','Cliente General');
  INSERT INTO public.vehiculo_canonico VALUES ('${a}',false,3,true,'1234','PATIO','AA',null,'RED','2026-12-22','2026-12-21','2026-12-21'),
    ('${b}',false,3,true,'9999','PATIO','AA',null,'WHITE',null,'2026-12-28','2026-12-28');
  INSERT INTO public.price_episode_canonico_v01 VALUES (1,10,3,'2026-12-01',null,15000000,15000000,14000000,'OK');
  INSERT INTO public.forum_funnel_raw VALUES ('2026-12-28',1,'PRECURSE','PRE CURSADA','2026-12-20','2026-12-21',null,10000000,'12.345.678-5','CLIENT A','FORUM STORE','G7','FORUM VERSION');
  INSERT INTO public.crm_sales_vin_bridge_v01 VALUES ('legacy123','EXACT','${a}','O1','1234','MATCHED');
  INSERT INTO public.notas_credito_raw VALUES ('1234','12345678','NC1','2026-12-22','FALSE');`);
  await insert();await insert(); // exact duplicate receipt row
  await insert({chasis:b, factura:null}); // same original note, second VIN; sold elsewhere is NOT original invoice
  await insert({fecha_creacion_nv:old,nro_operacion:'OLD',cliente:'99999999',razon_social:'OLD CLIENT',chasis:null,
    factura:null,numero_recibo:null,importe:null,esta_autorizado:'FALSE'});
  await insert({nota_de_venta:'101',chasis:null,factura:null,numero_recibo:'777',importe:'200',esta_autorizado:'FALSE'});
  await insert({nota_de_venta:'102',chasis:null,factura:null,numero_recibo:'777',importe:'200',esta_autorizado:'FALSE'});
  await exec(`INSERT INTO public.nv_history_events_v01 VALUES ('ref','100','2026-12-21','STATE_CHANGED',$1::jsonb)`,
    [JSON.stringify({rows:[{fecha_creacion_nv:creation,esta_autorizado:'TRUE',numero_recibo:'555',importe:'100000'}]})]);
  await exec('COMMIT');
  const refresh=async(salesforce)=>{await exec('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {const out=await refreshNotaVentaCanonicoV01({cutoff,execute:exec,salesforce,historyRun:'ref'});await exec('COMMIT');return out;}
    catch(e){await exec('ROLLBACK');throw e;}};
  const result=await refresh(sf);
  assert.equal(result.notes,4);assert.equal(result.unique_notes,4);assert.equal(result.partial_abono,2);
  const rows=await exec("SELECT *,primera_autorizacion_observada::text auth_date FROM public.nota_venta_canonica_v01 ORDER BY nv_id");
  assert.equal(rows.length,4);const current=rows.find(x=>x.nv_id==='100@'+creation);
  assert.equal(current.abono_total,'100000');assert.equal(current.vin_count,2);assert.equal(current.recognized_vins,1);
  assert.equal(current.invoice_status,'PARTIALLY_INVOICED');assert.equal(current.auth_date,'2026-12-21');
  assert.equal(current.facts.receipt_count,1);assert.equal(current.forum_candidate_count,1);assert.equal(current.persona_id,'2');
  assert.equal(current.facts.forum_candidates[0].model_id,88);assert.equal(current.facts.forum_candidates[0].match_rule,'RUT_NAME_STORE_CANONICAL_MODEL_30D');
  assert.equal(current.salesforce_candidate_count,1);assert.equal(current.facts.salesforce_candidates[0].lead_id,sf.rows[0].id);
  assert.equal(current.facts.external_link_authority,'CANDIDATE_ONLY');
  assert.equal(current.facts.price_episodes.length,1);assert.equal(current.facts.legacy_crm_refs[0].legacy_crm_id,'legacy123');
  assert.equal(current.facts.credit_note_candidates[0].credit_note,'NC1');
  assert.equal(rows.find(x=>x.nv_id==='100@'+old).salesforce_candidate_count,0);
  assert.equal(rows.find(x=>x.nota_de_venta==='101').abono_total,null);
  await exec("DELETE FROM public.notas_venta_raw WHERE nota_de_venta='102'");
  await refresh(missing);
  const changed=await exec("SELECT nota_de_venta,observed_in_raw,salesforce_source_status,salesforce_candidate_count FROM public.nota_venta_canonica_v01");
  assert.equal(changed.find(x=>x.nota_de_venta==='102').observed_in_raw,false);
  assert.ok(changed.filter(x=>x.observed_in_raw).every(x=>x.salesforce_source_status==='SF_CREDENTIALS_UNAVAILABLE'&&x.salesforce_candidate_count===0));
  await exec("UPDATE public.notas_venta_raw SET fecha_creacion_nv='bad' WHERE nota_de_venta='101'");
  await assert.rejects(()=>refresh(missing),/NV_SOURCE_IDENTITY_INVALID/);
  assert.equal((await exec('SELECT count(*)::int AS n FROM public.nota_venta_canonica_v01 WHERE observed_in_raw'))[0].n,3);
  // Current P1 recognition is the authority, not the vehicle's current invoice.
  // Keep fixtures independent of the volume case and use synthetic identities.
  await exec("UPDATE public.notas_venta_raw SET fecha_creacion_nv=$1 WHERE nota_de_venta='101'",[creation]);
  const vin=i=>'Z'+String(i).padStart(16,'0');
  const buyer='98765432', inv=n=>'FVE - X-1-'+n;
  const sale=async(i,op,number,{customer=buyer,date='2026-12-23',store='S1',category='Cliente General'}={})=>
    exec("INSERT INTO public.ventas_raw(nro_vin_chasis,nro_operacion,factura,nro_factura,cliente,fecha_factura,id_sucursal_vta,categoria_cliente) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
      [vin(i),op,inv(number),String(number),customer,date,store,category]);
  const note=async(i,op,number,extra={})=>insert({nota_de_venta:String(i),nro_operacion:op,chasis:vin(i),cliente:buyer,razon_social:'SYNTHETIC B',
    factura:inv(number),numero_recibo:String(10000+i),importe:'10000',...extra});
  // P1 resolves exact-date tie using lowest source id: winner inserted first.
  await sale(201,'R1',9201);await sale(201,'R1',8201);await note(201,'R1',8201);
  await exec("INSERT INTO public.vehiculo_canonico(vin,vendido,numero_factura,fecha_factura) VALUES($1,true,'8201','2026-12-23')",[vin(201)]);
  await exec("INSERT INTO public.crm_sales_vin_bridge_v01 VALUES ('legacy-new-invoice','EXACT',$1,'R1','9201','MATCHED')",[vin(201)]);
  await exec("INSERT INTO public.notas_credito_raw VALUES ('9201','98765432','NC-CANDIDATE','2026-12-24','FALSE')");
  // A physically stale vehicle canonical row must not block exact P1 recognition.
  await sale(202,'R2',8202);await note(202,'R2',8202);
  // Reject a later sale to a different buyer, operation or store.
  await sale(203,'R3',8203,{date:'2026-12-22'});await sale(203,'R3',9203,{customer:'11111111'});await note(203,'R3',8203);
  await sale(204,'R4',8204,{date:'2026-12-22'});await sale(204,'OTHER',9204);await note(204,'R4',8204);
  await sale(205,'R5',8205,{date:'2026-12-22'});await sale(205,'R5',9205,{store:'S2'});await note(205,'R5',8205);
  // Same cut/operation, but P1 excludes available (returned) stock.
  await sale(206,'R6',8206);await note(206,'R6',8206);
  await exec("INSERT INTO public.vehiculos_raw VALUES($1,'1','0',NULL,NULL)",[vin(206)]);
  // Future invoice cannot displace sale recognized through current cutoff.
  await sale(207,'R7',8207);await sale(207,'R7',9207,{date:'2026-12-30'});await note(207,'R7',8207);
  // One source sale cannot be attributed to two distinct NV identities.
  await sale(208,'R8',8208);await note(208,'R8',8208);
  await note(209,'R8',8208,{chasis:vin(208)});
  // Preserve exact dealer invoice; do not extend replacement rule to dealers.
  await sale(210,'R10',8210,{category:'Concesionaria'});await note(210,'R10',8210);
  await sale(211,'R11',9211,{category:'Concesionaria'});await sale(211,'R11',8211,{category:'Concesionaria'});await note(211,'R11',8211);
  // No invoice anchor and sale predates creation: fail closed.
  await sale(212,'R12',9212);await note(212,'R12',8212);
  await sale(213,'R13',8213,{date:'2026-12-19'});await note(213,'R13',8213);
  // Multiple customer identities within the same NV remain review.
  await sale(214,'R14',8214);await note(214,'R14',8214);await note(214,'R14',8214,{cliente:'22222222'});
  const existingBefore=await exec("SELECT count(*)::int AS n,max(updated_at)::text AS last FROM public.nota_venta_canonica_v01");
  await exec('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await exec(`INSERT INTO public.nota_venta_canonica_v01
    SELECT (jsonb_populate_record(NULL::public.nota_venta_canonica_v01,
      to_jsonb(b)||jsonb_build_object('nv_id',$1::text,'nota_de_venta','203',
        'fecha_creacion_origen',$2::numeric,'recognized_vins',1,'vin_count',1,
        'invoice_status','INVOICED_RECOGNIZED','facts',jsonb_build_object('lines',jsonb_build_array(
          jsonb_build_object('vin',$3::text,'recognized_sale_date','2026-12-22')))))).*
    FROM public.nota_venta_canonica_v01 b WHERE b.observed_in_raw AND b.recognized_vins>0 LIMIT 1`,
    ['203@'+creation,creation,vin(203)]);
  const previewBefore=await exec("SELECT count(*)::int AS n,max(updated_at)::text AS last FROM public.nota_venta_canonica_v01");
  const preview=await refreshNotaVentaCanonicoV01({cutoff,execute:(sql,params)=>{guardNvPreviewStatement(sql);return exec(sql,params)},salesforce:missing,historyRun:'ref',previewOnly:true});
  assert.throws(()=>guardNvPreviewStatement('UPDATE public.nota_venta_canonica_v01 SET recognized_vins=0'),/NV_PREVIEW_UNAPPROVED_STATEMENT/);
  assert.throws(()=>guardNvPreviewStatement('SELECT 1; DELETE FROM public.ventas_raw'),/NV_PREVIEW_UNAPPROVED_STATEMENT/);
  assert.equal(preview.authority,'NV_SALES_RECOGNITION_PREVIEW_NOT_PUBLISHED');
  assert.equal(preview.impact.after_recognized_notes,5);assert.equal(preview.impact.increased_notes,4);
  assert.equal(preview.impact.decreased_notes,1);
  assert.ok(preview.diagnostics.lost_links_by_reason.some(r=>r.reason==="CUSTOMER_MISMATCH"&&r.lost_links===1));
  assert.equal(preview.diagnostics.gains_by_match_rule.reduce((sum,r)=>sum+r.gained_links,0),4);
  assert.deepEqual(await exec("SELECT count(*)::int AS n,max(updated_at)::text AS last FROM public.nota_venta_canonica_v01"),previewBefore);
  await exec('ROLLBACK');
  assert.deepEqual(await exec("SELECT count(*)::int AS n,max(updated_at)::text AS last FROM public.nota_venta_canonica_v01"),existingBefore);
  const nvProof=await refresh(missing);
  const proofRows=await exec("SELECT nota_de_venta,invoice_status,recognized_vins,facts FROM public.nota_venta_canonica_v01 WHERE nota_de_venta::int BETWEEN 201 AND 214 ORDER BY nota_de_venta::int");
  const byNote=new Map(proofRows.map(r=>[Number(r.nota_de_venta),r]));
  for(const i of [201,202,207,210])assert.equal(byNote.get(i).invoice_status,'INVOICED_RECOGNIZED','case '+i);
  for(const i of [203,204,205,206,208,209,211,212,213])assert.equal(byNote.get(i).invoice_status,'INVOICE_UNRECONCILED','case '+i);
  assert.equal(byNote.get(214).invoice_status,'IDENTITY_REVIEW');
  assert.equal(byNote.get(214).recognized_vins,0);
  const rep=byNote.get(201).facts.lines[0];
  assert.equal(rep.invoice,inv(8201));assert.equal(rep.recognized_invoice,inv(9201));
  assert.equal(rep.recognized_sale_date,'2026-12-23');assert.equal(rep.vehicle_invoice_date,null);
  assert.equal(rep.recognition_match_rule,'P1_SAME_OPERATION_CUSTOMER_STORE');
  assert.equal(byNote.get(201).facts.legacy_crm_refs[0].legacy_crm_id,'legacy-new-invoice');
  assert.equal(byNote.get(201).facts.sales_recognition_authority,'P1_SALES_CURRENT_CUT');
  assert.equal(byNote.get(201).facts.credit_note_candidates[0].credit_note,'NC-CANDIDATE');
  assert.equal(byNote.get(202).facts.lines[0].recognition_match_rule,'P1_EXACT_INVOICE');
  assert.equal(byNote.get(207).facts.lines[0].recognized_invoice,inv(8207));
  assert.equal(nvProof.sales_recognition.authority,'SALES_CURRENT_CUT_RECOGNITION');
  assert.equal(nvProof.recognized_vins,5);
  await exec("DELETE FROM public.notas_venta_raw WHERE nota_de_venta::int BETWEEN 201 AND 214");
  await exec("DELETE FROM public.ventas_raw WHERE left(nro_vin_chasis,1)='Z'");
  await exec("DELETE FROM public.vehiculo_canonico WHERE left(vin,1)='Z'");
  await exec("DELETE FROM public.vehiculos_raw WHERE left(vin_chasis,1)='Z'");
  await exec("DELETE FROM public.crm_sales_vin_bridge_v01 WHERE crm_id='legacy-new-invoice'");
  await exec("DELETE FROM public.notas_credito_raw WHERE numero='NC-CANDIDATE'");
  // Real-volume regression: production observed 66,593 source rows, 48,155 NV
  // identities, 108,248 events, 6,007 FORUM snapshot rows and 36k NC rows.
  // Deliberately include dense Salesforce and history candidate populations.
  await exec("UPDATE public.notas_venta_raw SET fecha_creacion_nv=$1 WHERE nota_de_venta='101'",[creation]);
  await exec(`INSERT INTO public.notas_venta_raw
    SELECT (200000+i)::text,$1,'OP'||i,'T'||lpad(i::text,16,'0'),(10000000+i)::text,'CUSTOMER '||i,
      'STORE A','SELLER A','FOTON','G7 2.0 LITE','G7 V','TRUE','FALSE','FVE - X-1-'||(200000+i),
      (7000000+i)::text,'100000','15000000','FORUM','PATIO'
    FROM generate_series(1,48000) i`,[creation]);
  await exec(`INSERT INTO public.notas_venta_raw
    SELECT nota_de_venta,fecha_creacion_nv,nro_operacion,chasis,cliente,razon_social,desc_sucursal_vta,vendedor,
      desc_mae_marca,modelo,modelo_comercial,esta_autorizado,esta_pendiente_entrega,factura,
      (8000000+nota_de_venta::int)::text,'200000',precio_vta_pesos_con_iva,entidad_financiera,etapa
    FROM public.notas_venta_raw WHERE nota_de_venta::int BETWEEN 200001 AND 218000`);
  await exec(`INSERT INTO public.ventas_raw(nro_vin_chasis,nro_operacion,factura,nro_factura,cliente,fecha_factura,id_sucursal_vta,categoria_cliente)
    SELECT 'T'||lpad(i::text,16,'0'),'OP'||i,'FVE - X-1-'||(200000+i),(200000+i)::text,(10000000+i)::text,
      '2026-12-21','S1','Cliente General' FROM generate_series(1,48000) i`);
  await exec(`INSERT INTO public.vehiculo_canonico SELECT 'T'||lpad(i::text,16,'0'),false,3,true,(200000+i)::text,'PATIO','AA',null,'RED',null,'2026-12-21'::timestamp,'2026-12-21'::timestamp FROM generate_series(1,48000) i`);
  await exec(`INSERT INTO public.forum_funnel_raw SELECT '2026-12-28'::date,100+i,'PRECURSE','PRE CURSADA','2026-12-20'::timestamp,
    '2026-12-21'::timestamp,null,10000000,(10000000+i)::text||'-0','CUSTOMER '||i,'FORUM STORE','G7','G7 V' FROM generate_series(1,6000) i`);
  await exec(`INSERT INTO public.notas_credito_raw SELECT (200000+i)::text,(10000000+i)::text,'NC'||i,'2026-12-22','FALSE' FROM generate_series(1,36000) i`);
  await exec(`INSERT INTO public.nv_history_events_v01
    SELECT 'ref',(200000+1+(i%48000))::text,'2026-12-21'::date,'STATE_CHANGED',
     jsonb_build_object('rows',jsonb_build_array(jsonb_build_object('fecha_creacion_nv',$1::text,'esta_autorizado','TRUE','numero_recibo','555','importe','100000')))
    FROM generate_series(1,108248)i`,[creation]);
  const denseSf={...sf,rows:[...sf.rows,...Array.from({length:6000},(_,j)=>{
    const i=j+1;return {id:'00Q'+String(i).padStart(12,'0')+'AAA',rut:String(10000000+i)+'-0',
      name:'CUSTOMER '+i,created_at:'2026-12-20T15:00:00.000Z',opportunity_id:null};
  })]};
  const started=Date.now();const dense=await refresh(denseSf);const elapsed=Date.now()-started;
  console.log(JSON.stringify({event:'NV_SCALE_TEST',raw_rows:dense.raw_rows,notes:dense.notes,forum_candidates:dense.forum_candidates,
    salesforce_candidates:dense.salesforce_candidates,elapsed_ms:elapsed}));
  assert.equal(dense.notes,48003);
  // Two distinct fixture NVs (100 and 101) share the same external candidate;
  // each is visible as a possible link, never an attributed/certified operation.
  assert.equal(dense.forum_candidates,6002);
  assert.equal(dense.salesforce_candidates,6002);
  const candidates=await exec("SELECT facts->>'external_link_authority' AS authority,forum_candidate_count,salesforce_candidate_count FROM public.nota_venta_canonica_v01 WHERE nota_de_venta='101'");
  assert.deepEqual(candidates[0],{authority:'CANDIDATE_ONLY',forum_candidate_count:1,salesforce_candidate_count:1});
  assert.ok(elapsed<40000,'Production-volume fixture exceeded 40 seconds');

 }finally{await client.end();}
});
test('Salesforce read is bounded, read-only and fail closed on partial pages',async()=>{
 assert.equal((await readNvSalesforceCandidates(cutoff,{env:{}})).status,'SF_CREDENTIALS_UNAVAILABLE');
 const env={SF_INSTANCE_URL:'https://fixture.salesforce.com',SF_CLIENT_ID:'fixture',SF_CLIENT_SECRET:'fixture'};
 let calls=[];
 const request=async(url,options)=>{
  calls.push([url,options.method||'GET']);
  const body=url.includes('oauth2/token')?{access_token:'fixture'}:
   {done:true,totalSize:1,records:[{Id:sf.rows[0].id,Name:'CLIENT A',RUT__c:'12.345.678-5',
    ConvertedOpportunityId:sf.rows[0].opportunity_id,CreatedDate:'2026-12-20T15:00:00.000Z'}]};
  return {ok:true,json:async()=>body};
 };
 const out=await readNvSalesforceCandidates(cutoff,{env,request});
 assert.equal(out.status,'COMPLETE_VISIBLE_LEADS');assert.equal(out.rows.length,1);
 assert.deepEqual(calls.map(x=>x[1]),['POST','GET']);
 assert.match(decodeURIComponent(calls[1][0]),/SELECT Id,Name,Company,RUT__c/);
 const failed=await readNvSalesforceCandidates(cutoff,{env,request:async url=>({ok:true,json:async()=>url.includes('oauth2/token')?{access_token:'fixture'}:{done:true,totalSize:1,records:[]}})});
 assert.equal(failed.status,'SF_READ_UNAVAILABLE');assert.equal(failed.rows.length,0);
});
