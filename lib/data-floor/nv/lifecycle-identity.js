// Pure research resolver: consumes normalized snapshots and recognized SALES facts.
 // Never grants P1 authority. No database, IO, or business metric computation.
const clean = v => String(v ?? '').trim() || null;
const vin = v => clean(v)?.toUpperCase() ?? null;
const day = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,10) === v;
const uniq = a => [...new Set(a.filter(Boolean))].sort();
const state = e => ['FIRST_OBSERVED','STATE_CHANGED','REAPPEARED'].includes(e.event);
function index(rows, key) {
  const out = new Map();
  for (const row of rows) {
    const k = key(row);
    if (!k) continue;
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(row);
  }
  return out;
}
export function resolveLifecycle({events, sales, run_hash, feature_cutoff, outcome_cutoff}) {
  if (!clean(run_hash) || !day(feature_cutoff) || !day(outcome_cutoff) || feature_cutoff > outcome_cutoff)
    throw Error('Invalid run or cutoff');
  if (!Array.isArray(events) || !Array.isArray(sales)) throw Error('Expected arrays');
  if (events.some(e => e.run_hash !== run_hash || !day(e.source_date))) throw Error('Mixed run or invalid source date');
  if (sales.some(s => !day(s.invoice_date) || !clean(s.operation) || !vin(s.vin) || !clean(s.evidence_id)))
    throw Error('Invalid recognized sale input');
  const observed = events.filter(e => e.source_date <= outcome_cutoff && e.event !== 'SOURCE_MANIFEST');
  const byNote = index(observed, e => clean(e.nv));
  const byOp = new Map();
  const facts = sales.filter(s => s.invoice_date <= outcome_cutoff);
  const byVin = index(facts, s => vin(s.vin));
  const bySaleOp = index(facts, s => clean(s.operation));
  const noteOps = new Map();
  for (const [id, history] of byNote) {
    const ops = uniq(history.filter(state).flatMap(e => (e.payload?.rows ?? []).map(r => clean(r.nro_operacion))));
    noteOps.set(id, ops);
    for (const op of ops) {
      if (!byOp.has(op)) byOp.set(op,new Set());
      byOp.get(op).add(id);
    }
  }
  const results = [];
  for (const [id, history] of byNote) {
    history.sort((a,b)=>a.source_date.localeCompare(b.source_date));
    const known = history.filter(e=>e.source_date<=feature_cutoff);
    if (!known.length) continue;
    const first = known.find(state);
    if (!first) continue;
    const last = known.at(-1);
    const snapshot = last.event === 'NOT_OBSERVED' ? null : last.payload;
    const ops = noteOps.get(id);
    const rows = history.filter(state).flatMap(e=>e.payload?.rows ?? []);
    const vins = uniq(rows.map(r=>vin(r.chasis)));
    const conflict = history.some(e=>e.payload?.identity_conflict === true) ||
      ops.length > 1 || ops.some(op=>byOp.get(op).size>1) ||
      new Set(history.map(e=>e.source_date)).size !== history.length;
    const start = first.source_date;
    const op = ops.length === 1 ? ops[0] : null;
    const own = (bySaleOp.get(op) ?? []).filter(s=>s.invoice_date>=start && vins.includes(vin(s.vin)));
    const others = vins.flatMap(v=>byVin.get(v)??[]).filter(s=>s.invoice_date>=start && clean(s.operation)!==op);
    const before = (bySaleOp.get(op)??[]).some(s=>s.invoice_date<start && vins.includes(vin(s.vin)));
    let outcome = 'UNKNOWN';
    if (conflict || before) outcome = 'AMBIGUOUS';
    else if (own.length && !others.length) outcome = 'ORIGINAL_INVOICED';
    else if (own.length && others.length) outcome = 'AMBIGUOUS';
    else if (op && others.length) outcome = 'POSSIBLE_REASSIGNMENT';
    else if (op && !others.length && last.event!=='NOT_OBSERVED') outcome = 'OBSERVED_PENDING';
    results.push({nv:id,first_observed:start,feature_cutoff,outcome_cutoff,
      observed_state_date:last.source_date,abono:snapshot && typeof snapshot.abono==='boolean'?snapshot.abono:null,
      observed_vins:uniq((snapshot?.rows??[]).map(r=>vin(r.chasis))),
      observed_stages:uniq((snapshot?.rows??[]).map(r=>clean(r.etapa))),
      outcome,invoice_date:outcome==='ORIGINAL_INVOICED'?own.map(s=>s.invoice_date).sort()[0]:null,
      sale_evidence_ids:uniq([...own,...others].map(s=>s.evidence_id)),
      identity_conflict:conflict,first_observed_left_censored:first.payload?.first_observed_left_censored??null});
  }
  return {status:'RESEARCH_ONLY',historical_mode:'SOURCE_FILENAME_DATE_NOT_VERIFIED_AVAILABLE_AT',run_hash,results};
}
