// In-process P1 adapter for the snapshot publisher. No remote MCP dependency.
import { describeDataSource, fetchDataSource, resolveDataObservation } from '../data-floor/registry.js';
import { fetchSales } from '../data-floor/salesCertifier.js';
import { prepareSalesInput } from '../data-floor/sales/preparation.js';
import { createSalesFactSet } from '../data-floor/sales/factSet.js';
import { observeSalesMany } from '../data-floor/sales/multiObserve.js';
import { commercialDateForDay } from '../ventas/commercialMonth.js';
import { withP1SqlLimit } from '../azure-postgres.js';
import { journalP3Tool } from '../p3/executionJournal.js';

// One full SALES capture per publisher run; only the current cutoff's
// recognition is retained. Historical LAST semantics require separate cutoffs.
let activeSales;
async function salesPreparation(runId){
  if(activeSales?.runId!==runId){
    const entry={runId,promise:prepareSalesInput()};
    activeSales=entry;
    try{await entry.promise;}catch(error){if(activeSales===entry)activeSales=null;throw error;}
  }
  const entry=activeSales;
  const prepared=await entry.promise;
  if(!entry.adapter){
    let key,recognized;
    function recognize(options){
      const scope=JSON.stringify([options.commercial_universe,options.cutoff_date,options.sales_source??'AUTO']);
      if(key!==scope){
        recognized=prepared.recognize(options);
        key=scope;
      }
      return recognized;
    }
    entry.adapter={
      recognize,
      buildFactSet(options){return createSalesFactSet(recognize(options),prepared.identity);}
    };
    console.log(JSON.stringify({event:'SALES_CAPTURE_READY',run_id:runId,preparations:1}));
  }
  return entry.adapter;
}

export async function callCertified(name,args,{onAttempt=()=>{}}={}){
  const {run_id,source}=args;
  if(!run_id)throw new Error('RUN_ID_REQUIRED');
  onAttempt();
  const started=Date.now();
  const timing={sql_wait_ms:0};
  let input={...args,research:{...args.research,p1_performance:timing}};
  const measure=async operation=>{
    const begin=Date.now();
    try{return await withP1SqlLimit(operation,timing);}
    finally{timing.execution_ms=Date.now()-begin;}
  };
  const journal=(tool_name,output,fields={})=>journalP3Tool({run_id,floor:'P1',tool_name,input,output,duration_ms:Date.now()-started,...fields});
  try{
    let out;
    if(name==='data_describe'){
      out=describeDataSource(source);
    }else if(name==='data_fetch'){
      out=await measure(async()=>source==='SALES'
        ?fetchSales({filters:args.filters??{},fields:args.fields},await salesPreparation(run_id))
        :fetchDataSource(source,{filters:args.filters??{},fields:args.fields}));
    }else if(name==='sales_observe_many'){
      out=await measure(async()=>observeSalesMany(args,await salesPreparation(run_id)));
      if(out.execution.preparations===0)timing.reuse=out.execution.fact_sets===0?'fact_set':'preparation';
      await journal(name,{execution:out.execution,results:out.results.map(item=>({operation:item.operation,evidence_id:item.evidence.evidence_id}))});
      for(const {operation:op,evidence} of out.results){
        const group_by=op.group_by??(op.kind==='STORE'?['STORE']:op.kind==='STORE_FINANCIAL_ENTITY'?['STORE','FINANCIAL_ENTITY']:op.kind==='BRAND_NETWORK'?['BRAND','NETWORK']:op.kind==='MODEL_NETWORK_BY_BRAND'?['MODEL','NETWORK']:[]);
        const operationFilters=op.filters??(op.kind==='MODEL_NETWORK_BY_BRAND'?{brand_id:op.brand_id}:{});
        const filters={commercial_universe:out.commercial_universe,date_from:commercialDateForDay(args.period,1),date_to:out.cutoff,...operationFilters};
        await journalP3Tool({run_id,floor:'P1',tool_name:'data_observe',input:{run_id,source:'SALES',measure:'VIN_SALES',period:args.period,cutoff:args.cutoff,group_by,filters,research:args.research},output:evidence,duration_ms:null});
      }
      return out;
    }else if(name==='data_observe'){
      const {measure:metric,period,period_from,period_to,cutoff,dimension,filters}=args;
      const time=period_from&&period_to?(period_from===period_to?{period:period_from}:{from_period:period_from,to_period:period_to}):{period};
      if(cutoff)time.cutoff=cutoff;
      const request={measure:metric,time,filters:filters??{},group_by:dimension?[dimension]:[]};
      input={run_id,source,request,research:{p1_performance:timing}};
      out=await resolveDataObservation(run_id,source,{request},{measureExecution:measure,onReuse(reuse,sequenceNo){timing.reuse=reuse;if(sequenceNo!==undefined)input.reused_from_sequence_no=sequenceNo;}});
    }else throw new Error('UNSUPPORTED_CERTIFIED_CALL: '+name);
    await journal(name,out);
    return out;
  }catch(error){
    await journal(name,{error:{code:error.code||error.name||'ERROR',message:error.message}},{status:'FAILED',error_code:error.code||error.name||'ERROR'}).catch(()=>{});
    throw error;
  }
}
