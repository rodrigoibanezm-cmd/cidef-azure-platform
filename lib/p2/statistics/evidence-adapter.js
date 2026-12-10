import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertP1, invalid } from '../validation.js';

// Research-only adapter. Do not register as ACTIVE before runtime and history validation.
export function prepareDailyEvidence(evidence) {
  const rows = new Map();
  const refs = [];
  const variables = new Set();
  for (const [slot, e] of Object.entries(evidence ?? {})) {
    assertP1(e, slot);
    const source = e.source;
    const measure = e.measure?.id;
    const sales = source === 'SALES' && measure === 'VIN_SALES';
    const forum = source === 'FORUM' && ['QUOTATIONS', 'CURSES', 'UFIS'].includes(measure);
    const fail = (message) => { throw invalid('INVALID_EVIDENCE', slot + ': ' + message); };
    if (!sales && !forum) fail('unsupported dated event measure');
    if (sales ? e.status !== 'CERTIFIED' || e.evidence_contract !== 'p1.quantitative_observation' : e.status !== 'COMPLETE' || e.evidence_contract !== 'P1_FACTUAL_OBSERVATION' || e.coverage?.complete !== true) fail('incomplete observation');
    const expected = sales ? 'commercial_universe' : 'network';
    if (e.universe?.[expected] !== 'OWN_STORES' || Object.keys(e.universe).length !== 1 || Object.keys(e.dimensions ?? {}).length !== 0) fail('expected own stores total without dimensional filters');
    if (sales && e.lineage?.source_filters && Object.keys(e.lineage.source_filters).some(k => !['commercial_universe','date_from','date_to'].includes(k))) fail('unexpected sales filter');
    const day = sales ? e.temporal?.date_from : e.temporal?.from;
    const end = sales ? e.temporal?.date_to : e.temporal?.to;
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day !== end || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0,10) !== day) fail('expected exact calendar day');
    const value = e.payload?.value;
    if (!Number.isSafeInteger(value) || value < 0) fail('expected nonnegative integer count');
    const variable = source + '_' + measure;
    const row = rows.get(day) ?? { date: day };
    if (Object.hasOwn(row, variable)) fail('duplicate measure/date');
    row[variable] = value;
    rows.set(day, row);
    variables.add(variable);
    refs.push({slot, evidence_id:e.evidence_id, evidence_contract:e.evidence_contract, evidence_version:e.evidence_version, date:day, variable});
  }
  if (variables.size < 2) throw invalid('INVALID_EVIDENCE','At least two measures required');
  return {rows:[...rows.values()].sort((a,b)=>a.date.localeCompare(b.date)), variables:[...variables].sort(), evidence_refs:refs};
}

export function executeDependencyResearch({evidence, parameters = {}}) {
  const {rows,variables,evidence_refs} = prepareDailyEvidence(evidence);
  const lags = parameters.lags ?? [0,1,3,7,14,21];
  const min_pairs = parameters.min_pairs ?? 20;
  if (!Array.isArray(lags) || !lags.length || lags.some(n=>!Number.isInteger(n)||n<0||n>90) || !Number.isInteger(min_pairs) || min_pairs<3) throw invalid('INVALID_PARAMETERS','Invalid lags or min_pairs');
  const result = spawnSync('python3', [fileURLToPath(new URL('./dependencies.py', import.meta.url))], {
    input: JSON.stringify({rows,variables,lags,min_pairs}), encoding:'utf8', timeout:30000, maxBuffer:8*1024*1024
  });
  if (result.error || result.status !== 0) throw invalid('EXECUTION_ERROR','Python dependency research failed', {reason:result.error?.message ?? String(result.stderr).slice(0,500)});
  return {status:'RESEARCH_ONLY', scope:'OWN_STORES', historical_mode:'RECONSTRUCTED_DATED_EVENTS_NOT_AS_OF', evidence_refs, ...JSON.parse(result.stdout)};
}


/** Data-ready research records, not a certified commercial conversion rate.
 * Identifiers remain within the P1 bridge; analysis receives pseudonymous rows.
 */
export function prepareNvLifecycleForData(evidence) {
  if(evidence?.evidence_contract!=='p1.nv.lifecycle.research.v1'||
    evidence.status!=='RESEARCH_ONLY'||!evidence.evidence_id||
    !Array.isArray(evidence.results)||!evidence.lineage?.source_manifest_hash||
    !evidence.lineage?.sales_fingerprint)
    throw invalid('INVALID_EVIDENCE','NV manifest and SALES P1 lineage required');
  const rows=evidence.results.map((r,i)=>{
    if(!['ORIGINAL_INVOICED','POSSIBLE_REASSIGNMENT','OBSERVED_PENDING','UNKNOWN','AMBIGUOUS'].includes(r.outcome)||
      !/^\\d{4}-\\d{2}-\\d{2}$/.test(r.first_observed)||
      !['boolean','object'].includes(typeof r.abono)||
      (r.outcome==='ORIGINAL_INVOICED'&&!r.invoice_date))
      throw invalid('INVALID_EVIDENCE','Invalid NV lifecycle outcome');
    // Index is stable only for a given source output ordering, not a cross-run identity.
    return {observation:i+1,first_observed:r.first_observed,feature_cutoff:r.feature_cutoff,
      outcome_cutoff:r.outcome_cutoff,abono:r.abono,outcome:r.outcome,
      invoice_date:r.invoice_date,first_observed_left_censored:r.first_observed_left_censored,
      coverage_at_cutoffs:r.coverage_at_cutoffs};
  });
  return {status:'RESEARCH_ONLY',historical_mode:'SOURCE_FILENAME_DATE_NOT_VERIFIED_AVAILABLE_AT',
    evidence_refs:[{evidence_id:evidence.evidence_id,evidence_contract:evidence.evidence_contract,
      run_id:evidence.run_id,source_manifest_hash:evidence.lineage.source_manifest_hash,
      sales_fingerprint:evidence.lineage.sales_fingerprint}],
    method:'NV_OPERATION_VIN_CORROBORATED_COARSE_COHORTS',rows};
}

/** P2 same-run audit; Data consumes rows but journal stores metadata only. */
export async function executeNvDataPreparation(request,options={}) {
  const {buildNvLifecycleEvidence}=await import('../../data-floor/nv/lifecycle-evidence.js');
  const evidence=await buildNvLifecycleEvidence(request,options);
  const journalP3Tool=options.journal??(await import('../../p3/executionJournal.js')).journalP3Tool;
  const prepared=prepareNvLifecycleForData(evidence);
  await (options.journal??journalP3Tool)({run_id:request.run_id,floor:'P2',
    tool_name:'nv_data_research_preparation',
    input:{evidence_id:evidence.evidence_id,method:prepared.method},
    output:{status:prepared.status,method:prepared.method,evidence_refs:prepared.evidence_refs,
      row_count:prepared.rows.length},status:'SUCCESS'});
  return prepared;
}
