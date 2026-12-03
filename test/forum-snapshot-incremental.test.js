import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { generateBundles } from '../lib/forum-snapshot/generate.js';
import { assertSnapshotParity, bundleKey, digest, indexCache, inspectPlan, planBundle, engineSignature } from '../lib/forum-snapshot/incremental.js';
import { FIELDS } from '../lib/data-floor/sales/contract.js';

function fixture(){
  const periods=['2026-01','2026-02','2026-03'];
  const maps={brands:{89:'FOTON'},groups:{5:'DEALER'},models:{1:'MODEL'},sellers:{1:'SELLER'}};
  const facts=Object.fromEntries(['OWN_STORES','DEALERS'].map(network=>[network,periods.map((p,i)=>Object.fromEntries(FIELDS.map(k=>[k,({vin:network+i,sale_date:p+'-10',invoice:String(i),operation:String(i),brand_id:'89',model_id:'1',version_id:null,store_id:network==='OWN_STORES'?'1':null,store_label:network==='OWN_STORES'?'STORE':null,dealer_id:network==='DEALERS'?'5':null,dealer_group_id:network==='DEALERS'?'5':null,seller_id:'1',color:'WHITE',financial_entity:'FORUM'})[k]])))]));
  const context={engine:'engine1',year:'2026',periods,cutoffs:{sales:'2026-03-31',forum:'2026-03-31'},maps,customers:new Map(),guard:'guard',sales_signatures:{},forum_signatures:{},sales_facts:{}};
  const refresh=()=>{for(const n of Object.keys(facts))for(const p of periods){const rows=facts[n].filter(r=>r.sale_date.slice(0,7)<=p);context.sales_facts[n+':'+p]=rows;context.sales_signatures[n+':'+p]=digest(rows);}for(const p of periods)context.forum_signatures[p]='forum:'+p+':'+(quotations[p]||0);};
  const quotations={};refresh();
  const calls=[];
  const envelope=rows=>({source:'SALES',dataset:'SALES_WORK',grain:'RECOGNIZED_SALE',size:{filtered_n:rows.length},rows});
  const callCertified=async(name,a)=>{
    calls.push({name,args:a});
    if(name==='data_fetch'&&a.source==='SALES'){
      const n=a.filters.commercial_universe;
      if(a.filters.date_to==='2026-10-20')return envelope(Array.from({length:n==='OWN_STORES'?175:101},(_,i)=>({...facts[n][0],vin:n+'acceptance'+i})));
      return envelope(structuredClone(facts[n].filter(f=>f.sale_date<=a.filters.date_to)));
    }
    if(name==='sales_observe_many'){
      const rows=facts[a.commercial_universe].filter(f=>f.sale_date.startsWith(a.period));
      return {results:[{operation:{kind:'TOTAL'},evidence:{authority:'P1_CERTIFIED',payload:{value:rows.length}}},
        {operation:{kind:'BRAND_NETWORK'},evidence:{payload:{members:rows.length?[{members:[{dimension:'BRAND',member_id:'89'}],value:rows.length}]:[]}}},
        {operation:{kind:'STORE_FINANCIAL_ENTITY'},evidence:{payload:{members:rows.map(r=>({member_id:r.store_id||r.dealer_id,financial_entity:r.financial_entity,value:1}))}}}]};
    }
    if(name==='data_fetch')return {source:'FORUM',dataset:'FORUM_FUNNEL_WORK',grain:'FORUM_OPERATION',size:{filtered_n:0},rows:[]};
    const count=a.measure==='QUOTATIONS'?(quotations[a.period_from]||0):0;
    const label=a.dimension==='BRAND'?'FOTON':a.dimension==='STORE'?'STORE':'DEALER';
    return {authority:'P1_CERTIFIED',coverage:{complete:true},payload:{members:count?[{member_id:label,member_label:label,value:count}]:[]},evidence_id:String(calls.length)};
  };
  const run=(extra={})=>generateBundles(context,{log:()=>{},run_id:'fixture',dealerIdentities:new Map(),callCertified,observeForumBatch:null,...extra});
  return {context,facts,refresh,quotations,calls,run};
}

test('unchanged periods: exact parity, zero MCP calls and cached payloads preserved',async()=>{
  const f=fixture(),full=await f.run({forceFull:true}),cache=indexCache(full.rows),prior=JSON.stringify(full.rows);
  f.calls.length=0;
  const warm=await f.run({cache});
  assert.equal(f.calls.length,0);assert.equal(warm.stats.reused,6);
  assertSnapshotParity(warm.rows,full.rows);assert.equal(JSON.stringify(full.rows),prior);
});
test('current SALES change reuses all FORUM evidence and matches a full reconstruction',async()=>{
  const f=fixture(),old=await f.run({forceFull:true});
  f.facts.OWN_STORES[2].financial_entity='OTHER';f.refresh();f.calls.length=0;
  const inc=await f.run({cache:indexCache(old.rows)});
  assert.equal(inc.stats.rebuilt,1);assert.equal(inc.stats.reused,5);
  assert.equal(f.calls.filter(c=>c.name==='data_observe').length,0);
  assert.equal(f.calls.length,2); // one certified SALES fetch and one observation
  assertSnapshotParity(inc.rows,(await f.run({forceFull:true})).rows);
});
test('historical SALES correction invalidates its cumulative descendants, both old and new months on date moves',async()=>{
  const f=fixture(),old=await f.run({forceFull:true});
  f.facts.OWN_STORES[1].sale_date='2026-03-10';f.refresh();
  const cache=indexCache(old.rows),plan=inspectPlan(f.context,cache);
  assert.equal(plan.find(x=>x.network==='OWN_STORES'&&x.period==='2026-01').reuse,true);
  assert.equal(plan.find(x=>x.network==='OWN_STORES'&&x.period==='2026-02').sales,true);
  assert.equal(plan.find(x=>x.network==='OWN_STORES'&&x.period==='2026-03').sales,true);
  assertSnapshotParity((await f.run({cache})).rows,(await f.run({forceFull:true})).rows);
});
test('historical FORUM correction refreshes its month and propagates history without repeating later P1 calls',async()=>{
  const f=fixture(),old=await f.run({forceFull:true});
  f.quotations['2026-02']=2;f.refresh();f.calls.length=0;
  const inc=await f.run({cache:indexCache(old.rows)});
  assert.equal(inc.stats.rebuilt,4);
  assert.equal(f.calls.filter(c=>c.name==='sales_observe_many').length,0);
  assert.equal(f.calls.filter(c=>c.name==='data_observe').length,16);
  assert.equal(f.calls.filter(c=>c.name==='data_observe'&&c.args.period_from==='2026-03').length,0);
  assertSnapshotParity(inc.rows,(await f.run({forceFull:true})).rows);
});
test('contract/identity invalidation and legacy snapshots fall back safely to full regeneration',async()=>{
  const f=fixture(),old=await f.run({forceFull:true}),cache=indexCache(old.rows);
  f.context.engine='changed-contract';assert.ok(inspectPlan(f.context,cache).every(p=>p.sales&&p.forum));
  f.context.engine='engine1';
  const corrupted=structuredClone(old.rows[0]);corrupted.payload.reports['2026-01'].totals.total=99;
  assert.equal(planBundle(f.context,corrupted.network,corrupted.period,corrupted).reuse,false);
  const legacy=structuredClone(old.rows[0]);delete legacy.payload.refresh;
  assert.equal(planBundle(f.context,legacy.network,legacy.period,legacy).reuse,false);
  assert.ok(inspectPlan(f.context,cache,true).every(p=>p.sales&&p.forum));
});
test('parity rejects changed numbers and dimension members while allowing new evidence ids',async()=>{
  const f=fixture(),full=await f.run({forceFull:true}),changed=structuredClone(full.rows);
  changed[0].payload.forum_p1.QUOTATIONS.dimensions.BRAND.evidence_id='new-id';
  assertSnapshotParity(changed,full.rows);
  changed[0].payload.facts[0].brand_id='71';assert.throws(()=>assertSnapshotParity(changed,full.rows),/PARITY/);
});
test('failed generation never mutates existing payloads',async()=>{
  const f=fixture(),old=await f.run({forceFull:true}),cache=indexCache(old.rows),before=JSON.stringify(old.rows);
  f.facts.OWN_STORES[1].financial_entity='OTHER';f.refresh();
  await assert.rejects(f.run({cache,callCertified:async()=>{throw Error('transport failure');}}),/transport failure/);
  assert.equal(JSON.stringify(old.rows),before);
});
test('benchmark fixture reports actual calls and duration; production timing is measured separately',async()=>{
  const f=fixture();let t=performance.now();const full=await f.run({forceFull:true});const fullMs=performance.now()-t,fullCalls=f.calls.length;
  f.calls.length=0;t=performance.now();await f.run({cache:indexCache(full.rows)});
  console.log(JSON.stringify({fixture:true,full_ms:fullMs,incremental_ms:performance.now()-t,full_calls:fullCalls,incremental_calls:f.calls.length}));
});

test('cache remains valid after PostgreSQL JSONB reorders every object key',async()=>{
  const f=fixture(),full=await f.run({forceFull:true});
  const jsonb=value=>Array.isArray(value)?value.map(jsonb):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort((a,b)=>a.length-b.length||a.localeCompare(b)).map(k=>[k,jsonb(value[k])])):value;
  const persisted=JSON.parse(JSON.stringify(jsonb(full.rows)));
  f.calls.length=0;
  const warm=await f.run({cache:indexCache(persisted)});
  assert.equal(f.calls.length,0);assert.equal(warm.stats.reused,6);
  assertSnapshotParity(warm.rows,full.rows);
});

test('SALES November is available with October FORUM cutoff and no invented FORUM metrics',async()=>{
  const f=fixture();
  f.context.periods.push('2026-04');
  f.context.cutoffs={sales:'2026-04-10',forum:'2026-03-31'};
  for(const n of ['OWN_STORES','DEALERS']){
    f.context.sales_facts[n+':2026-04']=structuredClone(f.facts[n]);
    f.context.sales_signatures[n+':2026-04']=digest(f.facts[n]);
  }
  f.context.forum_signatures['2026-04']='forum:unavailable';
  f.calls.length=0;
  const result=await f.run();
  const april=result.rows.filter(r=>r.period==='2026-04');
  assert.equal(april.length,2);
  for(const row of april){
    assert.equal(row.forum_cutoff,'2026-03-31');
    assert.deepEqual(row.payload.forum_p1,{});
    const current=row.payload.history.find(h=>h.period==='2026-04');
    assert.equal(current.forum_status,'UNAVAILABLE_PERIOD');
    assert.deepEqual(current.forum,{});
    assert.equal('dealer_ufis' in current,false);
    assert.ok(row.payload.reports['2026-04']);
  }
  assert.equal(f.calls.filter(c=>c.name==='data_observe'&&c.args.period_from==='2026-04').length,0);
});

test('engine signature ignores unrelated lib edits but follows imported dependencies',async()=>{
  const {mkdtemp,mkdir,writeFile,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {pathToFileURL}=await import('node:url');
  const root=await mkdtemp(join(tmpdir(),'forum-engine-'));
  try {
    await mkdir(join(root,'scripts'),{recursive:true});
    await mkdir(join(root,'lib','forum-snapshot'),{recursive:true});
    await mkdir(join(root,'lib','unrelated'),{recursive:true});
    await writeFile(join(root,'scripts','refresh-forum-ventas-snapshot-azure.js'),"import '../lib/forum-snapshot/helper.js';\n");
    await writeFile(join(root,'lib','forum-snapshot','helper.js'),'export const value=1;\n');
    await writeFile(join(root,'lib','unrelated','probe.js'),'export const probe=1;\n');
    const base=await engineSignature(pathToFileURL(root+'/'));
    await writeFile(join(root,'lib','unrelated','probe.js'),'export const probe=2;\n');
    assert.equal(await engineSignature(pathToFileURL(root+'/')),base);
    await writeFile(join(root,'lib','forum-snapshot','helper.js'),'export const value=2;\n');
    assert.notEqual(await engineSignature(pathToFileURL(root+'/')),base);
  } finally {await rm(root,{recursive:true,force:true});}
});


test('v1 transport migration reuses intact matching data and upgrades metadata',async()=>{
  const f=fixture(),full=await f.run({forceFull:true});
  const prior=full.rows.map(r=>{
    const copy=structuredClone(r);
    copy.payload.refresh.version='forum.incremental.v1';
    copy.payload.refresh.engine='previous-mcp-transport';
    return copy;
  });
  f.calls.length=0;
  const warm=await f.run({cache:indexCache(prior)});
  assert.equal(warm.stats.reused,6);
  assert.equal(f.calls.length,0);
  assert.ok(warm.rows.every(r=>r.payload.refresh.version==='forum.incremental.v2'));
  assertSnapshotParity(warm.rows,full.rows);
  const corrupted=structuredClone(prior[0]);
  corrupted.payload.facts[0].vin='corrupted';
  assert.equal(planBundle(f.context,corrupted.network,corrupted.period,corrupted).reuse,false);
  f.quotations['2026-02']=2;f.refresh();
  const plan=inspectPlan(f.context,indexCache(prior));
  assert.equal(plan.find(p=>p.period==='2026-01').reuse,true);
  assert.equal(plan.find(p=>p.period==='2026-02').reuse,false);
});

test('FORUM dated batch shares each dimensional identity query across measures and periods',async()=>{
  const {observeForumMany}=await import('../lib/data-floor/forum/observations.js');
  const queries=[];
  const input={periods:[{period:'2026-01'},{period:'2026-02',cutoff:'2026-02-10'}],measures:['QUOTATIONS','APPLICATIONS','CURSES','UFIS'],dimensions:['BRAND','STORE'],filters:{network:['OWN_STORES']}};
  const batch=await observeForumMany(input,async(sql,params)=>{
    queries.push({sql,params});
    assert.match(sql,/WITH source AS MATERIALIZED/);
    assert.match(sql,/jsonb_to_recordset/);
    assert.match(sql,/GROUP BY scope.period,member_id,member_label/);
    assert.match(sql,/upper\(btrim\(estado_actual\)\) <> 'COTIZACION'/);
    assert.match(sql,/has_curse_evidence AND fecha_curse BETWEEN scope.from_date AND scope.to_date THEN ufi_curse/);
    assert.deepEqual(params[0],['OWN_STORES']);
    assert.deepEqual(JSON.parse(params[1]),[{period:'2026-01',from_date:'2026-01-01',to_date:'2026-01-31'},{period:'2026-02',from_date:'2026-02-01',to_date:'2026-02-10'}]);
    const store=queries.length===2;
    return [{period:'2026-01',member_id:store?'7':'FOTON',member_label:store?'STORE':'FOTON',value_0:'5',value_1:'4',value_2:'2',value_3:'3'},
      {period:'2026-01',member_id:store?'UNRESOLVED:X':'UNRESOLVED',member_label:store?'X':'UNRESOLVED',value_0:'1',value_1:'0',value_2:'0',value_3:'0'}];
  });
  assert.equal(queries.length,2);
  assert.equal(batch.execution.query_count,2);
  assert.equal(batch.results.length,16);
  const get=(period,measure,dimension)=>batch.results.find(r=>r.operation.period===period&&r.operation.measure===measure&&r.operation.dimension===dimension).evidence;
  const q=get('2026-01','QUOTATIONS','STORE'),ufi=get('2026-01','UFIS','BRAND');
  assert.equal(q.authority,'P1_CERTIFIED');
  assert.equal(q.coverage.total_value,6);
  assert.equal(q.coverage.dimension_unresolved_value,1);
  assert.equal(q.payload.dimension.identity_contract,'store_v01');
  assert.equal(ufi.coverage.total_value,3);
  assert.equal(ufi.measure.unit,'VEHICLE_UNIT');
  assert.equal(ufi.payload.rule,'CURSE_VEHICLE_UNITS_BY_FECHA_CURSE');
  assert.equal(get('2026-02','UFIS','STORE').temporal.to,'2026-02-10');
  assert.deepEqual(get('2026-02','UFIS','STORE').payload.members,[]);
  await assert.rejects(observeForumMany({...input,measures:['PRECURSE']},async()=>{throw Error('should not query');}),/FORUM_BATCH_REQUIRES_DATED_MEASURES/);
  await assert.rejects(observeForumMany({...input,periods:[{period:'2026-02',cutoff:'2026-03-01'}]},async()=>{throw Error('should not query');}),/INVALID_FORUM_CUTOFF/);
});

test('publisher batches only invalidated FORUM scopes and preserves full snapshot parity',async()=>{
  const f=fixture(),full=await f.run({forceFull:true});
  f.calls.length=0;
  const batches=[];
  const batch=async input=>{
    batches.push(input);
    const results=input.periods.flatMap(({period,cutoff})=>input.measures.flatMap(measure=>input.dimensions.map(dimension=>{
      const prior=full.rows.find(r=>r.network===input.filters.network[0]&&r.period===period).payload.forum_p1[measure].dimensions[dimension];
      return {operation:{period,measure,dimension},evidence:{...structuredClone(prior),source:'FORUM',measure:{id:measure},dimensions:{group_by:dimension},
        temporal:{period_from:period,period_to:period,to:cutoff},universe:input.filters}};
    })));
    return {results,execution:{query_count:input.dimensions.length,elapsed_ms:1}};
  };
  const actual=await f.run({forceFull:true,observeForumBatch:batch});
  assert.equal(batches.length,2);
  assert.equal(actual.stats.forum_batch_sql_queries,4);
  assert.equal(f.calls.filter(c=>c.name==='data_observe').length,0);
  // The mock legacy evidence lacks metadata returned by real P1; compare
  // all business payloads and the complete shape after enriching the mock.
  const expected=structuredClone(full.rows);
  for(const row of expected)for(const h of [row.payload,...row.payload.history]){
    const forum=h.forum_p1||h.forum;
    const period=h.period||row.period,cutoff=h.forum_cutoff||row.forum_cutoff;
    for(const [measure,entry] of Object.entries(forum))for(const [dimension,e] of Object.entries(entry.dimensions)){
      Object.assign(e,{source:'FORUM',measure:{id:measure},dimensions:{group_by:dimension},temporal:{period_from:period,period_to:period,to:cutoff},universe:{network:[row.network]}});
    }
  }
  assertSnapshotParity(actual.rows,expected);
  batches.length=0;f.calls.length=0;
  const warm=await f.run({cache:indexCache(actual.rows),observeForumBatch:batch});
  assert.equal(batches.length,0);assert.equal(f.calls.length,0);assert.equal(warm.stats.reused,6);
  f.quotations['2026-02']=1;f.refresh();
  await assert.rejects(f.run({cache:indexCache(actual.rows),observeForumBatch:async()=>({results:[],execution:{query_count:0}})}),/FORUM_BATCH_INCOMPLETE/);
});
