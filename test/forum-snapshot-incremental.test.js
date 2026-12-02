import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { generateBundles } from '../lib/forum-snapshot/generate.js';
import { assertSnapshotParity, bundleKey, digest, indexCache, inspectPlan, planBundle, engineSignature } from '../lib/forum-snapshot/incremental.js';
import { FIELDS } from '../lib/data-floor/sales/contract.js';
import { forumInputsFor, salesIdentityInputs } from '../lib/forum-snapshot/dependencies.js';

function fixture(){
  const periods=['2026-01','2026-02','2026-03'];
  const maps={brands:{89:'FOTON'},groups:{5:'DEALER'},models:{1:'MODEL'},sellers:{1:'SELLER'}};
  const facts=Object.fromEntries(['OWN_STORES','DEALERS'].map(network=>[network,periods.map((p,i)=>Object.fromEntries(FIELDS.map(k=>[k,({vin:network+i,sale_date:p+'-10',invoice:String(i),operation:String(i),brand_id:'89',model_id:'1',version_id:null,store_id:network==='OWN_STORES'?'1':null,store_label:network==='OWN_STORES'?'STORE':null,dealer_id:network==='DEALERS'?'5':null,dealer_group_id:network==='DEALERS'?'5':null,seller_id:'1',color:'WHITE',financial_entity:'FORUM'})[k]])))]));
  const context={engine:'engine1',year:'2026',periods,cutoffs:{sales:'2026-03-31',forum:'2026-03-31'},maps,customers:new Map(),guard:'guard',sales_signatures:{},forum_signatures:{},sales_facts:{}};
  const refresh=()=>{for(const n of Object.keys(facts))for(const p of periods){const rows=facts[n].filter(r=>r.sale_date.slice(0,7)<=p);context.sales_facts[n+':'+p]=rows;context.sales_signatures[n+':'+p]=digest(rows);}for(const n of Object.keys(facts))for(const p of periods)context.forum_signatures[n+':'+p]='forum:'+n+':'+p+':'+(quotations[n+':'+p]||0);};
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
    const count=a.measure==='QUOTATIONS'?(quotations[a.filters.network[0]+':'+a.period_from]||0):0;
    const label=a.dimension==='BRAND'?'FOTON':a.dimension==='STORE'?'STORE':'DEALER';
    return {authority:'P1_CERTIFIED',coverage:{complete:true},payload:{members:count?[{member_id:label,member_label:label,value:count}]:[]},evidence_id:String(calls.length)};
  };
  const run=(extra={})=>generateBundles(context,{log:()=>{},run_id:'fixture',dealerIdentities:new Map(),callCertified,...extra});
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
  f.quotations['OWN_STORES:2026-02']=2;f.refresh();f.calls.length=0;
  const inc=await f.run({cache:indexCache(old.rows)});
  assert.equal(inc.stats.rebuilt,2);
  assert.equal(inc.stats.reused,4);
  assert.equal(f.calls.filter(c=>c.name==='sales_observe_many').length,0);
  assert.equal(f.calls.filter(c=>c.name==='data_observe').length,8);
  assert.equal(f.calls.filter(c=>c.name==='data_observe'&&c.args.period_from==='2026-03').length,0);
  assert.equal(inspectPlan(f.context,indexCache(old.rows)).find(p=>p.network==='DEALERS'&&p.period==='2026-03').reuse,true);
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
  for(const n of ['OWN_STORES','DEALERS'])f.context.forum_signatures[n+':2026-04']='forum:unavailable';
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


test('previous signature formats rebuild once; intact v3 entries and integrity still reuse',async()=>{
  const f=fixture(),full=await f.run({forceFull:true});
  for(const version of ['forum.incremental.v1','forum.incremental.v2']){
    const old=full.rows.map(row=>{
      const copy=structuredClone(row);copy.payload.refresh.version=version;
      return copy;
    });
    assert.ok(inspectPlan(f.context,indexCache(old)).every(p=>!p.reuse&&p.sales&&p.forum));
  }
  f.calls.length=0;
  assert.equal((await f.run({cache:indexCache(full.rows)})).stats.reused,6);
  assert.equal(f.calls.length,0);
  assert.ok(full.rows.every(r=>r.payload.refresh.version==='forum.incremental.v3'));
});

test('an unrelated source guard change does not invalidate scoped bundles',async()=>{
  const f=fixture(),full=await f.run({forceFull:true});
  f.context.guard='new-global-input-fingerprint';
  const plan=inspectPlan(f.context,indexCache(full.rows));
  assert.ok(plan.every(p=>p.reuse));
  assert.equal((await f.run({cache:indexCache(full.rows)})).stats.reused,6);
});

test('scoped identities ignore unused labels and finance but catch historical corrections',()=>{
  const maps={brands:{89:'FOTON',71:'DONGFENG'},groups:{5:'DEALER A',6:'DEALER B'},
    models:{1:'MODEL A',2:'MODEL B'},sellers:{1:'SELLER A',2:'SELLER B'}};
  const row={vin:'VIN1',brand_id:89,dealer_group_id:5,model_id:1,seller_id:1};
  const finance=[{periodo:'2026-01',vin:'VIN1',cantidad:1},{periodo:'2026-01',vin:'VIN2',cantidad:1}];
  const customers=new Map([['VIN1','RUT1'],['VIN2','RUT2']]);
  const sales=(network='DEALERS')=>digest(salesIdentityInputs([row],maps,customers,finance,'2026-01-31',network));
  const original=sales();
  maps.brands[71]='CHANGED';maps.models[2]='CHANGED';maps.sellers[2]='CHANGED';
  maps.groups[6]='CHANGED';customers.set('VIN2','CHANGED');finance[1].cantidad=2;
  assert.equal(sales(),original);
  maps.groups[5]='CORRECTED';assert.notEqual(sales(),original);
  const stores=sales('OWN_STORES');maps.groups[5]='OTHER';
  assert.equal(sales('OWN_STORES'),stores);
  customers.set('VIN1','CORRECTED');assert.notEqual(sales('OWN_STORES'),stores);
  const relevant=sales();finance[0].cantidad=2;assert.notEqual(sales(),relevant);
});

test('FORUM identity corrections affect only their event months and network',()=>{
  const operation={numero_operacion:'1',network:'OWN_STORES',fecha_cotizacion:'2026-01-12',
    fecha_curse:'2026-02-02',distribuidor:'CIDEF',sucursal:'UNKNOWN',modelo_vehiculo:'X',
    version_vehiculo:'Y',estado_actual:'CURSE',has_curse_evidence:true,ufi_curse:1,
    brand_id:null,brand_label:null,store_id:null,store_label:null,
    dealer_group_id:null,dealer_label:'CIDEF',dealer_candidates:null};
  const rows=[operation,{...operation,numero_operacion:'2',network:'DEALERS',distribuidor:'DEALER',
    fecha_curse:null,dealer_group_id:'5',dealer_label:'DEALER A'}];
  const sig=(network,period)=>digest(forumInputsFor(rows,network,period,period+'-28'));
  const jan=sig('OWN_STORES','2026-01'),feb=sig('OWN_STORES','2026-02');
  const dealer=sig('DEALERS','2026-01');
  rows[0].fecha_curse='2026-02-03';
  assert.equal(sig('OWN_STORES','2026-01'),jan);
  assert.notEqual(sig('OWN_STORES','2026-02'),feb);
  rows[0].fecha_curse='2026-02-02';
  rows[0].dealer_label='UNRELATED';rows[1].sucursal='UNRELATED';
  assert.equal(sig('OWN_STORES','2026-01'),jan);
  assert.equal(sig('DEALERS','2026-01'),dealer);
  rows[0].store_id='3';rows[0].store_label='CORRECTED';
  assert.notEqual(sig('OWN_STORES','2026-01'),jan);
  assert.notEqual(sig('OWN_STORES','2026-02'),feb);
  assert.equal(sig('DEALERS','2026-01'),dealer);
  rows[1].dealer_candidates=[['5','5','DEALER A'],['6','6','DEALER B']];
  assert.notEqual(sig('DEALERS','2026-01'),dealer);
  const moved=sig('OWN_STORES','2026-01');
  rows[0].fecha_cotizacion='2026-03-12';
  assert.notEqual(sig('OWN_STORES','2026-01'),moved);
});
