import { evidenceRequestError } from './evidenceRequests.js';
import { salesQuantity, salesTotal } from './sales/finanzas.js';
import { buildVentasHistoricalTimeline } from '../ventas-universe/buildVentasHistoricalTimeline.js';
import { calculateDailyCloseBacktestContextFromTimeline } from '../motors/daily-close-backtest-context-v01.js';
import { commercialMonthForDate, commercialMonthDays, commercialDateForDay } from '../ventas/commercialMonth.js';
import { queryDb } from '../neon.js';
import { buildProductModelResolutionMap } from '../product-model-resolution/buildResolutionMap.js';
import { resolveSaleModel } from '../product-model-resolution/resolveSalesModels.js';
import { normalizeProductKey } from '../product-model-resolution/normalize.js';
import { enrichRecognizedSale } from '../ventas-org/enrichRecognizedSales.js';

import { DATA_SOURCE, CERTIFIER_VERSION, PERIOD_CLOSE_HISTORY_POLICY_V01, FIELDS, MEASURES, DIMENSIONS } from './sales/contract.js';
import { normalizeNetworkCategory } from './sales/network.js';
import { unsupportedSalesIdentifier } from './sales/errors.js';
import { saleDate, evidenceId, vehicleColorMap, field, match, normalize, dataset, quality, dimensions, temporal } from './sales/dataset.js';
import { prepareSalesInput } from './sales/preparation.js';
export { DATA_SOURCE, CERTIFIER_VERSION, PERIOD_CLOSE_HISTORY_POLICY_V01, describeSales } from './sales/contract.js';

export async function inspectSales(input={}){
  const {q,u,base,filtered}=await dataset(input);const distinct=(key)=>new Set(filtered.map(r=>field(r,key)).filter(v=>v!=null).map(String)).size;
  return {source:DATA_SOURCE,operation:'INSPECT',filters:q.filters,size:{source_n:base.length,filtered_n:filtered.length},shape:{distinct_vin:distinct('vin'),distinct_brand:distinct('brand_id'),distinct_model:distinct('model_id'),distinct_store:distinct('store_id'),distinct_seller:distinct('seller_id')},quality:quality(u),lineage:u.lineage};
}
export async function fetchSales(input={},preparation){
  const fields=input.fields?.length?input.fields:FIELDS;const bad=fields.find(k=>!FIELDS.includes(k));if(bad)throw unsupportedSalesIdentifier('FIELD',bad,FIELDS);
  const {q,u,base,filtered}=await dataset(input,preparation);
  const rows=filtered.map(row=>Object.fromEntries(fields.map(k=>[k,field(row,k)])));
  return {source:DATA_SOURCE,operation:'FETCH',dataset:'SALES_WORK',version:CERTIFIER_VERSION,filters:q.filters,grain:filtered.some(row=>row.finanzas_cantidad!=null)?'SIGNED_SALE_MOVEMENT':'RECOGNIZED_SALE',size:{source_n:base.length,filtered_n:rows.length},rows,quality:quality(u),lineage:u.lineage};
}
export async function observeSales(input={},preparation){
  const measureId=String(input.measure??'VIN_SALES').toUpperCase();const measure=MEASURES[measureId];if(!measure)throw unsupportedSalesIdentifier('MEASURE',measureId,Object.keys(MEASURES));
  const period=input.period==null?null:String(input.period);
  const scopedInput=period?{...input,filters:{...(input.filters??{}),date_from:commercialDateForDay(period,1),date_to:commercialDateForDay(period,commercialMonthDays(period))}}:input;
  const {q,u,base,filtered}=await dataset(scopedInput,preparation);
  const contract={source:DATA_SOURCE,certifier_version:CERTIFIER_VERSION,measure:measureId,filters:q.filters};
  return {
    evidence_id:evidenceId(contract),evidence_contract:'p1.quantitative_observation',evidence_version:'0.1.0',
    authority:'P1_CERTIFIED',status:'CERTIFIED',source:DATA_SOURCE,operation:'OBSERVE',
    grain:'FILTERED_SALES_UNIVERSE',measure:{id:measure.id,unit:measure.unit,aggregation:measure.aggregation},
    universe:{commercial_universe:q.commercial_universe},dimensions:dimensions(q.filters),temporal:temporal(q.filters),
    coverage:{source_n:base.length,filtered_n:salesTotal(filtered),quality:quality(u)},
    payload:{value:salesTotal(filtered)},
    lineage:{...u.lineage,certifier:'salesCertifier',certifier_version:CERTIFIER_VERSION,source_dataset:'SALES_WORK',source_filters:q.filters},
  };
}


function monthFromInput(input={}){
  const explicit=input.period ?? input.filters?.period ?? null;
  const cutoff=input.cutoff ?? input.filters?.date_to ?? null;
  return explicit ? String(explicit) : cutoff ? commercialMonthForDate(String(cutoff).slice(0,10)) : null;
}
async function latestCertifiedPeriodCutoff(period,preparation){
  const start=commercialDateForDay(period,1), end=commercialDateForDay(period,commercialMonthDays(period));
  const {u}=await dataset({commercial_universe:'COMPANY'},preparation);
  const dates=(u.analytical_events??[]).map(saleDate).filter(d=>d&&d>=start&&d<=end).sort();
  if(!dates.length)throw evidenceRequestError('NO_CERTIFIED_DATA_IN_PERIOD',{next_action:'STOP',period,reason:'NO_CERTIFIED_CUTOFF'});
  return dates.at(-1);
}
async function resolvePeriodCutoff(input,period,preparation){
  const explicit=input.cutoff??input.filters?.date_to??null;
  return explicit==null?{cutoff:await latestCertifiedPeriodCutoff(period,preparation),resolution:'LATEST_CERTIFIED_AVAILABLE'}:{cutoff:String(explicit).slice(0,10),resolution:'EXPLICIT'};
}
function evidenceEnvelope(contract, shape, extra={}){
  return {
    evidence_id:evidenceId(contract),
    evidence_contract:'p1.'+String(shape).toLowerCase(),
    evidence_version:'0.1.0',
    authority:'P1_CERTIFIED',status:'CERTIFIED',source:DATA_SOURCE,operation:'OBSERVE',
    ...extra,
  };
}
async function observeCumulativePeriod(input,measure){
  const period=monthFromInput(input);if(!period)throw new Error('PERIOD_REQUIRED');
  normalize(input);
  const preparation=input.cutoff==null&&input.filters?.date_to==null?await prepareSalesInput():undefined;
  const {cutoff,resolution:cutoffResolution}=await resolvePeriodCutoff(input,period,preparation);
  if(commercialMonthForDate(cutoff)!==period)throw new Error('CUTOFF_OUTSIDE_PERIOD');
  const filters={...(input.filters??{}),date_from:commercialDateForDay(period,1),date_to:cutoff};
  delete filters.period;
  const observed=await observeSales({measure:measure.id,filters},preparation);
  const contract={shape:'CUMULATIVE_PERIOD_OBSERVATION',measure:measure.id,period,cutoff,filters};
  return evidenceEnvelope(contract,'CUMULATIVE_PERIOD_OBSERVATION',{
    grain:observed.grain,measure:observed.measure,universe:observed.universe,dimensions:observed.dimensions,
    temporal:{period_identity:period,period_type:'COMMERCIAL_MONTH',cutoff,cutoff_resolution:cutoffResolution,date_from:filters.date_from,date_to:cutoff,date_semantics:'fecha_factura'},
    coverage:observed.coverage,payload:{observed_value:observed.payload.value},lineage:observed.lineage,
  });
}
function observePeriodCalendar(input,measure){
  const period=monthFromInput(input);if(!period)throw new Error('PERIOD_REQUIRED');
  const days=commercialMonthDays(period);
  const eligible=Array.from({length:days},(_,i)=>commercialDateForDay(period,i+1));
  const contract={shape:'PERIOD_CALENDAR',measure:measure.id,period};
  return evidenceEnvelope(contract,'PERIOD_CALENDAR',{
    grain:'COMMERCIAL_MONTH',measure:{id:measure.id,unit:measure.unit},universe:{},dimensions:{},
    temporal:{period_identity:period,period_type:'COMMERCIAL_MONTH',close_boundary:eligible.at(-1)},
    coverage:{eligible_days:eligible.length},payload:{eligible_observation_days:eligible,close_boundary:eligible.at(-1)},
    lineage:{calendar:'commercialMonth.js',calendar_semantics:'commercial month currently maps one-to-one to calendar month'},
  });
}
function monthSequence(from,to){
  if(!/^\d{4}-\d{2}$/.test(String(from||''))||!/^\d{4}-\d{2}$/.test(String(to||'')))throw new Error('INVALID_PERIOD_RANGE');
  const [fy,fm]=String(from).split('-').map(Number),[ty,tm]=String(to).split('-').map(Number);
  if(fm<1||fm>12||tm<1||tm>12)throw new Error('INVALID_PERIOD_RANGE');
  const out=[];let y=fy,m=fm;
  while(y<ty||(y===ty&&m<=tm)){out.push(`${y}-${String(m).padStart(2,'0')}`);m++;if(m===13){m=1;y++;}if(out.length>240)throw new Error('PERIOD_RANGE_TOO_LARGE');}
  if(!out.length)throw new Error('INVALID_PERIOD_RANGE');
  return out;
}
async function observePeriodObservationSeries(input,measure,runId=null){
  const from=String(input.period_from??'');const to=String(input.period_to??'');const periods=monthSequence(from,to);
  const baseFilters={...(input.filters??{})};delete baseFilters.date_from;delete baseFilters.date_to;delete baseFilters.period;
  normalize({filters:baseFilters});
  const universe=String(baseFilters.commercial_universe??input.commercial_universe??'COMPANY').toUpperCase();
  const bounds={...baseFilters,commercial_universe:universe,date_from:commercialDateForDay(from,1),date_to:commercialDateForDay(to,commercialMonthDays(to))};
  const capture=runId?await (await import('./sales/preparation.js')).prepareBoundedSalesObservations(bounds):null;
  const preparation=capture?null:await prepareSalesInput();
  const observations=[];
  for(const period of periods){
    const filters={...baseFilters,date_from:commercialDateForDay(period,1),date_to:commercialDateForDay(period,commercialMonthDays(period))};
    const scoped={...filters,commercial_universe:universe};
    const observed=capture?(await import('./sales/operations.js')).observeSalesSelection(capture.factSet(scoped).select(scoped),{measure:measure.id}):
      await observeSales({measure:measure.id,filters},preparation);
    observations.push({period_identity:period,value:observed.payload.value,evidence_id:observed.evidence_id});
  }
  const contract={shape:'PERIOD_OBSERVATION_SERIES',measure:measure.id,period_from:from,period_to:to,filters:baseFilters};
  return evidenceEnvelope(contract,'PERIOD_OBSERVATION_SERIES',{
    grain:'COMMERCIAL_MONTH',measure:{id:measure.id,unit:measure.unit,aggregation:measure.aggregation},
    universe:{commercial_universe:universe},dimensions:dimensions(baseFilters),
    temporal:{period_type:'COMMERCIAL_MONTH',period_from:from,period_to:to,ordering:'ASCENDING'},
    coverage:{requested_periods:periods.length,observed_periods:observations.length,gaps:[],...(capture?{source_scope:'SCOPED_CERTIFIED',source_filters:bounds}:{})},
    payload:{observations},
    lineage:{certifier:'salesCertifier',certifier_version:CERTIFIER_VERSION,source_dataset:'SALES_WORK',component_evidence_ids:observations.map(x=>x.evidence_id),...(capture?{scope_certification:'SQL_FIRST_MONTHLY_SOURCE_SUPERSET_V1'}:{})},
  });
}
// Daily observations use the same exact-cutoff recognition as independent P1
// requests, not a redistribution of a final month total. Capture once.
async function observeDailySalesSeries(input,measure,runId){
  const from=String(input.period_from??''),to=String(input.period_to??'');
  monthSequence(from,to);
  const start=commercialDateForDay(from,1),end=commercialDateForDay(to,commercialMonthDays(to));
  const count=Math.round((Date.parse(end)-Date.parse(start))/86400000)+1;
  if(count>366)throw new Error('DAILY_SERIES_RANGE_TOO_LARGE');
  const baseFilters={...(input.filters??{})};
  normalize({filters:baseFilters});
  const universe=String(baseFilters.commercial_universe??'COMPANY').toUpperCase();
  const bounds={...baseFilters,commercial_universe:universe,date_from:start,date_to:end};
  const capture=runId?await (await import('./sales/preparation.js')).prepareBoundedSalesObservations(bounds):null;
  const preparation=capture?null:await prepareSalesInput();
  const observations=[];
  for(let i=0;i<count;i++){
    const day=new Date(Date.parse(start)+i*86400000).toISOString().slice(0,10);
    const filters={...bounds,date_from:day,date_to:day};
    const observed=capture?(await import('./sales/operations.js')).observeSalesSelection(capture.factSet(filters).select(filters),{measure:measure.id}):
      await observeSales({measure:measure.id,filters},preparation);
    if(observed.authority!=='P1_CERTIFIED'||observed.status!=='CERTIFIED')throw new Error('DAILY_SERIES_COMPONENT_NOT_CERTIFIED');
    observations.push({date:day,value:observed.payload.value,evidence_id:observed.evidence_id});
  }
  return evidenceEnvelope({shape:'DAILY_OBSERVATION_SERIES',measure:measure.id,from,to,filters:baseFilters},'DAILY_OBSERVATION_SERIES',{
    grain:'CALENDAR_DAY',measure:{id:measure.id,unit:measure.unit,aggregation:measure.aggregation},
    universe:{commercial_universe:universe},dimensions:dimensions(baseFilters),
    temporal:{date_from:start,date_to:end,ordering:'ASCENDING',date_semantics:'fecha_factura',recognition:'INDEPENDENT_DAILY_CUTOFF'},
    coverage:{requested_days:count,observed_days:observations.length,gaps:[],...(capture?{source_scope:'SCOPED_CERTIFIED',source_filters:bounds}:{})},
    payload:{observations},
    lineage:{certifier:'salesCertifier',certifier_version:CERTIFIER_VERSION,source_dataset:'SALES_WORK',component_evidence_ids:observations.map(x=>x.evidence_id),historical_mode:'RECONSTRUCTED_NOT_ORIGINAL_AS_OF'},
  });
}

async function observeDimensionalQuantitativeDataset(input,measure){
  const dimension=String(input.dimension??'').toUpperCase();
  const config=DIMENSIONS[dimension];
  if(!config)throw new Error('UNSUPPORTED_DIMENSIONAL_DATASET_DIMENSION: '+dimension);
  const period=input.period==null?null:String(input.period);
  const scopedInput={...input,filters:{...(input.filters??{})}};
  let preparation;
  if(period){
    if(scopedInput.filters.date_from!=null||scopedInput.filters.date_to!=null)throw new Error('DIMENSION_PERIOD_DATE_CONFLICT');
    if(input.cutoff==null)preparation=await prepareSalesInput();
    const {cutoff}=await resolvePeriodCutoff(input,period,preparation);
    if(commercialMonthForDate(cutoff)!==period)throw new Error('CUTOFF_OUTSIDE_PERIOD');
    scopedInput.filters.date_from=commercialDateForDay(period,1);
    scopedInput.filters.date_to=cutoff;
  }
  const {q,u,base,filtered}=await dataset(scopedInput,preparation);
  // Recognition deliberately projects a fixed sale shape. Read the source field
  // by its chosen row id only for NETWORK; do not re-recognize or infer a channel.
  let networkCategories=new Map();
  if(dimension==='NETWORK'){
    const sourceIds=[...new Set(filtered.map(row=>row.source_id).filter(id=>id!=null).map(String))];
    if(sourceIds.length){
      const rows=await queryDb(`SELECT id AS source_id, categoria_cliente FROM ventas_raw WHERE id = ANY($1::text[])`,[sourceIds]);
      networkCategories=new Map(rows.map(row=>[String(row.source_id),row.categoria_cliente]));
    }
  }
  const modelLabels=new Map((u.resolution_resources?.model_catalog??[]).map(row=>[String(row.modelo_id),row.modelo??null]));
  const counts=new Map(),labels=new Map();let unresolved=0,unresolvedMovements=0;
  for(const row of filtered){
    const id=dimension==='NETWORK'?(row.finanzas_cantidad!=null?row.categoria_cliente:networkCategories.get(String(row.source_id))):field(row,config.field);
    if(id==null){unresolved+=salesQuantity(row);unresolvedMovements++;continue;}
    const key=dimension==='NETWORK'
      ? normalizeNetworkCategory(id)
      : String(id);
    if(key==null){unresolved+=salesQuantity(row);unresolvedMovements++;continue;}
    counts.set(key,(counts.get(key)??0)+salesQuantity(row));
    const label=dimension==='NETWORK' ? key : config.field==='model_id'?modelLabels.get(key):field(row,config.label_field);
    if(label!=null&&!labels.has(key))labels.set(key,label);
  }
  const members=[...counts.entries()].sort((a,b)=>a[0].localeCompare(b[0],undefined,{numeric:true})).map(([member_id,value])=>({member_id,member_label:labels.get(member_id)??null,value}));
  if(unresolvedMovements>0)members.push({member_id:'UNRESOLVED',member_label:'No resuelto',value:unresolved});
  const resolved=salesTotal(filtered)-unresolved;
  const contract={shape:'DIMENSIONAL_QUANTITATIVE_DATASET',measure:measure.id,dimension,period,filters:q.filters};
  return evidenceEnvelope(contract,'DIMENSIONAL_QUANTITATIVE_DATASET',{
    grain:'FILTERED_SALES_UNIVERSE',measure:{id:measure.id,unit:measure.unit,aggregation:measure.aggregation},
    universe:{commercial_universe:q.commercial_universe},dimensions:dimensions(q.filters),temporal:{...temporal(q.filters),period_identity:period,period_type:period?'COMMERCIAL_MONTH':null,cutoff:period?q.filters.date_to:null,cutoff_resolution:period?(input.cutoff==null&&input.filters?.date_to==null?'LATEST_CERTIFIED_AVAILABLE':'EXPLICIT'):null},
    coverage:{source_n:base.length,filtered_n:salesTotal(filtered),dimension_resolved_n:resolved,dimension_unresolved_n:unresolved,dimension_resolution_rate:filtered.length?(filtered.length-unresolvedMovements)/filtered.length:null,quality:quality(u)},
    payload:{dimension:{id:dimension,identity_contract:config.identity_contract,identity_version:config.identity_version,unresolved_member_policy:'EXPLICIT_UNRESOLVED_MEMBER'},members},
    lineage:{...u.lineage,certifier:'salesCertifier',certifier_version:CERTIFIER_VERSION,source_dataset:'SALES_WORK',source_filters:q.filters,dimension_identity:config.identity_contract},
  });
}

function shiftMonth(period,delta){
  const m=/^(\d{4})-(\d{2})$/.exec(String(period||''));if(!m)throw new Error('INVALID_PERIOD');
  const d=new Date(Date.UTC(Number(m[1]),Number(m[2])-1+delta,1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}`;
}
function historicalSliceEnricher(resources,colorMap){
  const resolutionMap=buildProductModelResolutionMap(resources.skuEvidence,resources.productAliases);
  return (sale)=>{
    if(!sale)return null;
    const resolved=resolveSaleModel(sale,resolutionMap);
    const model=resolved.modelo_id==null?null:resources.catalogs.models.get(String(resolved.modelo_id));
    const resolution=resolutionMap.get(normalizeProductKey(sale.producto_sku))??null;
    const candidates=(resolution?.candidate_model_ids??[]).map(id=>resources.catalogs.models.get(String(id))).filter(Boolean);
    const candidateBrandIds=[...new Set(candidates.map(x=>String(x.marca_id)))];
    const candidateBrand=model??(candidateBrandIds.length===1?candidates[0]:null);
    const rawBrand=resources.catalogs.brands?.get(normalizeProductKey(sale.marca))??null;
    const brand=candidateBrand??rawBrand;
    const org=enrichRecognizedSale({...resolved,commercial_universe:sale.canonical_commercial_universe},resources.organization);
    return {
      ...sale,...resolved,...org,
      marca_id:brand?.marca_id??null,
      marca_nombre:brand?.marca??null,
      certified_store_id:org.sucursal_id??sale.sucursal_venta_id??null,
      certified_dealer_id:org.dealer_id??sale.dealer_id??null,
      certified_dealer_group_id:org.dealer_group_id??sale.dealer_group_id??null,
      vehicle_color:sale.vin==null?null:(colorMap.get(String(sale.vin).trim().toUpperCase())??null),
    };
  };
}
function historicalStateKey(sale){return sale?.vin!=null?'VIN:'+String(sale.vin):'ROW:'+String(sale?.source_id??'');}
function historicalUniverseMatch(sale,universe){
  return universe==='COMPANY'||sale?.canonical_commercial_universe===universe;
}
const temporalBaseByRun=new Map();
function temporalBase(runId,start,end){
  const load=async()=>{
    const [timeline,colors]=await Promise.all([
      buildVentasHistoricalTimeline(start,end),vehicleColorMap()
    ]);
    const enrich=historicalSliceEnricher(timeline.resources,colors);
    return {timeline,
      events:timeline.events.map(event=>({...event,previous:enrich(event.previous),next:enrich(event.next)}))};
  };
  if(!runId)return load();
  const key=JSON.stringify([runId,start,end]);
  if(temporalBaseByRun.has(key))return temporalBaseByRun.get(key);
  const pending=load().catch(error=>{temporalBaseByRun.delete(key);throw error;});
  temporalBaseByRun.set(key,pending);
  if(temporalBaseByRun.size>32)temporalBaseByRun.delete(temporalBaseByRun.keys().next().value);
  return pending;
}
export async function buildSalesTemporalFingerprint(input={},focusEvidence=null,runId=null){
  const shape=String(input.evidence_shape??'QUANTITATIVE_OBSERVATION').toUpperCase();
  if(['PERIOD_CALENDAR','HISTORICAL_PERIOD_SERIES'].includes(shape))return null;
  const measureId=String(input.measure??'VIN_SALES').toUpperCase();const measure=MEASURES[measureId];if(!measure)throw unsupportedSalesIdentifier('MEASURE',measureId,Object.keys(MEASURES));
  const focusEnd=String(input.period_to??input.period??monthFromInput(input)??'');
  if(!/^\d{4}-\d{2}$/.test(focusEnd))return null;
  const contextStart=shiftMonth(focusEnd,-24);
  const baseFilters={...(input.filters??{})};delete baseFilters.date_from;delete baseFilters.date_to;delete baseFilters.period;
  const universe=String(baseFilters.commercial_universe??input.commercial_universe??'COMPANY').toUpperCase();
  const {timeline,events}=await temporalBase(runId,contextStart,focusEnd);
  const state=new Map(),history=[];let cursor=0;
  const dimension=shape==='DIMENSIONAL_QUANTITATIVE_DATASET'?String(input.dimension??'').toUpperCase():null;
  const modelRows=timeline.resources?.catalogs?.models instanceof Map?[...timeline.resources.catalogs.models.values()]:[];
  const modelLabels=new Map(modelRows.map(row=>[String(row.modelo_id),row.modelo??null]));
  for(const period of monthSequence(contextStart,focusEnd)){
    const boundary=new Date(commercialDateForDay(period,commercialMonthDays(period))+'T23:59:59.999Z').getTime();
    while(cursor<events.length&&Number(events[cursor].time)<=boundary){
      const event=events[cursor++];
      if(event.previous)state.delete(historicalStateKey(event.previous));
      if(event.next)state.set(historicalStateKey(event.next),event.next);
    }
    let value=0;const memberCounts=new Map();let unresolved=0;
    for(const sale of state.values()){
      if(!historicalUniverseMatch(sale,universe))continue;
      if(commercialMonthForDate(saleDate(sale))!==period)continue;
      const ok=Object.entries(baseFilters).every(([k,v])=>k==='commercial_universe'||match(sale,k,v));
      if(!ok)continue;
      value++;
      if(dimension==='MODEL'){
        const id=field(sale,'model_id');
        if(id==null)unresolved++;
        else memberCounts.set(String(id),(memberCounts.get(String(id))??0)+1);
      }
    }
    if(dimension==='MODEL'){
      const members=[...memberCounts.entries()].sort((a,b)=>a[0].localeCompare(b[0],undefined,{numeric:true})).map(([member_id,count])=>({member_id,member_label:modelLabels.get(member_id)??null,value:count}));
      if(unresolved>0)members.push({member_id:'UNRESOLVED',member_label:'No resuelto',value:unresolved});
      history.push({period_identity:period,total_value:value,members});
    }else history.push({period_identity:period,value});
  }
  const contract={shape:'TEMPORAL_FINGERPRINT',measure:measure.id,dimension,context_start:contextStart,context_end:focusEnd,filters:baseFilters,focus_evidence_id:focusEvidence?.evidence_id??null};
  return {
    fingerprint_id:'p1.sales.temporal.'+evidenceId(contract).split('.').at(-1),
    evidence_contract:'p1.temporal_fingerprint',evidence_version:'0.1.0',authority:'P1_CERTIFIED',status:'CERTIFIED',
    source:DATA_SOURCE,measure:{id:measure.id,unit:measure.unit,aggregation:measure.aggregation},
    universe:{commercial_universe:universe},dimensions:{...dimensions(baseFilters),...(dimension?{breakdown_dimension:dimension}:{})},
    temporal:{period_type:'COMMERCIAL_MONTH',context_start:contextStart,context_end:focusEnd,history_window_months:24,semantics:'SAME_SLICE_CUTOFF_SAFE_HISTORY'},
    coverage:{periods:history.length,first_period:history[0]?.period_identity??null,last_period:history.at(-1)?.period_identity??null,tie_groups_resolved:timeline.tie_groups_resolved},
    payload:{history},
    delivery:{target:'LLM',p2_input:false},
    lineage:{universe_timeline:timeline.timeline,universe_timeline_version:timeline.version,recognition:timeline.lineage?.recognition??null,focus_evidence_id:focusEvidence?.evidence_id??null,certifier:'salesCertifier',certifier_version:CERTIFIER_VERSION},
  };
}

async function observeHistoricalPeriodSeries(input,measure){
  const period=monthFromInput(input);if(!period)throw new Error('PERIOD_REQUIRED');
  const [y,m]=period.split('-').map(Number);const prev=new Date(Date.UTC(y,m-2,1));
  const endMonth=`${prev.getUTCFullYear()}-${String(prev.getUTCMonth()+1).padStart(2,'0')}`;
  const startMonth=PERIOD_CLOSE_HISTORY_POLICY_V01.start_month;
  if(input.history_start_month!=null && String(input.history_start_month)!==startMonth)throw new Error('HISTORY_POLICY_VIOLATION: E06 v0.1 requires '+startMonth);
  const universe=String(input.filters?.commercial_universe??'OWN_STORES').toUpperCase();
  if(universe!=='OWN_STORES')throw new Error('UNSUPPORTED_HISTORY_UNIVERSE: '+universe);
  const timeline=await buildVentasHistoricalTimeline(startMonth,endMonth);
  const context=calculateDailyCloseBacktestContextFromTimeline(
    timeline,timeline.resources.organization,{start_month:startMonth,end_month:endMonth},new Date(),timeline.source_rows
  );
  if(context.status!=='ok')throw evidenceRequestError('HISTORICAL_SERIES_NOT_CERTIFIED',{
    next_action:'STOP',reason:'CERTIFICATION_FAILED',period,history_start_month:startMonth,history_end_month:endMonth,
    failed_validations:Object.keys(context.validation??{}).filter(key=>context.validation[key]===false),warnings:context.warnings??[]
  });
  const storeId=input.filters?.store_id==null?null:String(input.filters.store_id);
  const rows=storeId==null?context.company_observations:context.store_observations.filter(row=>String(row.sucursal_id)===storeId);
  const contract={shape:'HISTORICAL_PERIOD_SERIES',measure:measure.id,universe,period,startMonth,endMonth,store_id:storeId};
  return evidenceEnvelope(contract,'HISTORICAL_PERIOD_SERIES',{
    grain:'COMMERCIAL_MONTH_CUTOFF',measure:{id:measure.id,unit:measure.unit,aggregation:measure.aggregation},
    universe:{commercial_universe:universe},dimensions:storeId==null?{}:{store_id:storeId},
    temporal:{target_period:period,period_type:'COMMERCIAL_MONTH',history_start_month:startMonth,history_end_month:endMonth,closure:'CLOSED_PERIODS_ONLY',history_policy:PERIOD_CLOSE_HISTORY_POLICY_V01.policy_id},
    coverage:{...context.coverage,validation:context.validation,warnings:context.warnings},
    payload:{periods:rows.map(row=>({period_identity:row.target_month,cutoff:row.cutoff_date,day_of_period:row.day_of_month,observed_to_cutoff:row.observed_to_date,actual_close:row.actual_close}))},
    lineage:{...context.lineage,historical_timeline:timeline.timeline,historical_timeline_version:timeline.version,certifier:'salesCertifier',certifier_version:CERTIFIER_VERSION},
  });
}


function monthEnd(period){const [y,m]=String(period).split('-').map(Number);return new Date(Date.UTC(y,m,0)).toISOString().slice(0,10);}
async function observeSellerContributionHistory(input,measure){
  const period=monthFromInput(input);if(!period)throw new Error('PERIOD_REQUIRED');
  const storeId=input.filters?.store_id==null?null:String(input.filters.store_id);if(!storeId)throw new Error('STORE_ID_REQUIRED');
  const {cutoff,resolution:cutoffResolution}=await resolvePeriodCutoff(input,period);
  const months=Array.from({length:5},(_,i)=>shiftMonth(period,-(5-i)));
  const startMonth=months[0],endMonth=months.at(-1);
  const timeline=await buildVentasHistoricalTimeline(startMonth,endMonth);
  const context=calculateDailyCloseBacktestContextFromTimeline(timeline,timeline.resources.organization,{start_month:startMonth,end_month:endMonth},new Date(),timeline.source_rows);
  if(context.status!=='ok')throw new Error('SELLER_HISTORY_NOT_CERTIFIED');
  const roster=await queryDb(`
    SELECT DISTINCT ps.persona_id::text AS seller_id, pm.nombre_canonico AS seller_label,
           ps.valid_from, ps.valid_to, ps.vigente, r.valid_from AS role_from, r.valid_to AS role_to, r.vigente AS role_vigente
    FROM persona_sucursal ps
    JOIN persona_roles r ON r.persona_id=ps.persona_id AND r.rol='VENDEDOR_TIENDA'
    JOIN personas_master pm ON pm.persona_id=ps.persona_id
    JOIN sucursales_master s ON s.sucursal_id=ps.sucursal_id
    WHERE ps.rol='VENDEDOR_TIENDA' AND ps.sucursal_id::text=$1 AND s.tipo_canal='CIDEF'
      AND COALESCE(ps.valid_from,'-infinity'::date) <= $2::date
      AND COALESCE(ps.valid_to,'infinity'::date) >= $2::date
      AND COALESCE(r.valid_from,'-infinity'::date) <= $2::date
      AND COALESCE(r.valid_to,'infinity'::date) >= $2::date
      AND ps.vigente=true AND r.vigente=true
  `,[storeId,cutoff]);
  const intervals=await queryDb(`
    SELECT ps.persona_id::text AS seller_id, ps.valid_from, ps.valid_to, r.valid_from AS role_from, r.valid_to AS role_to
    FROM persona_sucursal ps JOIN persona_roles r ON r.persona_id=ps.persona_id AND r.rol='VENDEDOR_TIENDA'
    WHERE ps.rol='VENDEDOR_TIENDA' AND ps.sucursal_id::text=$1
  `,[storeId]);
  const bySeller=new Map();for(const row of intervals){if(!bySeller.has(row.seller_id))bySeller.set(row.seller_id,[]);bySeller.get(row.seller_id).push(row);}
  const activeAt=(sellerId,date)=>(bySeller.get(String(sellerId))??[]).some(x=>{
    const from=[x.valid_from,x.role_from].filter(Boolean).map(v=>String(v).slice(0,10)).sort().at(-1)??null;
    const to=[x.valid_to,x.role_to].filter(Boolean).map(v=>String(v).slice(0,10)).sort()[0]??null;
    return (!from||from<=date)&&(!to||to>=date);
  });
  const storeClose=new Map();for(const row of context.store_observations){if(String(row.sucursal_id)!==storeId)continue;const key=row.target_month;const prior=storeClose.get(key);if(!prior||row.day_of_month>prior.day_of_month)storeClose.set(key,row);}
  const sellerClose=new Map();for(const row of context.seller_observations){if(String(row.sucursal_id)!==storeId)continue;const key=row.target_month+'|'+row.persona_id;const prior=sellerClose.get(key);if(!prior||row.day_of_month>prior.day_of_month)sellerClose.set(key,row);}
  const sellers=[];
  for(const seller of roster){
    const sellerMonths=months.map(m=>{const end=monthEnd(m),store=storeClose.get(m);if(!store||!activeAt(seller.seller_id,end))return null;const sr=sellerClose.get(m+'|'+seller.seller_id);return {period_identity:m,seller_sales:Number(sr?.actual_close??0),store_sales:Number(store.actual_close)};}).filter(Boolean);
    if(sellerMonths.length===5&&sellerMonths.every(x=>x.store_sales>0))sellers.push({seller_id:seller.seller_id,seller_label:seller.seller_label??null,months:sellerMonths});
  }
  const contract={shape:'SELLER_CONTRIBUTION_HISTORY',measure:measure.id,period,cutoff,store_id:storeId,months};
  return evidenceEnvelope(contract,'SELLER_CONTRIBUTION_HISTORY',{
    grain:'ACTIVE_SELLER_X_CLOSED_MONTH',measure:{id:measure.id,unit:measure.unit,aggregation:measure.aggregation},
    universe:{commercial_universe:'OWN_STORES'},dimensions:{store_id:storeId},
    temporal:{target_period:period,cutoff,cutoff_resolution:cutoffResolution,history_start_month:startMonth,history_end_month:endMonth,closure:'CLOSED_PERIODS_ONLY',window_months:5},
    coverage:{active_sellers:roster.length,evaluable_sellers:sellers.length,non_evaluable_active_sellers:roster.length-sellers.length,required_closed_months:5},
    payload:{sellers},
    lineage:{historical_timeline:timeline.timeline,historical_timeline_version:timeline.version,roster:'persona_sucursal + persona_roles',certifier:'salesCertifier',certifier_version:CERTIFIER_VERSION},
  });
}

export async function observeSalesEvidence(input={},runId=null){
  const measureId=String(input.measure??'VIN_SALES').toUpperCase();const measure=MEASURES[measureId];if(!measure)throw unsupportedSalesIdentifier('MEASURE',measureId,Object.keys(MEASURES));
  const shape=String(input.evidence_shape??'QUANTITATIVE_OBSERVATION').toUpperCase();
  if(shape==='QUANTITATIVE_OBSERVATION')return observeSales(input);
  if(shape==='CUMULATIVE_PERIOD_OBSERVATION')return observeCumulativePeriod(input,measure);
  if(shape==='PERIOD_CALENDAR')return observePeriodCalendar(input,measure);
  if(shape==='HISTORICAL_PERIOD_SERIES')return observeHistoricalPeriodSeries(input,measure);
  if(shape==='PERIOD_OBSERVATION_SERIES')return observePeriodObservationSeries(input,measure,runId);
  if(shape==='DAILY_OBSERVATION_SERIES')return observeDailySalesSeries(input,measure,runId);
  if(shape==='DIMENSIONAL_QUANTITATIVE_DATASET')return observeDimensionalQuantitativeDataset(input,measure);
  if(shape==='SELLER_CONTRIBUTION_HISTORY')return observeSellerContributionHistory(input,measure);
  throw new Error('UNSUPPORTED_EVIDENCE_SHAPE: '+shape);
}

// Full daily source covers N-1; a successfully loaded intraday SALES/NV pair covers its own date.
async function salesAvailability(request, query = queryDb, now = new Date()) {
  const time=request.time??{}, filters=request.filters??{};
  const month=/^\d{4}-(0[1-9]|1[0-2])$/;
  const validDate=d=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&
    Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d;
  const previousDay=d=>new Date(Date.parse(d+'T00:00:00Z')-86400000).toISOString().slice(0,10);
  const monthEnd=m=>new Date(Date.UTC(Number(m.slice(0,4)),Number(m.slice(5)),0)).toISOString().slice(0,10);
  const parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'America/Santiago',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).map(p=>[p.type,p.value]));
  const today=parts.year+'-'+parts.month+'-'+parts.day;
  const dailyExpected=previousDay(today);
  const series=time.from_period!=null||time.to_period!=null||time.bucket!=null;
  const daily=filters.date_from!=null||filters.date_to!=null;
  if(daily&&(!validDate(filters.date_from)||!validDate(filters.date_to)||filters.date_from>filters.date_to||Object.keys(time).length))return null;
  if(series&&(!month.test(time.from_period??'')||!month.test(time.to_period??'')||time.from_period>time.to_period||!['MONTH','DAY'].includes(time.bucket)||time.period!=null||time.cutoff!=null||daily))return null;
  if(!daily&&!series&&(!month.test(time.period??'')||(time.cutoff!=null&&(!validDate(time.cutoff)||time.cutoff.slice(0,7)!==time.period))))return null;
  const from=daily?filters.date_from:series?time.from_period+'-01':time.period+'-01';
  const to=daily?filters.date_to:series?monthEnd(time.to_period):time.cutoff??monthEnd(time.period);
  const explicit=daily||time.cutoff!=null;
  if(from>today||(explicit&&to>today))throw evidenceRequestError('SALES_NOT_AVAILABLE',{next_action:'STOP',availability:'NOT_AVAILABLE',reason:'AFTER_CURRENT_CHILE_DAY',expected_through:today,requested_from:from,requested_to:to});
  const storeIds=filters.store_id==null?[]:(Array.isArray(filters.store_id)?filters.store_id:[filters.store_id]).map(String);
  if(storeIds.some(id=>!/^\d+$/.test(id)))throw evidenceRequestError('SALES_INVALID_SCOPE',{next_action:'CORRECT_REQUEST',availability:'INVALID_SCOPE',dimension:'STORE'});
  const [load]=await query(`WITH loaded AS (
    SELECT source_date,completed_at,result FROM public.sales_raw_refresh_runs
    WHERE result->>'status'='LOADED' AND coalesce(result->>'notes_only','false')<>'true'
  ), full_load AS (
    SELECT max(source_date)::text AS source_date FROM loaded WHERE NOT (result ? 'intraday_sequence')
  ), latest_sales AS (
    SELECT source_date::text AS commercial_source_date,
      result->>'intraday_sequence' AS intraday_sequence,
      completed_at::text AS commercial_loaded_at,
      result->'sources'->'ventas_raw'->'commercialDateAdjustments' AS commercial_date_receipt
    FROM loaded ORDER BY completed_at DESC,source_date DESC LIMIT 1
  )
  SELECT full_load.source_date,latest_sales.commercial_source_date,latest_sales.intraday_sequence,latest_sales.commercial_loaded_at,latest_sales.commercial_date_receipt
  FROM full_load LEFT JOIN latest_sales ON true`);
  if(storeIds.length){
    const rows=await query("SELECT sucursal_id::text AS id FROM public.sucursales_master WHERE sucursal_id::text=ANY($1::text[])",[storeIds]);
    const known=new Set(rows.map(r=>String(r.id)));
    const missing=storeIds.filter(id=>!known.has(id));
    if(missing.length)throw evidenceRequestError('SALES_INVALID_SCOPE',{next_action:'CORRECT_REQUEST',availability:'INVALID_SCOPE',dimension:'STORE',unknown_ids:missing});
  }
  // A complete daily source covers N-1; a successful numbered SALES/NV
  // pair covers its own date up to the recorded load. Never infer coverage
  // from the latest transaction (zero sales is a valid loaded result).
  const latest=load?.commercial_source_date;
  const full=load?.source_date;
  const sequence=load?.intraday_sequence;
  const intraday=sequence!=null;
  const validSequence=!intraday||/^\d+$/.test(String(sequence))&&Number.isSafeInteger(Number(sequence))&&Number(sequence)>0;
  const validSource=validDate(full)&&validDate(latest)&&latest>=full&&latest<=today&&validSequence;
  const through=validSource?(intraday?latest:previousDay(latest)):null;
  const expected=through===today?today:dailyExpected;
  if(!through||from>through||(explicit&&to>through))throw evidenceRequestError('SALES_NOT_AVAILABLE',{next_action:'STOP',availability:'NOT_AVAILABLE',reason:!validDate(full)?'NO_FULL_SOURCE_LOAD':!validSource?'COMMERCIAL_SOURCE_NOT_CERTIFIED':'REQUEST_EXCEEDS_LOADED_COVERAGE',expected_through:expected,available_through:through,requested_from:from,requested_to:to});
  if(series&&to>through)throw evidenceRequestError('SALES_NOT_AVAILABLE',{next_action:'CORRECT_REQUEST',availability:'NOT_AVAILABLE',reason:'SERIES_REQUIRES_COVERED_MONTHS',available_through:through,expected_through:expected});
  const status=to<=through?'AVAILABLE':through<expected?'STALE':'AVAILABLE';
  return {status,expected_through:expected,available_through:through,requested_from:from,requested_to:to,observed_through:to<through?to:through,period_complete:to<=through,source_date:load.source_date,commercial_source_date:latest,source_mode:intraday?'INTRADAY':'DAILY',intraday_sequence:intraday?Number(sequence):null,loaded_at:load.commercial_loaded_at??null};
}
export async function resolveSalesObservation(request, runId = null, requestedShape = null) {
  // Keep the existing resolver as authority for measure, shape and filter syntax.
  const availability=await salesAvailability(request??{});
  let scoped=request;
  if(availability&&request.time?.period&&request.time.cutoff==null&&!availability.period_complete){
    const cutoff=availability.observed_through;
    if(request.group_by?.length||requestedShape==='CUMULATIVE_PERIOD_OBSERVATION')
      scoped={...request,time:{...request.time,cutoff}};
    else scoped={...request,time:undefined,filters:{...request.filters,date_from:availability.requested_from,date_to:cutoff}};
  }
  const result=await resolveSalesObservationCore(scoped,runId,requestedShape);
  return availability?{...result,availability}:result;
}
async function resolveSalesObservationCore(request, runId = null, requestedShape = null) {
  const {measure: identifier, time, filters = {}, group_by = []} = request ?? {};
  if (typeof identifier !== 'string' || !identifier.trim()) throw new Error('SALES_MEASURE_REQUIRED');
  if (Object.keys(request).some(key => !['measure','time','filters','group_by'].includes(key))) {
    throw new Error('UNSUPPORTED_SALES_DECLARATIVE_FIELD');
  }
  if (time != null && (typeof time !== 'object' || Array.isArray(time) ||
      Object.keys(time).some(key => !['period','cutoff','from_period','to_period','bucket'].includes(key)))) {
    throw new Error('UNSUPPORTED_SALES_DECLARATIVE_TIME');
  }
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw new Error('INVALID_SALES_FILTERS');

  if (!Array.isArray(group_by) || group_by.length > 1 ||
      group_by.some(dimension => typeof dimension !== 'string' || !dimension.trim())) {
    throw new Error('UNSUPPORTED_SALES_DECLARATIVE_GROUP_BY');
  }

  const qualifiedMeasure = identifier.trim().toUpperCase();
  const prefix = DATA_SOURCE + '.';
  const measure = qualifiedMeasure.startsWith(prefix) ? qualifiedMeasure.slice(prefix.length) : qualifiedMeasure;
  const {period, cutoff, from_period, to_period, bucket} = time ?? {};
  if(requestedShape==='CUMULATIVE_PERIOD_OBSERVATION' && (group_by.length || filters.date_from!=null || filters.date_to!=null || from_period!=null || to_period!=null || bucket!=null))
    throw evidenceRequestError('INVALID_EVIDENCE_REQUEST',{next_action:'CORRECT_REQUEST',reason:'CUMULATIVE_REQUIRES_PERIOD_WITH_OPTIONAL_CUTOFF_NO_GROUP_OR_RANGE'});
  if (filters.date_from != null || filters.date_to != null) {
    if (Object.keys(time ?? {}).length) throw new Error('SALES_PERIOD_DATE_CONFLICT');
    const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
    if (!validDate(filters.date_from) || !validDate(filters.date_to) || filters.date_from > filters.date_to)
      throw new Error('INVALID_SALES_DATE_RANGE');
    const [dimension] = group_by;
    if (runId && process.env.SALES_SQL_FIRST_ENABLED === 'true') {
      const {planSalesCandidates}=await import('../../scripts/semantic-sales-prototype.mjs');
      const plan=planSalesCandidates(filters,filters.date_to);
      if(plan){
        const {getSalesRunFactSet}=await import('./sales/preparation.js');
        const {observeSalesSelection}=await import('./sales/operations.js');
        const {factSet}=await getSalesRunFactSet(runId,{
          commercial_universe:plan.commercial_universe,cutoff_date:filters.date_to,candidate_filters:plan.filters,
        });
        return observeSalesSelection(factSet.select(plan.filters),{measure,group_by});
      }
    }
    return observeSalesEvidence({measure, filters, dimension,
      evidence_shape:dimension ? 'DIMENSIONAL_QUANTITATIVE_DATASET' : 'QUANTITATIVE_OBSERVATION'});
  }
  if (time == null) throw new Error('UNSUPPORTED_SALES_DECLARATIVE_TIME');
  if (from_period != null || to_period != null || bucket != null) {
    if (period != null || cutoff != null || group_by.length || !['MONTH','DAY'].includes(bucket)) {
      throw new Error('UNSUPPORTED_SALES_DECLARATIVE_SERIES');
    }
    return observeSalesEvidence({measure, filters, evidence_shape:bucket==='DAY'?'DAILY_OBSERVATION_SERIES':'PERIOD_OBSERVATION_SERIES',
      period_from:from_period, period_to:to_period},runId);
  }

  if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error('PERIOD_REQUIRED');
  // Legacy paths accept a date prefix. The declarative cutoff must be a date only.
  if (cutoff != null && (typeof cutoff !== 'string' || cutoff.length !== 10)) {
    throw new Error('date must use YYYY-MM-DD');
  }
  if (cutoff != null && cutoff.slice(0,7)!==period) throw new Error('CUTOFF_OUTSIDE_PERIOD');
  const [dimension] = group_by;
  // Explicit shape without a cutoff delegates to the existing certified cutoff resolver.
  // Do not change ordinary monthly observations or the explicit-cutoff SQL-first path.
  if(requestedShape==='CUMULATIVE_PERIOD_OBSERVATION' && cutoff==null)
    return observeSalesEvidence({measure,filters,period,evidence_shape:requestedShape},runId);
  const evidence_shape = dimension ? 'DIMENSIONAL_QUANTITATIVE_DATASET' :
    cutoff != null ? 'CUMULATIVE_PERIOD_OBSERVATION' : 'QUANTITATIVE_OBSERVATION';
  if(runId && dimension && cutoff==null && process.env.SALES_SQL_FIRST_ENABLED==='true' &&
      process.env.SALES_SQL_FIRST_SCOPE_CERTIFIED==='true' && DIMENSIONS[String(dimension).toUpperCase()]){
    const end=commercialDateForDay(period,commercialMonthDays(period));
    const start=commercialDateForDay(period,1);
    const {planSalesCandidates}=await import('../../scripts/semantic-sales-prototype.mjs');
    const plan=planSalesCandidates({...filters,commercial_universe:filters.commercial_universe??'COMPANY',date_from:start,date_to:end},end);
    if(plan){
      const {prepareBoundedSalesObservations}=await import('./sales/preparation.js');
      const capture=await prepareBoundedSalesObservations({commercial_universe:'COMPANY',date_from:start,date_to:end});
      if(capture){
        const latest=capture.latestCutoff();
        if(!latest)throw new Error('NO_CERTIFIED_DATA_IN_PERIOD');
        const scoped={...plan.filters,date_to:latest};
        const {observeSalesSelection}=await import('./sales/operations.js');
        return observeSalesSelection(capture.factSet(scoped).select(scoped),{
          measure,group_by,period,cutoff_resolution:'LATEST_CERTIFIED_AVAILABLE',
        });
      }
    }
  }
  // SQL-first is an opt-in input reduction. P1 still recognizes and observes
  // the candidate VINs; unsupported scopes retain the existing full-source path.
  if (runId && (cutoff != null || !dimension) && process.env.SALES_SQL_FIRST_ENABLED === 'true') {
    const end=cutoff??commercialDateForDay(period,commercialMonthDays(period));
    const candidateFilters = {...filters,
      commercial_universe: filters.commercial_universe ?? 'COMPANY',
      date_from: commercialDateForDay(period, 1), date_to: end};
    const {planSalesCandidates} = await import('../../scripts/semantic-sales-prototype.mjs');
    const plan=planSalesCandidates(candidateFilters,end);
    if (plan) {
      const {getSalesRunFactSet} = await import('./sales/preparation.js');
      const {observeSalesSelection} = await import('./sales/operations.js');
      const {factSet} = await getSalesRunFactSet(runId, {
        commercial_universe: plan.commercial_universe,
        cutoff_date: end, candidate_filters: plan.filters,
      });
      const partial = observeSalesSelection(factSet.select(plan.filters), {
        measure, group_by, period: dimension ? period : null,
        cutoff_resolution: 'EXPLICIT',
      });
      // For an explicitly enabled, proven-complete scope, preserve the
      // existing certified cumulative contract; partial diagnostics never do.
      if (!dimension && cutoff != null) {
        const scoped=factSet.ref.source_scope==='SCOPED_CERTIFIED';
        return {
          ...partial,
          evidence_id:evidenceId(scoped?{
            shape:'CUMULATIVE_PERIOD_OBSERVATION',measure,period,cutoff,
            filters:plan.filters,
          }:{
            source:DATA_SOURCE,measure,period,cutoff,filters:plan.filters,
            source_scope:'PARTIAL_SOURCE',shape:'CUMULATIVE_PERIOD_OBSERVATION',
          }),
          evidence_contract:scoped?'p1.cumulative_period_observation':
            'p1.sql_first_partial_cumulative_period_observation',
          payload:{observed_value:partial.payload.value},
          temporal:{...partial.temporal,period_identity:period,
            period_type:'COMMERCIAL_MONTH',cutoff,cutoff_resolution:'EXPLICIT'},
        };
      }
      return partial;
    }
  }
  return observeSalesEvidence({measure, filters, period, cutoff, dimension, evidence_shape});
}
