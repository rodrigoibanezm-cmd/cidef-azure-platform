import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const source = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
function adapter(path,name,bindings={}) {
  const full=source(path);
  const at=full.indexOf('export async function '+name+'(');
  assert.ok(at>=0,name+' must exist');
  const code=full.slice(at).replace('export async function '+name,'async function '+name);
  return new Function(...Object.keys(bindings),code+'\nreturn '+name+';')(...Object.values(bindings));
}
const evidenceRequestError = (code,details)=>Object.assign(new Error(code),{code,details});
const validMonth = x => /^\d{4}-(0[1-9]|1[0-2])$/.test(x);

test('SELL_OUT routes declarative filter and rejects unknown group',async()=>{
  const fn=adapter('lib/data-floor/selloutCertifier.js','resolveSelloutObservation',{
    isoMonth:validMonth,FILTERS:['period','brand','dealer_group_id','model_id','version_id','family'],DIMENSIONS:['DEALER_GROUP','BRAND','DEALER_BRAND','MODEL','VERSION','DEALER_MODEL','DEALER_VERSION','FAMILY','DEALER_FAMILY'],observeSellout:async v=>v
  });
  assert.deepEqual(await fn({measure:'VIN_SELL_OUT',time:{period:'2026-08'},filters:{brand:'FOTON'},group_by:['DEALER_GROUP']}),
    {measure:'VIN_SELL_OUT',period:'2026-08',filters:{brand:'FOTON'},dimension:'DEALER_GROUP',evidence_shape:'DIMENSIONAL_QUANTITATIVE_DATASET'});
  assert.deepEqual(await fn({measure:'VIN_SELL_OUT',time:{period:'2026-08'},filters:{version_id:2},group_by:['DEALER_VERSION']}),{measure:'VIN_SELL_OUT',period:'2026-08',filters:{version_id:2},dimension:'DEALER_VERSION',evidence_shape:'DIMENSIONAL_QUANTITATIVE_DATASET'});
  await assert.rejects(fn({measure:'VIN_SELL_OUT',time:{period:'2026-08'},group_by:['WRONG']}),/UNSUPPORTED_SELL_OUT_DECLARATIVE_GROUP_BY/);
});
test('TARGETS routes store-specific reference and rejects invalid month',async()=>{
  const fn=adapter('lib/data-floor/targetsCertifier.js','resolveTargetsObservation',{
    observeTargetsEvidence:async v=>v,evidenceRequestError
  });
  assert.deepEqual(await fn({measure:'VIN_TARGET',time:{period:'2026-08'},filters:{store_id:4}}),
    {measure:'VIN_TARGET',evidence_shape:'REFERENCE_OBSERVATION',period:'2026-08',filters:{store_id:4}});
  await assert.rejects(fn({measure:'VIN_TARGET',time:{period:'2026-13'},filters:{store_id:4}}),/INVALID_TARGET_MONTH/);
});
test('PRICING preserves full commercial-condition window contract',async()=>{
  const fn=adapter('lib/data-floor/pricingCertifier.js','resolvePricingObservation',{
    SHAPE:'COMMERCIAL_CONDITION_WINDOWS',
    DIMENSIONS:['BRAND','MODEL','VERSION','MODEL_VERSION'],
    observePricingEvidence:async v=>v
  });
  assert.deepEqual(await fn({measure:'PRICE_EPISODES',time:{period:'2026-08'},filters:{brand_id:89},group_by:['MODEL_VERSION']}),
    {measure:'PRICE_EPISODES',evidence_shape:'COMMERCIAL_CONDITION_WINDOWS',filters:{brand_id:89},period:'2026-08',dimension:'MODEL_VERSION'});
  await assert.rejects(fn({measure:'PRICE_EPISODES',time:{period:'2026-08',cutoff:'2026-08-31'}}),/UNSUPPORTED_PRICING_DECLARATIVE_TIME/);
});
test('INVENTORY SQL pushdown retains source coverage and bind parameters',async()=>{
  const full=source('lib/data-floor/inventoryCertifier.js');
  const snippet=full.slice(full.indexOf('const FILTER_COLUMNS ='),full.indexOf('\nexport function describeInventory()'));
  const calls=[],queryDb=async (sql,params=[])=>{
    calls.push({sql,params});
    return sql.includes('count(*)::bigint')?[{n:'100',missing:'7'}]:
      [{vin:'VIN-1',marca_raw:'FOTON',esta_reservado:false}];
  };
  const values=x=>Array.isArray(x)?x:[x];
  const bool=x=>x===true||String(x??'').trim().toLowerCase()==='true';
  const norm=x=>x==null?null:String(x).trim().toUpperCase();
  const match=(r,key,v)=>values(v).some(x=>key==='reserved'
    ? bool(x)===bool(r.esta_reservado):norm(x)===norm(r.marca_raw));
  const {dataset,quality}=new Function('normalize','values','bool','norm','queryDb','match',
    snippet+'\nreturn {dataset,quality};')(
    ({filters})=>({filters}),values,bool,norm,queryDb,match
  );
  const result=await dataset({filters:{brand:'FOTON',reserved:false}});
  assert.equal(result.filtered.length,1);
  assert.equal(result.base.length,100);
  assert.equal(quality(result.base).coverage.stock_entry_date.missing_n,7);
  assert.deepEqual(calls[1].params,[['FOTON'],[false]]);
  assert.match(calls[1].sql,/WHERE vigente = true AND/);
  assert.doesNotMatch(calls[1].sql,/FOTON/);
});

test('INVENTORY declarative observation counts distinct current VIN and refuses history',async()=>{
  const sourceText=source('lib/data-floor/inventoryCertifier.js');
  assert.match(sourceText,/resolveInventoryObservation/);
  const fn=adapter('lib/data-floor/inventoryCertifier.js','resolveInventoryObservation',{
    dataset:async()=>({q:{filters:{brand:'FOTON'}},base:{length:100,missingStockEntry:2},
      filtered:[{vin:'A'},{vin:'A'},{vin:'B'}]}),
    field:(row,key)=>row[key],
    quality:base=>({source_n:base.length}),
    createHash:()=>({update(){return this;},digest(){return '123456789abcdef01234567890';}}),
    CERTIFIER_VERSION:'0.2',DATA_SOURCE:'INVENTORY',DEALER_MEASURE:'VIN_DEALER_STOCK',dealerStockObservation:async request=>request
  });
  const dealerRequest={measure:'VIN_DEALER_STOCK',time:{cutoff:'2026-12-10'},group_by:['dealer_group_id']};
  assert.deepEqual(await fn(dealerRequest),dealerRequest);
  const out=await fn({measure:'VIN_STOCK',filters:{brand:'FOTON'}});
  assert.equal(out.payload.value,2);
  assert.equal(out.coverage.source_n,100);
  assert.equal(out.status,'CERTIFIED');
  await assert.rejects(fn({measure:'VIN_STOCK',time:{period:'2026-08'}}),
    /INVENTORY_HISTORICAL_SNAPSHOT_NOT_AVAILABLE/);
});

test('SALES bounded date ranges route directly to the existing certifier',async()=>{
  const fn=adapter('lib/data-floor/salesCertifier.js','resolveSalesObservation',{
    DATA_SOURCE:'SALES',observeSalesEvidence:async v=>v,evidenceRequestError,salesAvailability:async()=>null
  });
  const filters={commercial_universe:'OWN_STORES',date_from:'2026-11-30',date_to:'2026-11-30'};
  const request={measure:'VIN_SALES',filters};
  assert.deepEqual(await fn(request),{measure:'VIN_SALES',filters,dimension:undefined,evidence_shape:'QUANTITATIVE_OBSERVATION'});
  const range={...filters,date_from:'2026-10-27'};
  assert.deepEqual(await fn({...request,filters:range,group_by:['STORE']}),{
    measure:'VIN_SALES',filters:range,dimension:'STORE',evidence_shape:'DIMENSIONAL_QUANTITATIVE_DATASET'});
  for(const bad of [{...filters,date_from:'2026-02-30'},{...filters,date_from:'2026-12-01'},
    {...filters,date_to:undefined},{...filters,date_from:['2026-11-30']}])
    await assert.rejects(fn({...request,filters:bad}),/INVALID_SALES_DATE_RANGE/);
  await assert.rejects(fn({...request,time:{period:'2026-11'}}),/SALES_PERIOD_DATE_CONFLICT/);
  assert.deepEqual(await fn({measure:'VIN_SALES',time:{period:'2026-11',cutoff:'2026-11-30'},
    filters:{commercial_universe:'OWN_STORES'}}),{measure:'VIN_SALES',filters:{commercial_universe:'OWN_STORES'},
    period:'2026-11',cutoff:'2026-11-30',dimension:undefined,evidence_shape:'CUMULATIVE_PERIOD_OBSERVATION'});
});

test('SELL_OUT accepts period filter and rejects conflicting period',async()=>{
  const fn=adapter('lib/data-floor/selloutCertifier.js','resolveSelloutObservation',{
    isoMonth:validMonth,FILTERS:['period','brand','dealer_group_id','model_id','version_id','family'],DIMENSIONS:['DEALER_GROUP','BRAND','DEALER_BRAND','MODEL','VERSION','DEALER_MODEL','DEALER_VERSION','FAMILY','DEALER_FAMILY'],observeSellout:async v=>v});
  const filters={period:'2026-08',brand:'FOTON'};
  assert.deepEqual(await fn({measure:'VIN_SELL_OUT',filters}),{measure:'VIN_SELL_OUT',period:'2026-08',filters});
  await assert.rejects(fn({measure:'VIN_SELL_OUT',filters,time:{period:'2026-09'}}),/SELL_OUT_PERIOD_CONFLICT/);
});
test('TARGETS total uses only published monthly rows and preserves store reference',async()=>{
  const full=source('lib/data-floor/targetsCertifier.js');
  const body=full.slice(full.indexOf('export const DATA_SOURCE')).replace(/export /g,'');
  let rows=[{sucursal_id:'1',meta_vin:'12'},{sucursal_id:'2',meta_vin:8}];
  const calls=[];
  const fn=new Function('queryDb','evidenceRequestError',body+'\nreturn resolveTargetsObservation;')(async(sql,p)=>{calls.push({sql,p});return rows;},evidenceRequestError);
  const request={measure:'VIN_TARGET',time:{period:'2026-08'}};
  const out=await fn(request);
  assert.equal(out.payload.value,20);
  assert.equal(out.evidence_contract,'p1.quantitative_observation');
  assert.equal(out.coverage.scope,'PUBLISHED_TARGET_ROWS_ONLY');
  assert.deepEqual(calls[0].p,['2026-08-01']);
  rows=[{sucursal_id:'1',meta_vin:12,source:'official'}];
  assert.equal((await fn({...request,filters:{store_id:'1'}})).evidence_contract,'p1.reference_observation');
  rows=[];await assert.rejects(fn(request),error=>error.code==='TARGET_REFERENCE_NOT_FOUND'&&error.details.next_action==='STOP');
  rows=[{sucursal_id:'1',meta_vin:1},{sucursal_id:'1',meta_vin:1}];
  await assert.rejects(fn(request),/AMBIGUOUS_TARGET_REFERENCE/);
});
test('FORUM daily and multi-month event totals use existing SQL and exact bounds',async()=>{
  const full=source('lib/data-floor/forum/observations.js');
  const body=full.slice(full.indexOf('function eventBounds(')).replace(/export /g,'');
  const calls=[];
  const validDate=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
  const bounds=p=>({from:p+'-01',to:new Date(Date.UTC(+p.slice(0,4),+p.slice(5),0)).toISOString().slice(0,10)});
  const bindings={validDate,bounds,iso:v=>v,norm:v=>String(v).toUpperCase(),DATA_SOURCE:'FORUM',CERTIFIER_VERSION:'test',
    evidenceRequestError,MEASURES:['QUOTATIONS','CURSES','UFIS','PRECURSE','OPERATION_STATES'],DIMENSIONS:{MODEL:'modelo_vehiculo'},DIMENSION_LABEL_REPAIRS:{},
    normalizedFilters:({filters})=>filters,where:()=>({sql:'',params:[]}),lineage:()=>({}),
    queryDb:async(sql,p)=>{calls.push({sql,p});return sql.includes('complete_snapshots')?[{through:'2026-11-30'}]:sql.includes('max(last_snapshot_date)')?[{d:'2026-11-30'}]:[{value:7,member_label:'MODEL A'}];}};
  const fn=new Function(...Object.keys(bindings),body+'\nreturn resolveForumObservation;')(...Object.values(bindings));
  const filters={date_from:'2026-11-30',date_to:'2026-11-30'};
  const req={measure:'QUOTATIONS',filters};
  assert.equal((await fn(req)).payload.value,7);
  assert.deepEqual(calls.at(-1).p,['2026-11-30','2026-11-30']);
  assert.match(calls.at(-1).sql,/fecha_cotizacion BETWEEN/);
  const out=await fn({measure:'UFIS',time:{from_period:'2026-08',to_period:'2026-11'}});
  assert.equal(out.payload.value,7);assert.deepEqual(calls.at(-1).p,['2026-08-01','2026-11-30']);
  assert.match(calls.at(-1).sql,/sum\(ufi_curse\)/);
  await fn({...req,measure:'CURSES',group_by:['MODEL']});
  assert.match(calls.at(-1).sql,/fecha_curse BETWEEN/);
  assert.deepEqual(calls.at(-1).p,['2026-11-30','2026-11-30']);
  for(const measure of ['PRECURSE','OPERATION_STATES'])await assert.rejects(fn({...req,measure}),/INVALID_FORUM_DATE_RANGE/);
  await assert.rejects(fn({...req,time:{period:'2026-11'}}),/INVALID_FORUM_DATE_RANGE/);
  await assert.rejects(fn({...req,filters:{...filters,date_from:'2026-12-01'}}),/INVALID_FORUM_DATE_RANGE/);
});

test('SALES implicit grouped cutoff and observation reuse one captured preparation',async()=>{
  const full=source('lib/data-floor/salesCertifier.js');
  const cutoff=full.slice(full.indexOf('async function latestCertifiedPeriodCutoff'),full.indexOf('function evidenceEnvelope'));
  const grouping=full.slice(full.indexOf('async function observeDimensionalQuantitativeDataset'),full.indexOf('function shiftMonth'));
  let preparations=0;
  const captured={id:'one-preparation'};
  const calls=[];
  const measure={id:'VIN_SALES',unit:'VIN',aggregation:'SUM'};
  const row={store_id:'1',store_label:'Store',fecha_venta_iso:'2026-10-25'};
  const bindings={
    commercialDateForDay:(period,day)=>period+'-'+String(day).padStart(2,'0'),
    commercialMonthDays:()=>31,commercialMonthForDate:date=>date.slice(0,7),
    dataset:async(input,preparation)=>{
      calls.push({input,preparation});
      return {q:{filters:input.filters??{},commercial_universe:'OWN_STORES'},u:{analytical_events:[row],lineage:{}},base:[row],filtered:[row]};
    },
    prepareSalesInput:async()=>{preparations++;return captured;},
    saleDate:r=>r.fecha_venta_iso,DIMENSIONS:{STORE:{field:'store_id',label_field:'store_label',identity_contract:'stores',identity_version:'1'}},
    salesQuantity:()=>1,salesTotal:rows=>rows.length,field:(r,k)=>r[k],dimensions:()=>({}),temporal:()=>({}),
    quality:()=>({}),evidenceEnvelope:(_,shape,extra)=>({shape,...extra}),DATA_SOURCE:'SALES',CERTIFIER_VERSION:'test'
  };
  const fn=new Function(...Object.keys(bindings),cutoff+grouping+'\nreturn observeDimensionalQuantitativeDataset;')(...Object.values(bindings));
  const out=await fn({dimension:'STORE',period:'2026-10',filters:{commercial_universe:'OWN_STORES'}},measure);
  assert.equal(preparations,1);
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>c.preparation===captured));
  assert.equal(out.temporal.cutoff,'2026-10-25');
  assert.equal(out.temporal.cutoff_resolution,'LATEST_CERTIFIED_AVAILABLE');
  assert.deepEqual(out.payload.members,[{member_id:'1',member_label:'Store',value:1}]);
  calls.length=0;preparations=0;
  await fn({dimension:'STORE',period:'2026-10',cutoff:'2026-10-20',filters:{commercial_universe:'OWN_STORES'}},measure);
  assert.equal(calls.length,1);
  assert.equal(preparations,0);
});

test('direct SALES observations avoid auxiliary fingerprints; legacy route retains them',async()=>{
  const full=source('lib/data-floor/registry.js');
  const body=full.slice(full.indexOf('export async function resolveDataObservation'),full.indexOf('export function listDataSources')).replace('export async function','async function');
  let historyCalls=0;
  const item={describe:()=>({}),resolveObservation:async()=>({status:'CERTIFIED',measure:{id:'VIN_SALES'},payload:{value:1},evidence_contract:'p1.quantitative_observation'}),
    temporalFingerprint:async()=>{historyCalls++;return {status:'CERTIFIED'};}};
  const fn=new Function('source','planDefaultObservation','shareRunExecution','observeDataSource',body+'\nreturn resolveDataObservation;')(
    ()=>({key:'SALES',item}),()=>null,async(_r,_s,_o,_p,execute)=>execute(),item.resolveObservation);
  const options={measureExecution:fn=>fn(),onReuse:()=>{}};
  for(const request of [{measure:'VIN_SALES',time:{from_period:'2026-08',to_period:'2026-10',bucket:'MONTH'}},
    {measure:'VIN_SALES',time:{period:'2026-10'},group_by:['STORE']}])
    assert.equal((await fn('run','SALES',{request},options)).temporal_fingerprint,undefined);
  assert.equal(historyCalls,0);
  assert.ok((await fn('legacy','SALES',{measure:'VIN_SALES',period:'2026-10'},options)).temporal_fingerprint);
  assert.equal(historyCalls,1);
});

test('SALES explicit cumulative without cutoff selects the existing certified cumulative producer',async()=>{
  const fn=adapter('lib/data-floor/salesCertifier.js','resolveSalesObservation',{
    DATA_SOURCE:'SALES',observeSalesEvidence:async v=>v,evidenceRequestError,salesAvailability:async()=>null
  });
  const request={measure:'VIN_SALES',time:{period:'2026-12'},filters:{store_id:8}};
  assert.deepEqual(await fn(request,'run','CUMULATIVE_PERIOD_OBSERVATION'),{
    measure:'VIN_SALES',period:'2026-12',filters:{store_id:8},evidence_shape:'CUMULATIVE_PERIOD_OBSERVATION'});
  await assert.rejects(fn({...request,group_by:['STORE']},'run','CUMULATIVE_PERIOD_OBSERVATION'),
    error=>error.details?.next_action==='CORRECT_REQUEST');
});

test('SELL_OUT coverage counts unresolved dealer or brand once across observation and inspection',async()=>{
  const full=source('lib/data-floor/selloutCertifier.js');
  const code=full.slice(full.indexOf('const VERSION')).replace(/export /g,'');
  let snapshot=[
    {dealer_group_id:'0',dealer_name:'No resuelto',brand:'FOTON',vin_count:'2'},
    {dealer_group_id:0,dealer_name:'No resuelto',brand:'DONGFENG',vin_count:3},
    {dealer_group_id:'1',dealer_name:'Dealer',brand:'UNRESOLVED',vin_count:4},
    {dealer_group_id:'0',dealer_name:'No resuelto',brand:'UNRESOLVED',vin_count:1},
    {dealer_group_id:'1',dealer_name:'Dealer',brand:'FOTON',vin_count:20},
  ];
  const query=async(sql)=>sql.includes('count(*)::int')?[{n:5}]:snapshot;
  const createHash=()=>({update(){return this;},digest(){return '123456789abcdef01234567890';}});
  const {inspectSellout,resolveSelloutObservation}=new Function('azureQuery','createHash',code+'\nreturn {inspectSellout,resolveSelloutObservation};')(query,createHash);
  const request={measure:'VIN_SELL_OUT',time:{period:'2026-11'}};
  const inspect=await inspectSellout({filters:{period:'2026-11'}});
  assert.equal(inspect.quality.coverage.unresolved_vins,10);
  for(const group_by of [[],['DEALER_GROUP'],['BRAND'],['DEALER_BRAND']]){
    const result=await resolveSelloutObservation({...request,group_by});
    assert.equal(result.coverage.unresolved_n,10);
    assert.equal(result.coverage.filtered_n,30);
    assert.equal(result.payload.members?.reduce((n,r)=>n+r.value,0)??result.payload.value,30);
    assert.equal(result.status,'CERTIFIED');
  }
  snapshot=snapshot.slice(-1);
  assert.equal((await resolveSelloutObservation(request)).coverage.unresolved_n,0);
});

test('SALES availability uses the latest completed SALES load including intraday',async()=>{
  const full=source('lib/data-floor/salesCertifier.js');
  const snippet=full.slice(full.indexOf('async function salesAvailability('),full.indexOf('export async function resolveSalesObservation('));
  const check=new Function('evidenceRequestError',snippet+'\nreturn salesAvailability;')(evidenceRequestError);
  const now=new Date('2026-12-07T13:00:00Z');
  let load='2026-12-07',latest=load,sequence=null;
  const query=async(sql,params)=>sql.includes('sucursales_master')?params[0].filter(id=>id==='8').map(id=>({id})):[{source_date:load,commercial_source_date:latest,intraday_sequence:sequence,commercial_loaded_at:'2026-12-07 12:00:00+00'}];
  const month={measure:'VIN_SALES',time:{period:'2026-12'},filters:{store_id:8}};
  const available=await check(month,query,now);
  assert.equal(available.status,'AVAILABLE');
  assert.equal(available.observed_through,'2026-12-06');
  assert.equal(available.period_complete,false);
  const daily=date=>({measure:'VIN_SALES',filters:{date_from:date,date_to:date}});
  assert.equal((await check(daily('2026-12-06'),query,now)).status,'AVAILABLE');
  await assert.rejects(check(daily('2026-12-07'),query,now),e=>e.code==='SALES_NOT_AVAILABLE');
  await assert.rejects(check({...month,time:{period:'2027-01'}},query,now),e=>e.code==='SALES_NOT_AVAILABLE');
  await assert.rejects(check({...month,filters:{store_id:999999}},query,now),e=>e.code==='SALES_INVALID_SCOPE');
  // Valid pair certifies today's facts, including if zero actual transactions.
  sequence='2';
  const intraday=await check(daily('2026-12-07'),query,now);
  assert.equal(intraday.source_mode,'INTRADAY');assert.equal(intraday.intraday_sequence,2);assert.equal(intraday.observed_through,'2026-12-07');
  assert.equal((await check(month,query,now)).observed_through,'2026-12-07');
  await assert.rejects(check(daily('2026-12-08'),query,now),e=>e.code==='SALES_NOT_AVAILABLE');
  sequence='0';await assert.rejects(check(month,query,now),e=>e.code==='SALES_NOT_AVAILABLE');
  sequence=null;latest=load='2026-12-05';
  assert.equal((await check(month,query,now)).status,'STALE');
  assert.equal((await check(month,query,now)).observed_through,'2026-12-04');
  await assert.rejects(check(daily('2026-12-06'),query,now),e=>e.code==='SALES_NOT_AVAILABLE');
  // Yesterday's last successful intraday remains available with no next full load.
  latest=load='2026-12-05';sequence='1';
  assert.equal((await check(month,query,now)).observed_through,'2026-12-05');
  assert.equal((await check(month,query,now)).status,'STALE');
  load=null;await assert.rejects(check(month,query,now),e=>e.code==='SALES_NOT_AVAILABLE');
});

test('FORUM daily availability rejects future and distinguishes loaded zero, current and stale coverage',async()=>{
  const full=source('lib/data-floor/forum/observations.js');
  const helper=full.slice(full.indexOf('async function forumAvailability('),full.indexOf('export async function resolveForumObservation('));
  const event=full.slice(full.indexOf('function eventBounds('),full.indexOf('// Reuse the exact dimensional event rules'));
  const validDate=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
  const bounds=p=>({from:p+'-01',to:new Date(Date.UTC(+p.slice(0,4),+p.slice(5),0)).toISOString().slice(0,10)});
  const check=new Function('validDate','bounds','iso','evidenceRequestError',event+helper+'\nreturn forumAvailability;')(validDate,bounds,v=>v,evidenceRequestError);
  let through='2026-12-06';const now=new Date('2026-12-07T13:00:00Z');
  const q=async sql=>{assert.match(sql,/complete_snapshots/);assert.match(sql,/certification/);return [{through}];};
  const monthly={period:'2026-12'};const day=d=>({date_from:d,date_to:d});
  const run=input=>check(input,'UFIS',q,now);
  assert.equal((await run(monthly)).observed_through,'2026-12-06');
  assert.equal((await run(monthly)).status,'AVAILABLE');
  assert.equal((await run(monthly)).period_complete,false);
  assert.equal((await run(day('2026-12-06'))).status,'AVAILABLE');
  await assert.rejects(run(day('2026-12-07')),e=>e.code==='FORUM_NOT_AVAILABLE');
  await assert.rejects(run({period:'2027-01'}),e=>e.code==='FORUM_NOT_AVAILABLE');
  through='2026-12-05';assert.equal((await run(monthly)).status,'STALE');
  await assert.rejects(run(day('2026-12-06')),e=>e.code==='FORUM_NOT_AVAILABLE');
  through=null;await assert.rejects(run(monthly),e=>e.code==='FORUM_NOT_AVAILABLE');
});
