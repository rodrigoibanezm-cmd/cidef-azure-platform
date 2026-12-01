import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planSalesCandidates } from '../scripts/semantic-sales-prototype.mjs';

const base = Object.freeze({
  commercial_universe: 'OWN_STORES', brand_id: 89, model_id: 28,
  date_from: '2026-08-01', date_to: '2026-08-31',
});

test('planner supports independent optional commercial filters and bounded dates',()=>{
  const scope={commercial_universe:'OWN_STORES',date_from:base.date_from,date_to:base.date_to};
  for(const filters of [scope,base,{...scope,brand_id:89},{...scope,model_id:[28,29]},
    {...scope,store_id:'4'},{...scope,seller_id:232},{...scope,color:'BLANCO',version_id:[1,2]},
    {...scope,dealer_group_id:1},{...scope,commercial_universe:'COMPANY'},
    {...scope,commercial_universe:'DEALERS',dealer_id:19},
    {...scope,date_from:'2026-08-15',date_to:'2026-08-15'},
    {...scope,date_from:'2026-07-24',date_to:'2026-09-03'}]){
    const result=planSalesCandidates(filters,filters.date_to);
    assert.ok(result,JSON.stringify(filters));assert.deepEqual(result.filters,filters);
  }
  assert.equal(planSalesCandidates({date_from:base.date_from,date_to:base.date_to},base.date_to).commercial_universe,'COMPANY');
});
test('invalid temporal scopes and unknown filters fall back',()=>{
  for(const filters of [{...base,unknown:'x'},{...base,commercial_universe:'WRONG'},
    {...base,date_from:'2026-02-30'},{...base,date_from:'2026-09-01'},
    {...base,date_from:undefined},{...base,date_to:undefined}])
    assert.equal(planSalesCandidates(filters,base.date_to),null);
  assert.equal(planSalesCandidates(base,'2026-08-25'),null);
  assert.equal(planSalesCandidates(null,base.date_to),null);
});

test('legacy SALES dataset never loads VIN candidates without partial evidence', async () => {
  const source = readFileSync(new URL('../lib/data-floor/sales/dataset.js', import.meta.url), 'utf8');
  const start = source.indexOf('export async function dataset(');
  const end = source.indexOf('export function quality(', start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end).replace('export async function dataset(', 'async function dataset(');
  const full = [{source_id:1}, {source_id:2}];
  const calls = [];
  const prepared = {
    recognize: (options) => { calls.push({recognize:options}); return {u:{},base:full}; },
  };
  const dataset = new Function('normalize','prepareSalesInput','match',
    body + '\nreturn dataset;')(
    input => ({filters:input.filters,commercial_universe:'OWN_STORES',sales_source:'AUTO'}),
    async (...args) => {calls.push({preparation:args});return prepared;},
    () => true,
  );
  const selected = await dataset({filters:{
    commercial_universe:'OWN_STORES', brand_id:89, model_id:28,store_id:4,
    date_from:'2026-08-01',date_to:'2026-08-31',
  }});
  assert.equal(selected.base.length,2);
  assert.equal(selected.filtered.length,2);
  assert.deepEqual(calls[0],{preparation:[]});
  assert.equal(calls.length,2);
});
