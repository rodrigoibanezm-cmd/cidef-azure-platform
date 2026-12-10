// Pure RESEARCH_ONLY resolver. Callers supply one manifest and P1-recognized SALES facts.
const clean = v => String(v ?? '').trim() || null;
const vin = v => clean(v)?.toUpperCase() ?? null;
const day = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,10) === v;
const uniq = a => [...new Set(a.filter(Boolean))].sort();
const isState = e => ['FIRST_OBSERVED','STATE_CHANGED','REAPPEARED'].includes(e.event);
const pairs = e => (e.payload?.rows ?? []).map(r => ({
  operation:clean(r.nro_operacion),vin:vin(r.chasis),
})).filter(r=>r.operation && r.vin);
function group(rows,key) {
  const out=new Map();
  for(const row of rows){const k=key(row);if(!k)continue;
    if(!out.has(k))out.set(k,[]);out.get(k).push(row);}
  return out;
}
export function resolveLifecycle({events,sales,run_hash,feature_cutoff,outcome_cutoff,
  source_days=null,source_from=null,source_to=null}) {
  if(!clean(run_hash)||!day(feature_cutoff)||!day(outcome_cutoff)||feature_cutoff>outcome_cutoff)
    throw Error('Invalid run or cutoff');
  if(!Array.isArray(events)||!Array.isArray(sales))throw Error('Expected arrays');
  if(events.some(e=>e.run_hash!==run_hash||!day(e.source_date)||
    !['FIRST_OBSERVED','STATE_CHANGED','REAPPEARED','NOT_OBSERVED'].includes(e.event)||
    !clean(e.nv)||(isState(e)&&(!Array.isArray(e.payload?.rows)||!e.payload.rows.length))))
    throw Error('Mixed run or invalid event');
  if(sales.some(s=>!day(s.invoice_date)||!clean(s.operation)||!vin(s.vin)||!clean(s.evidence_id)))
    throw Error('Invalid recognized sale input');
  if(source_from!==null&&(!day(source_from)||!day(source_to)||source_from>feature_cutoff||
      source_to<outcome_cutoff))throw Error('Insufficient manifest coverage');
  if(source_days!==null&&(!Array.isArray(source_days)||source_days.some(d=>!day(d))||
      new Set(source_days).size!==source_days.length))throw Error('Invalid manifest days');
  const byNote=group(events.filter(e=>e.source_date<=outcome_cutoff),e=>clean(e.nv));
  const invoices=sales.filter(s=>s.invoice_date<=outcome_cutoff);
  const byVin=group(invoices,s=>vin(s.vin));
  const operationOwners=new Map();
  for(const [nv,h] of byNote) for(const op of uniq(h.filter(isState).flatMap(e=>(e.payload.rows??[]).map(r=>clean(r.nro_operacion))))) {
    if(!operationOwners.has(op))operationOwners.set(op,new Set());
    operationOwners.get(op).add(nv);
  }
  const results=[];
  for(const [nv,history] of byNote) {
    history.sort((a,b)=>a.source_date.localeCompare(b.source_date));
    const featureHistory=history.filter(e=>e.source_date<=feature_cutoff);
    const first=featureHistory.find(isState);
    if(!first)continue;
    const last=featureHistory.at(-1);
    const feature=last.event==='NOT_OBSERVED'?null:last.payload;
    const seenStates=history.filter(isState);
    const linkedPairs=seenStates.flatMap(pairs);
    const ops=uniq(seenStates.flatMap(e=>(e.payload.rows??[]).map(r=>clean(r.nro_operacion))));
    const vins=uniq(seenStates.flatMap(e=>(e.payload.rows??[]).map(r=>vin(r.chasis))));
    const paired=(s)=>linkedPairs.some(p=>p.operation===clean(s.operation)&&p.vin===vin(s.vin));
    const original=invoices.filter(s=>s.invoice_date>=first.source_date&&paired(s));
    const competing=invoices.filter(s=>s.invoice_date>=first.source_date&&vins.includes(vin(s.vin))&&!paired(s));
    const preexisting=invoices.some(s=>s.invoice_date<first.source_date&&paired(s));
    const conflict=seenStates.some(e=>e.payload.identity_conflict===true)||
      ops.length>1||ops.some(op=>operationOwners.get(op)?.size>1)||
      new Set(history.map(e=>e.source_date)).size!==history.length||
      (new Set(linkedPairs.map(p=>p.vin+'|'+p.operation)).size>1 &&
       linkedPairs.some(p=>linkedPairs.some(q=>p.vin===q.vin&&p.operation!==q.operation)));
    const sufficient=source_days===null?null:
      source_days.includes(feature_cutoff)&&source_days.includes(outcome_cutoff);
    let outcome='UNKNOWN';
    if(conflict||preexisting||original.length&&competing.length)outcome='AMBIGUOUS';
    else if(original.length)outcome='ORIGINAL_INVOICED';
    else if(competing.length&&ops.length===1)outcome='POSSIBLE_REASSIGNMENT';
    else if(ops.length===1&&last.event!=='NOT_OBSERVED')outcome='OBSERVED_PENDING';
    results.push({nv,first_observed:first.source_date,feature_cutoff,outcome_cutoff,
      observed_state_date:last.source_date,abono:typeof feature?.abono==='boolean'?feature.abono:null,
      observed_vins:uniq((feature?.rows??[]).map(r=>vin(r.chasis))),
      observed_stages:uniq((feature?.rows??[]).map(r=>clean(r.etapa))),
      outcome,invoice_date:outcome==='ORIGINAL_INVOICED'?original.map(s=>s.invoice_date).sort()[0]:null,
      recognized_vins:outcome==='ORIGINAL_INVOICED'?uniq(original.map(s=>vin(s.vin))):[],
      sale_evidence_ids:uniq([...original,...competing].map(s=>s.evidence_id)),
      identity_conflict:conflict,coverage_at_cutoffs:sufficient,
      first_observed_left_censored:first.payload?.first_observed_left_censored??null,
      first_abono_observed:first.payload?.first_abono_observed??null,
      abono_left_censored:first.payload?.abono_left_censored??null});
  }
  return {status:'RESEARCH_ONLY',historical_mode:'SOURCE_FILENAME_DATE_NOT_VERIFIED_AVAILABLE_AT',
    run_hash,feature_cutoff,outcome_cutoff,results};
}
