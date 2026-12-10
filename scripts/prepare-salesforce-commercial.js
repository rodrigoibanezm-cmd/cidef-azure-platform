// Project already-published P1 commercial bundles into small Salesforce company aggregates.
// No VIN/customer data, no recognition rules, no direct reads from Salesforce.
import {createHash} from 'node:crypto';
import {observeForumEvidence} from '../lib/data-floor/forum/observations.js';
import {observeRvmEvidence} from '../lib/data-floor/rvmCertifier.js';

const NETWORKS=['OWN_STORES','DEALERS'];
const MEASURES=['QUOTATIONS','APPLICATIONS','CURSES','UFIS'];
const MONTH=/^\d{4}-(0[1-9]|1[0-2])$/;
const fail=code=>Object.assign(new Error(code),{code});
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function atMonth(period){const d=new Date(period+'-01T00:00:00Z');return d;}
function priorMonths(period,count){const d=atMonth(period);return Array.from({length:count},(_,i)=>new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()-i,1)).toISOString().slice(0,7));}
function monthEnd(period){const d=atMonth(period);return new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).toISOString().slice(0,10);}
function monday(date){const d=new Date(date+'T00:00:00Z');d.setUTCDate(d.getUTCDate()-(d.getUTCDay()+6)%7);return d.toISOString().slice(0,10);}
function sum(rows){return rows.reduce((n,r)=>n+r.units,0);}
function cellsFor(bundle){
  const month=bundle.period;
  const result=new Map();
  const observed=bundle.payload?.sales_p1?.results?.find(x=>x.operation?.kind==='TOTAL')?.evidence;
  if(observed?.authority!=='P1_CERTIFIED'||observed?.measure?.id!=='VIN_SALES'||
     observed?.coverage?.quality?.validation?.valid!==true||
     !Number.isSafeInteger(observed?.payload?.value))throw fail('GLOBAL_SALES_P1_INVALID');
  for(const fact of bundle.payload.facts||[]){
    if(!String(fact.sale_date||'').startsWith(month+'-'))continue;
    if(![1,-1].includes(fact.quantity))throw fail('GLOBAL_SALES_QUANTITY_INVALID');
    const cell={network:bundle.network,store:String(fact.store_id??''),dealer:String(fact.dealer_group_id??''),
      seller:String(fact.seller_id??''),brand:String(fact.brand_id??''),model:String(fact.model_id??''),
      brand_label:String(fact.brand??''),model_label:String(fact.model??''),
      entity_label:String(fact.entity_label??''),units:0};
    const key=JSON.stringify(Object.values(cell).slice(0,-1));
    if(!result.has(key))result.set(key,cell);
    result.get(key).units+=fact.quantity;
  }
  const cells=[...result.values()].filter(c=>c.units!==0);
  if(sum(cells)!==observed.payload.value)throw fail('GLOBAL_SALES_TOTAL_MISMATCH');
  return {cells,total:observed.payload.value,evidence:observed.evidence_id};
}
function forumFor(bundle){
  const data=bundle.payload?.forum_p1;
  if(!data || MEASURES.some(k=>!data[k]))return {status:'UNAVAILABLE'};
  const measures={};
  for(const id of MEASURES){
    const m=data[id],brand=m.dimensions?.BRAND;
    const entity=m.dimensions?.[bundle.network==='OWN_STORES'?'STORE':'DISTRIBUTOR'];
    if(!Number.isSafeInteger(m.value)||m.value<0||
      !brand?.coverage?.complete||!entity?.coverage?.complete||
      brand.authority!=='P1_CERTIFIED'||entity.authority!=='P1_CERTIFIED'||
      brand.measure?.id!==id||entity.measure?.id!==id)throw fail('GLOBAL_FORUM_P1_INVALID');
    const project=e=>e.payload.members.map(x=>({id:String(x.member_id),label:String(x.member_label),value:Number(x.value)}));
    const byBrand=project(brand),byEntity=project(entity);
    if(byBrand.reduce((n,x)=>n+x.value,0)!==m.value||
       byEntity.reduce((n,x)=>n+x.value,0)!==m.value)throw fail('GLOBAL_FORUM_PARITY');
    measures[id]={total:m.value,by_brand:byBrand,by_entity:byEntity,
      evidence:brand.evidence_id,cutoff:brand.temporal?.to};
  }
  return {status:'CERTIFIED',measures};
}
async function rvmWeek(period,cutoff){
  let end=[monthEnd(period),cutoff].sort()[0],start=monday(end);
  let evidence=await observeRvmEvidence({measure:'RVM_UNITS',evidence_shape:'DIMENSIONAL_QUANTITATIVE_DATASET',
    dimension:'BRAND',filters:{date_from:start,date_to:end}});
  // Preliminary RVM often lags SALES. Report the latest actually covered
  // observed week, rather than inventing zero registrations for future dates.
  const snapshot=evidence.universe?.snapshot_date;
  if(evidence.universe?.data_status==='PRELIMINARY'&&snapshot&&
     snapshot<end&&snapshot>=period+'-01'){
    end=snapshot;start=monday(end);
    evidence=await observeRvmEvidence({measure:'RVM_UNITS',
      evidence_shape:'DIMENSIONAL_QUANTITATIVE_DATASET',dimension:'BRAND',
      filters:{date_from:start,date_to:end,data_status:'PRELIMINARY',snapshot_date:snapshot}});
  }
  if(evidence.authority!=='P1_CERTIFIED'||evidence.status!=='CERTIFIED'||
     evidence.measure?.id!=='RVM_UNITS')throw fail('GLOBAL_RVM_P1_INVALID');
  const members=evidence.payload?.members||[];
  if(members.reduce((n,x)=>n+Number(x.value),0)!==evidence.payload?.total)
    throw fail('GLOBAL_RVM_PARITY');
  // A missing preliminary snapshot or no observed registrations cannot be shown as zero.
  const covered=members.length>0&&
    (evidence.universe?.data_status!=='PRELIMINARY'||evidence.universe.snapshot_date>=end);
  return {status:covered?'CERTIFIED':'UNAVAILABLE',from:start,to:end,
    source_status:evidence.universe?.data_status,snapshot_date:evidence.universe?.snapshot_date,
    evidence:evidence.evidence_id,total:covered?evidence.payload.total:null,
    by_brand:covered?members.map(m=>({id:m.member_id,label:m.member_label,value:m.value})):[]};
}
async function precurseLatest(){
  const data={};
  for(const network of NETWORKS){
    const evidence=await observeForumEvidence({measure:'PRECURSE',evidence_shape:'QUANTITATIVE_OBSERVATION',
      filters:{network:[network]}});
    if(evidence.authority!=='P1_CERTIFIED'||evidence.coverage?.complete!==true||
       !Number.isSafeInteger(evidence.payload?.value))throw fail('GLOBAL_PRECURSE_P1_INVALID');
    data[network]={total:evidence.payload.value,snapshot_date:evidence.temporal?.snapshot_date};
  }
  return data;
}
export async function prepareCommercialSnapshots(client,period,{rvm=rvmWeek,precurse=precurseLatest}={}){
  if(!MONTH.test(period))throw fail('GLOBAL_INVALID_PERIOD');
  const periods=priorMonths(period,7);
  const {rows}=await client.query(`SELECT period,network,generation_id,
    sales_cutoff::text,forum_cutoff::text,payload
    FROM public.forum_ventas_snapshot_v01
    WHERE period=ANY($1::text[]) AND network=ANY($2::text[]) AND dimension='BUNDLE'
    ORDER BY period DESC,network`,[periods,NETWORKS]);
  const byPeriod=new Map();
  for(const row of rows){
    if(!byPeriod.has(row.period))byPeriod.set(row.period,new Map());
    byPeriod.get(row.period).set(row.network,row);
  }
  if(!byPeriod.has(period))throw fail('GLOBAL_CURRENT_BUNDLE_MISSING');
  const output=[];
  const stock=await precurse();
  for(const month of periods){
    const indexed=byPeriod.get(month);
    if(!indexed||NETWORKS.some(n=>!indexed.has(n)))continue;
    const bundles=NETWORKS.map(n=>indexed.get(n));
    const sales=bundles.map(b=>({...cellsFor(b),network:b.network}));
    const modelIds=[...new Set(sales.flatMap(x=>x.cells.map(c=>c.model)).filter(Boolean))];
    const familyRows=modelIds.length?(await client.query(
      'SELECT modelo_id::text AS model_id,familia FROM public.modelos_master_v01 WHERE modelo_id::text=ANY($1::text[])',
      [modelIds])).rows:[];
    const families=new Map(familyRows.map(x=>[x.model_id,x.familia]));
    for(const cell of sales.flatMap(x=>x.cells))cell.family=families.get(cell.model)||'SIN FAMILIA RESUELTA';
    const forum=bundles.map(b=>({network:b.network,...forumFor(b)}));
    const cutoff=bundles.map(b=>b.sales_cutoff).sort()[0];
    const rvmEvidence=await rvm(month,cutoff);
    const aggregate={
      contract:'cidef.salesforce.commercial.v1',period:month,
      sales:{status:'CERTIFIED',universe:'COMPANY_OWN_STORES_AND_DEALERS',
        total:sales.reduce((n,s)=>n+s.total,0),
        networks:sales.map(s=>({network:s.network,total:s.total,evidence:s.evidence})),
        cells:sales.flatMap(s=>s.cells)},
      forum:{status:forum.every(f=>f.status==='CERTIFIED')?'CERTIFIED':'PARTIAL',
        networks:forum,
        precurse:month===period?{semantics:'LATEST_SNAPSHOT_STOCK',networks:stock}:null},
      rvm:rvmEvidence,
      cutoffs:{sales:cutoff,forum:bundles.map(b=>b.forum_cutoff).sort()[0]},
      generations:Object.fromEntries(bundles.map(b=>[b.network,b.generation_id]))
    };
    const payload=JSON.stringify(aggregate);
    if(payload.length>131072)throw fail('GLOBAL_SNAPSHOT_PAYLOAD_LIMIT');
    output.push({attributes:{type:'CidefCommercialAggregate__c'},Period__c:month,
      Cutoff__c:cutoff,Generation__c:digest(aggregate),Payload__c:payload});
  }
  if(!output.some(x=>x.Period__c===period))throw fail('GLOBAL_CURRENT_SNAPSHOT_MISSING');
  return {records:output,signature:digest(output)};
}
