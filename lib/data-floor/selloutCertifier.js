import { createHash } from 'node:crypto';
import { azureQuery } from '../azure-postgres.js';

const VERSION = '0.1.0';
const FILTERS = ['period','brand','dealer_group_id','model_id','version_id','family'];
const PRODUCT_FILTERS=['model_id','version_id','family'];
const PRODUCT_DIMENSIONS=['MODEL','VERSION','DEALER_MODEL','DEALER_VERSION','FAMILY','DEALER_FAMILY'];
const DIMENSIONS=['DEALER_GROUP','BRAND','DEALER_BRAND',...PRODUCT_DIMENSIONS];
const PRODUCT_SNAPSHOT='dealer_monthly_product_sellout_snapshots';
const BASE_SNAPSHOT='dealer_monthly_sellout_snapshots';
const isProduct = input => PRODUCT_DIMENSIONS.includes(String(input.dimension||'').toUpperCase()) || PRODUCT_FILTERS.some(k=>input.filters?.[k]!=null) || input.fields?.some(k=>['model_id','model','version_id','version','family'].includes(k));
const FIELDS = ['period','dealer_group_id','dealer_name','brand','vin_count'];
const PRODUCT_FIELDS=[...FIELDS,'family','model_id','model','version_id','version'];
const isoMonth = value => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(value || ''));

function validate(input = {}) {
  const f = { ...input.filters };
  for (const key of Object.keys(f)) if (!FILTERS.includes(key)) throw new Error('UNSUPPORTED_SELL_OUT_FILTER: ' + key);
  if (input.period != null && f.period != null && input.period !== f.period) throw new Error('SELL_OUT_PERIOD_CONFLICT');
  if (input.period != null) f.period = input.period;
  if (!isoMonth(f.period)) throw new Error('SELL_OUT_PERIOD_REQUIRED');
  if (f.brand != null && !['FOTON','DONGFENG','UNRESOLVED'].includes(String(f.brand).toUpperCase()))
    throw new Error('UNSUPPORTED_SELL_OUT_BRAND');
  return f;
}
async function rows(input = {}) {
  const f = validate(input), params = [f.period], conditions = ['s.period=$1'];
  if (f.brand != null) { params.push(String(f.brand).toUpperCase()); conditions.push('s.brand=$' + params.length); }
  if (f.dealer_group_id != null) { params.push(Number(f.dealer_group_id)); conditions.push('s.dealer_group_id=$' + params.length); }
  const product=isProduct(input), snapshot=product?PRODUCT_SNAPSHOT:BASE_SNAPSHOT;
  for(const key of PRODUCT_FILTERS) if(f[key]!=null) {
    if(key!=='family' && !/^\\d+$/.test(String(f[key]))) throw new Error('INVALID_SELL_OUT_PRODUCT_ID');
    params.push(f[key]); conditions.push('s.'+key+'=
  if (!Number(available?.n)) throw new Error('SELL_OUT_SNAPSHOT_NOT_PUBLISHED');
  const result = await azureQuery(`SELECT s.period,s.dealer_group_id,
    coalesce(g.nombre_canonico,'No resuelto') AS dealer_name,
    s.brand,s.vin_count${product?',s.family,s.model_id,s.model,s.version_id,s.version':''}
    FROM public.${snapshot} s
    LEFT JOIN public.dealer_groups g ON g.dealer_group_id=s.dealer_group_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY s.vin_count DESC,s.dealer_group_id,s.brand${product?',s.model_id,s.version_id':''}`,params);
  return { f, snapshot, product, result: result.map(r=>({...r,vin_count:Number(r.vin_count)})) };
}
export function describeSellout() {
  return {
    source:'SELL_OUT',version:VERSION,meaning:'CIDEF dealer VIN registered in RVM, grouped by dealer and brand.',
    grain:'one dealer, brand and calendar month; unique registered VIN',
    date_semantics:{period:'vehiculo_canonico.fecha_inscripcion_rvm, not sale invoice date'},
    filters:FILTERS,fields:PRODUCT_FIELDS,
    measures:[{id:'VIN_SELL_OUT',unit:'VIN',aggregation:'SUM_PRECOMPUTED_DISTINCT_VIN'}],
    dimensions:DIMENSIONS,
    semantic_constraints:['No sell-in date restriction. Snapshot refreshed with canonical SALES/RVM data. Use time.period or filters.period YYYY-MM; conflicting periods are rejected.',
      'Unresolved dealers use dealer_group_id=0; unresolved brands are shown separately.'],
    operations:['DESCRIBE','INSPECT','FETCH','OBSERVE'],
    evidence_shapes:['QUANTITATIVE_OBSERVATION','DIMENSIONAL_QUANTITATIVE_DATASET'],
    boolean_logic:'AND between filters',
    lineage:{source:'vehiculo_canonico',snapshot:'dealer_monthly_sellout_snapshots'}
  };
}
function unresolvedVinCount(result) {
  return result.filter(r=>String(r.dealer_group_id)==='0'||r.brand==='UNRESOLVED').reduce((n,r)=>n+r.vin_count,0);
}
export async function inspectSellout(input = {}) {
  const {f,result,snapshot,product} = await rows(input);
  return {source:'SELL_OUT',operation:'INSPECT',filters:f,
    size:{source_n:result.length,filtered_n:result.length},
    shape:{brands:new Set(result.map(r=>r.brand)).size,dealers:new Set(result.map(r=>r.dealer_group_id)).size},
    quality:{coverage:{unresolved_vins:unresolvedVinCount(result)},validation:{snapshot_based:true},warnings:[]},
    lineage:{snapshot}};
}
export async function fetchSellout(input = {}) {
  const fields = input.fields?.length ? input.fields : isProduct(input)?PRODUCT_FIELDS:FIELDS;
  if (fields.some(f=>!PRODUCT_FIELDS.includes(f))) throw new Error('UNSUPPORTED_SELL_OUT_FIELD');
  const {f,result,snapshot,product}=await rows(input);
  return {source:'SELL_OUT',operation:'FETCH',dataset:'DEALER_SELLOUT_SNAPSHOT',version:VERSION,
    filters:f,grain:product?'DEALER_PRODUCT_MONTH':'DEALER_BRAND_MONTH',size:{source_n:result.length,filtered_n:result.length},
    rows:result.map(row=>Object.fromEntries(fields.map(field=>[field,row[field]]))),
    quality:{validation:{snapshot_based:true},warnings:[]},lineage:{snapshot}};
}
export async function observeSellout(input = {}) {
  if (input.measure !== 'VIN_SELL_OUT') throw new Error('UNSUPPORTED_SELL_OUT_MEASURE');
  const dim=String(input.dimension||'').toUpperCase();
  if (input.evidence_shape==='DIMENSIONAL_QUANTITATIVE_DATASET' && !DIMENSIONS.includes(dim))
    throw new Error('UNSUPPORTED_SELL_OUT_DIMENSION');
  const {f,result}=await rows(input);
  const value=result.reduce((n,r)=>n+r.vin_count,0);
  const grouped = new Map();
  const productGroup = PRODUCT_DIMENSIONS.includes(dim);
  const productKeys = dim.endsWith('VERSION')?['model_id','model','version_id','version']:dim.endsWith('MODEL')?['model_id','model']:['family'];
  for (const r of result) {
    if(productGroup){
      const attributes=Object.fromEntries([... (dim.startsWith('DEALER_')?['dealer_group_id','dealer_name']:[]),'brand',...productKeys].map(k=>[k,r[k]??null]));
      const key=JSON.stringify(attributes);
      const prior=grouped.get(key);
      if(prior) prior.value+=r.vin_count;
      else grouped.set(key,{...attributes,member_id:key,value:r.vin_count});
      continue;
    }
    const key = dim==='BRAND' ? r.brand : dim==='DEALER_GROUP' ? String(r.dealer_group_id) : r.dealer_group_id+'|'+r.brand;
    const prior=grouped.get(key);
    if (prior) prior.value+=r.vin_count;
    else grouped.set(key,{dealer_group_id:r.dealer_group_id,dealer_name:r.dealer_name,brand:r.brand,value:r.vin_count});
  }
  const members=[...grouped.values()].map(r=>productGroup?r:dim==='BRAND'
    ? {member_id:r.brand,member_label:r.brand,value:r.value}
    : dim==='DEALER_GROUP' ? {member_id:String(r.dealer_group_id),member_label:r.dealer_name,value:r.value}
    : r);
  const identity = JSON.stringify([VERSION,f,dim,members]);
  return {evidence_id:'p1.sellout.'+createHash('sha256').update(identity).digest('hex').slice(0,24),
    evidence_contract:'p1.'+(dim?'dimensional_quantitative_dataset':'quantitative_observation'),
    evidence_version:VERSION,authority:'P1_CERTIFIED',status:'CERTIFIED',source:'SELL_OUT',operation:'OBSERVE',
    grain:'REGISTERED_DEALER_VIN',measure:{id:'VIN_SELL_OUT',unit:'VIN',aggregation:'SUM_PRECOMPUTED_DISTINCT_VIN'},
    universe:{commercial_universe:'DEALERS'},dimensions:{...(dim?{dimension:dim}:{})},
    temporal:{period_identity:f.period,date_semantics:'fecha_inscripcion_rvm'},
    coverage:{filtered_n:value,unresolved_n:unresolvedVinCount(result),...(product?{unresolved_product_n:result.filter(r=>String(r.version_id)==='0'||String(r.model_id)==='0').reduce((n,r)=>n+r.vin_count,0)}:{})},
    payload:dim?{members}: {value},lineage:{snapshot,filters:f}};
}

/** Declarative adapter over the existing SQL-filtered SELL_OUT certifier. */
export async function resolveSelloutObservation(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request) ||
      Object.keys(request).some(key => !['measure','time','filters','group_by'].includes(key)))
    throw new Error('UNSUPPORTED_SELL_OUT_DECLARATIVE_REQUEST');
  const {measure,time={},filters={},group_by=[]}=request;
  if (measure !== 'VIN_SELL_OUT' && measure !== 'SELL_OUT.VIN_SELL_OUT')
    throw new Error('UNSUPPORTED_SELL_OUT_MEASURE');
  if (!time || typeof time !== 'object' || Array.isArray(time) ||
      Object.keys(time).some(key => key !== 'period'))
    throw new Error('UNSUPPORTED_SELL_OUT_DECLARATIVE_TIME');
  if (!filters || typeof filters !== 'object' || Array.isArray(filters) ||
      Object.keys(filters).some(key => !FILTERS.includes(key)))
    throw new Error('UNSUPPORTED_SELL_OUT_DECLARATIVE_FILTER');
  if (!Array.isArray(group_by) || group_by.length > 1 ||
      group_by.some(key => !DIMENSIONS.includes(key)))
    throw new Error('UNSUPPORTED_SELL_OUT_DECLARATIVE_GROUP_BY');
  if (time.period != null && filters.period != null && time.period !== filters.period) throw new Error('SELL_OUT_PERIOD_CONFLICT');
  const period=time.period ?? filters.period;
  if (typeof period !== 'string' || !isoMonth(period)) throw new Error('SELL_OUT_PERIOD_REQUIRED');
  return observeSellout({
    measure:'VIN_SELL_OUT',period,filters,
    ...(group_by.length ? {dimension:group_by[0],evidence_shape:'DIMENSIONAL_QUANTITATIVE_DATASET'} : {}),
  });
}
+params.length);
  }
  const [available] = await azureQuery('SELECT count(*)::int AS n FROM public.'+snapshot);
  if (!Number(available?.n)) throw new Error('SELL_OUT_SNAPSHOT_NOT_PUBLISHED');
  const result = await azureQuery(`SELECT s.period,s.dealer_group_id,
    coalesce(g.nombre_canonico,'No resuelto') AS dealer_name,
    s.brand,s.vin_count
    FROM public.dealer_monthly_sellout_snapshots s
    LEFT JOIN public.dealer_groups g ON g.dealer_group_id=s.dealer_group_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY s.vin_count DESC,s.dealer_group_id,s.brand`,params);
  return { f, result: result.map(r=>({...r,vin_count:Number(r.vin_count)})) };
}
export function describeSellout() {
  return {
    source:'SELL_OUT',version:VERSION,meaning:'CIDEF dealer VIN registered in RVM, grouped by dealer and brand.',
    grain:'one dealer, brand and calendar month; unique registered VIN',
    date_semantics:{period:'vehiculo_canonico.fecha_inscripcion_rvm, not sale invoice date'},
    filters:FILTERS,fields:FIELDS,
    measures:[{id:'VIN_SELL_OUT',unit:'VIN',aggregation:'SUM_PRECOMPUTED_DISTINCT_VIN'}],
    dimensions:['DEALER_GROUP','BRAND','DEALER_BRAND'],
    semantic_constraints:['No sell-in date restriction. Snapshot refreshed with canonical SALES/RVM data. Use time.period or filters.period YYYY-MM; conflicting periods are rejected.',
      'Unresolved dealers use dealer_group_id=0; unresolved brands are shown separately.'],
    operations:['DESCRIBE','INSPECT','FETCH','OBSERVE'],
    evidence_shapes:['QUANTITATIVE_OBSERVATION','DIMENSIONAL_QUANTITATIVE_DATASET'],
    boolean_logic:'AND between filters',
    lineage:{source:'vehiculo_canonico',snapshot:'dealer_monthly_sellout_snapshots'}
  };
}
function unresolvedVinCount(result) {
  return result.filter(r=>String(r.dealer_group_id)==='0'||r.brand==='UNRESOLVED').reduce((n,r)=>n+r.vin_count,0);
}
export async function inspectSellout(input = {}) {
  const {f,result} = await rows(input);
  return {source:'SELL_OUT',operation:'INSPECT',filters:f,
    size:{source_n:result.length,filtered_n:result.length},
    shape:{brands:new Set(result.map(r=>r.brand)).size,dealers:new Set(result.map(r=>r.dealer_group_id)).size},
    quality:{coverage:{unresolved_vins:unresolvedVinCount(result)},validation:{snapshot_based:true},warnings:[]},
    lineage:{snapshot}};
}
export async function fetchSellout(input = {}) {
  const fields = input.fields?.length ? input.fields : FIELDS;
  if (fields.some(f=>!FIELDS.includes(f))) throw new Error('UNSUPPORTED_SELL_OUT_FIELD');
  const {f,result}=await rows(input);
  return {source:'SELL_OUT',operation:'FETCH',dataset:'DEALER_SELLOUT_SNAPSHOT',version:VERSION,
    filters:f,grain:'DEALER_BRAND_MONTH',size:{source_n:result.length,filtered_n:result.length},
    rows:result.map(row=>Object.fromEntries(fields.map(field=>[field,row[field]]))),
    quality:{validation:{snapshot_based:true},warnings:[]},lineage:{snapshot}};
}
export async function observeSellout(input = {}) {
  if (input.measure !== 'VIN_SELL_OUT') throw new Error('UNSUPPORTED_SELL_OUT_MEASURE');
  const dim=String(input.dimension||'').toUpperCase();
  if (input.evidence_shape==='DIMENSIONAL_QUANTITATIVE_DATASET' && !DIMENSIONS.includes(dim))
    throw new Error('UNSUPPORTED_SELL_OUT_DIMENSION');
  const {f,result}=await rows(input);
  const value=result.reduce((n,r)=>n+r.vin_count,0);
  const grouped = new Map();
  for (const r of result) {
    const key = dim==='BRAND' ? r.brand : dim==='DEALER_GROUP' ? String(r.dealer_group_id) : r.dealer_group_id+'|'+r.brand;
    const prior=grouped.get(key);
    if (prior) prior.value+=r.vin_count;
    else grouped.set(key,{dealer_group_id:r.dealer_group_id,dealer_name:r.dealer_name,brand:r.brand,value:r.vin_count});
  }
  const members=[...grouped.values()].map(r=>dim==='BRAND'
    ? {member_id:r.brand,member_label:r.brand,value:r.value}
    : dim==='DEALER_GROUP' ? {member_id:String(r.dealer_group_id),member_label:r.dealer_name,value:r.value}
    : r);
  const identity = JSON.stringify([VERSION,f,dim,members]);
  return {evidence_id:'p1.sellout.'+createHash('sha256').update(identity).digest('hex').slice(0,24),
    evidence_contract:'p1.'+(dim?'dimensional_quantitative_dataset':'quantitative_observation'),
    evidence_version:VERSION,authority:'P1_CERTIFIED',status:'CERTIFIED',source:'SELL_OUT',operation:'OBSERVE',
    grain:'REGISTERED_DEALER_VIN',measure:{id:'VIN_SELL_OUT',unit:'VIN',aggregation:'SUM_PRECOMPUTED_DISTINCT_VIN'},
    universe:{commercial_universe:'DEALERS'},dimensions:{...(dim?{dimension:dim}:{})},
    temporal:{period_identity:f.period,date_semantics:'fecha_inscripcion_rvm'},
    coverage:{filtered_n:value,unresolved_n:unresolvedVinCount(result)},
    payload:dim?{members}: {value},lineage:{snapshot:'dealer_monthly_sellout_snapshots',filters:f}};
}

/** Declarative adapter over the existing SQL-filtered SELL_OUT certifier. */
export async function resolveSelloutObservation(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request) ||
      Object.keys(request).some(key => !['measure','time','filters','group_by'].includes(key)))
    throw new Error('UNSUPPORTED_SELL_OUT_DECLARATIVE_REQUEST');
  const {measure,time={},filters={},group_by=[]}=request;
  if (measure !== 'VIN_SELL_OUT' && measure !== 'SELL_OUT.VIN_SELL_OUT')
    throw new Error('UNSUPPORTED_SELL_OUT_MEASURE');
  if (!time || typeof time !== 'object' || Array.isArray(time) ||
      Object.keys(time).some(key => key !== 'period'))
    throw new Error('UNSUPPORTED_SELL_OUT_DECLARATIVE_TIME');
  if (!filters || typeof filters !== 'object' || Array.isArray(filters) ||
      Object.keys(filters).some(key => !FILTERS.includes(key)))
    throw new Error('UNSUPPORTED_SELL_OUT_DECLARATIVE_FILTER');
  if (!Array.isArray(group_by) || group_by.length > 1 ||
      group_by.some(key => !DIMENSIONS.includes(key)))
    throw new Error('UNSUPPORTED_SELL_OUT_DECLARATIVE_GROUP_BY');
  if (time.period != null && filters.period != null && time.period !== filters.period) throw new Error('SELL_OUT_PERIOD_CONFLICT');
  const period=time.period ?? filters.period;
  if (typeof period !== 'string' || !isoMonth(period)) throw new Error('SELL_OUT_PERIOD_REQUIRED');
  return observeSellout({
    measure:'VIN_SELL_OUT',period,filters,
    ...(group_by.length ? {dimension:group_by[0],evidence_shape:'DIMENSIONAL_QUANTITATIVE_DATASET'} : {}),
  });
}
