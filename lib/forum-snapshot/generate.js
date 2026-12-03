import assert from 'node:assert/strict';
import { observeForumMany } from '../data-floor/forum/observations.js';
import { journalP3Tool } from '../p3/executionJournal.js';
import { FIELDS } from '../data-floor/sales/contract.js';
import { CONTRACT, NETWORKS, monthEnd, projectSales, assertFacts, assertParity, selectionsForEnd, projectDealerUfis, assertDealerUfiParity } from './projection.js';
import { CACHE_VERSION, bundleKey, planBundle, tagBundle } from './incremental.js';
const sortedFacts=rows=>rows.map(r=>Object.fromEntries(FIELDS.map(k=>[k,r[k]]))).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
const forumMeasures=['QUOTATIONS','APPLICATIONS','CURSES','UFIS'];
const forumDimensions=network=>['BRAND',network==='OWN_STORES'?'STORE':'DISTRIBUTOR'];
const forumKey=(period,measure,dimension)=>JSON.stringify([period,measure,dimension]);

// Execute P1 in the loader process and preserve the individual P3 evidence
// references, as in sales_observe_many. No remote MCP deployment is needed.
async function certifiedForumBatch(input,run_id){
  const started=Date.now();
  try{
    const batch=await observeForumMany(input);
    for(const {operation,evidence} of batch.results){
      await journalP3Tool({run_id,floor:'P1',tool_name:'data_observe',
        input:{run_id,source:'FORUM',measure:operation.measure,period_from:operation.period,period_to:operation.period,
          cutoff:evidence.temporal.to,dimension:operation.dimension,evidence_shape:'DIMENSIONAL_QUANTITATIVE_DATASET',filters:input.filters},
        output:evidence,duration_ms:null});
    }
    return batch;
  }catch(error){
    await journalP3Tool({run_id,floor:'P1',tool_name:'forum_observe_many',input:{run_id,source:'FORUM',...input},status:'FAILED',
      error_code:error.code||error.name||'ERROR',output:{error:error.message},duration_ms:Date.now()-started}).catch(()=>{});
    throw error;
  }
}
export async function generateBundles(context,{cache=new Map(),forceFull=false,callCertified,run_id,dealerIdentities,log=console.log,observeForumBatch=certifiedForumBatch}) {
  const {year,cutoffs,maps,customers}=context;
  const before=context.guard,rows=[],validation=[],stats={reused:0,rebuilt:0,forum_batch_calls:0,forum_batch_sql_queries:0,forum_batch_ms:0};
  let dealerWork;
  const getDealerWork=async()=>dealerWork??=await callCertified('data_fetch',{run_id,source:'FORUM',filters:{network:['DEALERS'],stage:['CURSE']},fields:['operation_number','network','distributor','brand_id','brand','curse_date','ufi_curse','has_curse_evidence']});
  for(const network of NETWORKS){
    const history=[];
    const batchEvidence=new Map();
    const dimensionsForNetwork=forumDimensions(network);
    if(observeForumBatch){
      const periods=context.periods.flatMap(period=>{
        const cached=cache.get(bundleKey({network,period}));
        const plan=planBundle(context,network,period,cached,forceFull);
        const cutoff=[monthEnd(period),cutoffs.forum].sort()[0];
        return !plan.reuse&&plan.forum&&cutoff>=period+'-01'?[{period,cutoff}]:[];
      });
      if(periods.length){
        const started=Date.now();
        const batch=await observeForumBatch({periods,measures:forumMeasures,dimensions:dimensionsForNetwork,filters:{network:[network]}},run_id);
        const expected=new Map(periods.flatMap(({period,cutoff})=>forumMeasures.flatMap(measure=>dimensionsForNetwork.map(dimension=>[forumKey(period,measure,dimension),cutoff]))));
        for(const {operation,evidence} of batch.results){
          const {period,measure,dimension}=operation,key=forumKey(period,measure,dimension);
          if(!expected.has(key)||batchEvidence.has(key)||evidence?.authority!=='P1_CERTIFIED'||!evidence.coverage?.complete||
            evidence.source!=='FORUM'||evidence.measure?.id!==measure||evidence.dimensions?.group_by!==dimension||
            evidence.temporal?.period_from!==period||evidence.temporal?.period_to!==period||evidence.temporal?.to!==expected.get(key)||
            JSON.stringify(evidence.universe?.network)!==JSON.stringify([network]))throw new Error('FORUM_BATCH_INVALID_EVIDENCE');
          batchEvidence.set(key,evidence);
        }
        if(batchEvidence.size!==expected.size)throw new Error('FORUM_BATCH_INCOMPLETE');
        stats.forum_batch_calls++;
        stats.forum_batch_sql_queries+=batch.execution.query_count;
        stats.forum_batch_ms+=Date.now()-started;
        log(JSON.stringify({event:'FORUM_BATCH_RECONCILED',network,periods:periods.length,observations:batchEvidence.size,...batch.execution}));
      }
    }
    for(const period of context.periods){
      const month=Number(period.slice(5,7));
      const cached=cache.get(bundleKey({network,period}));
      const plan=planBundle(context,network,period,cached,forceFull);
      if(plan.reuse){
        const reused=structuredClone(cached);
        // Upgrade audited legacy cache metadata on successful publication.
        // Commercial payload and certified evidence remain unchanged.
        if(reused.payload.refresh.version!==CACHE_VERSION)
          tagBundle(reused,plan.signatures,context.engine);
        rows.push(reused);
        history.push(structuredClone(cached.payload.history.find(h=>h.period===period)));
        validation.push(structuredClone(cached.payload.refresh.validation));
        stats.reused++;
        continue;
      }
      stats.rebuilt++;
      const salesCutoff=[monthEnd(period),cutoffs.sales].sort()[0];
      const forumCutoff=[monthEnd(period),cutoffs.forum].sort()[0];
      if(salesCutoff<period+'-01')throw new Error('SALES_SOURCE_PERIOD_UNAVAILABLE: '+period);
      const forumAvailable=forumCutoff>=period+'-01';
      const sales=plan.sales?await callCertified('data_fetch',{run_id,source:'SALES',filters:{commercial_universe:network,date_from:year+'-01-01',date_to:salesCutoff}}):{source:'SALES',dataset:'SALES_WORK',grain:'SIGNED_SALE_MOVEMENT',rows:cached.payload.facts.map(f=>Object.fromEntries(FIELDS.map(k=>[k,f[k]]))),size:{filtered_n:cached.payload.facts.length}};
      assertFacts(sales);
      // Local preparation covers SALES only. Imported Finanzas periods replace
      // SALES in certified P1; compare net P1 observations instead of legacy rows.
      if(!context.financePeriods?.some(p=>p<=period))assert.deepEqual(
        sortedFacts(sales.rows),sortedFacts(context.sales_facts[bundleKey({network,period})]),'LOCAL_REMOTE_SALES_FACTS_DIFFER');
      const observed=plan.sales?await callCertified('sales_observe_many',{run_id,commercial_universe:network,period,cutoff:salesCutoff,operations:[{kind:'TOTAL'},{kind:'BRAND_NETWORK'},{kind:'STORE_FINANCIAL_ENTITY'}]}):cached.payload.sales_p1;
      const monthFacts=sales.rows.filter(r=>r.sale_date?.startsWith(period));
      assertParity(monthFacts,observed.results.find(x=>x.operation.kind==='TOTAL').evidence);
      const forum=forumAvailable?(plan.forum?{}:structuredClone(cached.payload.forum_p1)):{};
      if(plan.forum&&forumAvailable)for(const measure of forumMeasures){
        const dimensions={};
        for(const dimension of dimensionsForNetwork){
          const e=observeForumBatch?batchEvidence.get(forumKey(period,measure,dimension)):await callCertified('data_observe',{run_id,source:'FORUM',measure,period_from:period,period_to:period,cutoff:forumCutoff,evidence_shape:'DIMENSIONAL_QUANTITATIVE_DATASET',dimension,filters:{network:[network]}});
          if(e.authority!=='P1_CERTIFIED'||!e.coverage.complete)throw new Error('FORUM_NOT_CERTIFIED');
          dimensions[dimension]=e;
        }
        const values=Object.values(dimensions).map(e=>e.payload.members.reduce((s,m)=>s+m.value,0));
        if(values[0]!==values[1])throw new Error('FORUM_DIMENSION_PARITY_FAILED');
        forum[measure]={value:values[0],dimensions};
      }
      const brandEvidence=observed.results.find(x=>x.operation.kind==='BRAND_NETWORK').evidence;
      const groupedBrands=new Map();
      for(const member of brandEvidence.payload.members){
        const id=member.members.find(m=>m.dimension==='BRAND').member_id;
        groupedBrands.set(id,(groupedBrands.get(id)||0)+member.value);
      }
      const fetchedBrands=new Map();
      for(const f of monthFacts)fetchedBrands.set(String(f.brand_id??'UNRESOLVED'),(fetchedBrands.get(String(f.brand_id??'UNRESOLVED'))||0)+(f.quantity??1));
      if(JSON.stringify([...groupedBrands].sort())!==JSON.stringify([...fetchedBrands].sort()))throw new Error('P1_BRAND_PARITY_FAILED');
      const projected=projectSales(monthFacts,network,maps);
      const dealer_ufis=network==='DEALERS'&&forumAvailable
        ?(plan.forum?projectDealerUfis(await getDealerWork(),period,forumCutoff,dealerIdentities):structuredClone(cached.payload.history.find(h=>h.period===period).dealer_ufis))
        :null;
      if(dealer_ufis)assertDealerUfiParity(dealer_ufis,forum.UFIS);
      history.push({period,total:projected.totals.total,total_ufis:projected.totals.total_ufis,penetration:null,sales_cutoff:salesCutoff,forum_cutoff:forumCutoff,forum_status:forumAvailable?'READY':'UNAVAILABLE_PERIOD',forum,...(dealer_ufis?{dealer_ufis}:{})});
      const reports={};
      for(const months of selectionsForEnd(year,month)){
        const facts=sales.rows.filter(r=>months.includes(r.sale_date?.slice(0,7)));
        const p=projectSales(facts,network,maps);
        // Selection and pivot of certified FETCH facts, never re-recognition.
        reports[months.join(',')]={...p,network,entity_label:network==='OWN_STORES'?'Sucursal':'Dealer',selected_months:months,date_from:months[0]+'-01',date_to:salesCutoff,authority:'SALES P1 FETCH / FORUM P1 OBSERVE',mode:'CERTIFIED_SNAPSHOT',sales_cutoff:salesCutoff,forum_cutoff:forumCutoff,
          derived_status:'UNAVAILABLE_NO_CERTIFIED_COMBINATION'};
      }
      const facts=sales.rows.map(f=>({...f,brand:maps.brands[String(f.brand_id)]||'SIN MARCA RESUELTA',model:maps.models[String(f.model_id)]||'SIN MODELO RESUELTO',entity_label:network==='OWN_STORES'?f.store_label:maps.groups[String(f.dealer_group_id)]||'SIN RESOLVER',seller:maps.sellers[String(f.seller_id)]||'SIN VENDEDOR RESUELTO',rut:customers.get(f.vin)||''}));
      rows.push({period,network,dimension:'BUNDLE',payload:{contract:CONTRACT,reports,facts,history:structuredClone(history),sales_p1:observed,forum_p1:forum,source_signature:before,run_id},sales_cutoff:salesCutoff,forum_cutoff:forumCutoff});
      validation.push({network,period,sales:projected.totals.total,unresolved:projected.unresolved_vins.length,brands:projected.totals,forum:Object.fromEntries(Object.entries(forum).map(([k,v])=>[k,v.value]))});
      tagBundle(rows.at(-1),{...plan.signatures,validation:validation.at(-1)},context.engine);
      log(JSON.stringify({event:'P1_RECONCILED',...validation.at(-1)}));
    }
  }
  return {rows,validation,stats};
}
