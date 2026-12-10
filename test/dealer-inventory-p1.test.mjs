import test from 'node:test';
import assert from 'node:assert/strict';
import { dealerStockObservation, fetchDealerInventory, publishDealerInventorySnapshot, describeInventory } from '../lib/data-floor/inventoryCertifier.js';

const row = (n, extra={}) => ({vin:'AAAAAAAAAAAAAAAA'+n,dealer_group_id:'1',version_id:'2',brand:'FOTON',family:'TRUCK',model:'G7',invoice_date:'2026-12-01',rvm_date:null,...extra});
const rows=[row(1),row(2,{dealer_group_id:'2'}),row(3,{invoice_date:null}),row(4,{version_id:null,model:null})];
test('dealer totals, grouping, filters, missing evidence and existing measure',async()=>{
 const execute=async()=>rows;
 const total=await dealerStockObservation({},execute);
 assert.equal(total.payload.value,3);
 assert.equal(total.status,'PARTIAL_SOURCE');
 assert.equal(total.coverage.missing_invoice_date_n,1);
 assert.equal(total.coverage.unresolved_n,1);
 const grouped=await dealerStockObservation({group_by:['DEALER_GROUP_ID']},execute);
 assert.equal(grouped.payload.members.reduce((n,x)=>n+x.value,0),3);
 const filtered=await fetchDealerInventory({filters:{dealer_group_id:'2'},fields:['vin']},execute);
 assert.deepEqual(filtered.rows,[{vin:rows[1].vin}]);
 assert.ok(describeInventory().measures.some(m=>m.id==='VIN_STOCK'));
});
test('rejects duplicate VIN and impossible dates',async()=>{
 await assert.rejects(dealerStockObservation({},async()=>[rows[0],rows[0]]),/DUPLICATE/);
 await assert.rejects(dealerStockObservation({time:{cutoff:'2026-02-30'}},async()=>[]),/INVALID_INVENTORY_CUTOFF/);
 await assert.rejects(dealerStockObservation({},async()=>[row(1,{rvm_date:'2026-12-02'})]),/ALREADY_REGISTERED/);
});
test('publishes one daily capture, reads exact cutoff and refuses absent dates',async()=>{
 const calls=[];
 const execute=async(sql,params)=>{calls.push({sql,params});return calls.length===1?rows:[];};
 const result=await publishDealerInventorySnapshot('2026-12-10',execute);
 assert.equal(result.candidates,4);
 assert.match(calls[2].sql,/ON CONFLICT\(cutoff\)/);
 assert.equal(JSON.parse(calls[2].params[1]).length,4);
 const captured=await dealerStockObservation({time:{cutoff:'2026-12-10'}},async(sql,params)=>{
  assert.deepEqual(params,['2026-12-10']);
  return [{payload:rows,captured_at:'2026-12-10T12:00:00Z'}];
 });
 assert.equal(captured.payload.value,3);
 assert.equal(captured.temporal.snapshot,'DAILY_CAPTURE');
 await assert.rejects(dealerStockObservation({time:{cutoff:'2026-12-09'}},async()=>[]),/NOT_AVAILABLE/);
 await assert.rejects(publishDealerInventorySnapshot('2026-11-30',async()=>rows),/AFTER_CUTOFF/);
});
