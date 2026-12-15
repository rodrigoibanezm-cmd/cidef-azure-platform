import test from 'node:test';
import assert from 'node:assert/strict';
import {comparePriceHistory} from '../scripts/pricing/price-source-diff.js';

const row=(date='2026-12-01',price=100,bonus=5)=>({
  marca:'FOTON',modelo:'FT',version:'Crew',vigencia_desde:date,
  source_sheet:'Foton Pickup',source_row:12,precio_lista:price,bono_mes:bonus,
});
test('unchanged source is idempotent regardless of numeric PostgreSQL text',()=>{
 const expected=[row()];
 const saved=[{...row(),precio_lista:'100',bono_mes:'5',price_history_id:1}];
 assert.deepEqual(comparePriceHistory(expected,saved),{matched:1,expected:1,obsolete:[],changed:0});
});
test('changed price or bonus requires reimport, and must match afterward',()=>{
 const updated=[row('2026-12-01',105,8)];
 const saved=[{...row(),price_history_id:1}];
 const diff=comparePriceHistory(updated,saved,{strict:false});
 assert.equal(diff.matched,1);
 assert.equal(diff.changed,2);
 assert.throws(()=>comparePriceHistory(updated,saved),/Source pricing mismatch/);
 assert.equal(comparePriceHistory(updated,[{...updated[0],price_history_id:1}]).changed,0);
});
test('retroactive additions and removed rows reconcile without deleting other sources',()=>{
 const old=[{...row('2026-12-01'),price_history_id:1},{...row('2026-12-02'),price_history_id:2}];
 const expected=[row('2026-12-01'),row('2026-11-30')];
 const diff=comparePriceHistory(expected,old,{strict:false});
 assert.deepEqual(diff.obsolete,[2]);
 assert.equal(diff.matched,1);
 assert.equal(diff.expected,2);
});
test('duplicate source rows fail closed',()=>{
 assert.throws(()=>comparePriceHistory([row(),row()],[]),/Duplicate source/);
});
