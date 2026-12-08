import test from 'node:test';
import assert from 'node:assert/strict';
const vin='TEST0000000000001', other='TEST0000000000002';
const adjustment={vin,from:'2026-12-01',to:'2026-11-30'};
process.env.SALES_COMMERCIAL_DATE_ADJUSTMENTS=JSON.stringify([adjustment]);
const {parseCommercialSaleDate,parseCommercialDateAdjustments}=await import('../lib/ventas/commercialDateAdjustments.js');
const {filterVentasRowsThroughCutoff}=await import('../lib/ventas/filterVentasRowsThroughCutoff.js');
const {resolveVentasRecognition,buildVentasRecognitionEvents}=await import('../lib/ventas/resolveVentasRecognition.js');
const {buildSalesCandidateVinSql,planSalesCandidates}=await import('../scripts/semantic-sales-prototype.mjs');
const rows=[{id:'1',nro_vin_chasis:vin,fecha_factura:'2026-12-01'},{id:'2',nro_vin_chasis:other,fecha_factura:'2026-12-01'}];
test('closing adjustment precedes cutoff and recognition, with unchanged raw invoice',()=>{
  const original=structuredClone(rows);
  const nov=resolveVentasRecognition(filterVentasRowsThroughCutoff(rows,{cutoffDate:'2026-11-30'}).rows).recognizedSales;
  assert.equal(nov.length,1);assert.equal(nov[0].vin,vin);assert.equal(nov[0].fecha_venta,'2026-11-30');
  assert.equal(nov[0].fecha_factura_original,'2026-12-01');
  const dec=resolveVentasRecognition(rows).recognizedSales;
  assert.equal(dec.filter(r=>r.mes_venta==='2026-12').length,1);
  assert.equal(dec.filter(r=>r.mes_venta==='2026-11').length,1);
  assert.deepEqual(rows,original);
  assert.equal(parseCommercialSaleDate({...rows[0],fecha_factura:'2026-12-02'}).raw,'2026-12-02');
  assert.equal(parseCommercialSaleDate({...rows[0],fecha_factura:'12/1/2026'}).raw,'2026-11-30');
  assert.equal(buildVentasRecognitionEvents(rows,'2026-11','2026-11').events.length,1);
});
test('SQL-first includes adjusted VIN in the destination month only when needed',()=>{
  const plan=month=>planSalesCandidates({date_from:month+'-01',date_to:month==='2026-11'?month+'-30':month+'-31',commercial_universe:'COMPANY'},month==='2026-11'?month+'-30':month+'-31');
  assert.deepEqual(buildSalesCandidateVinSql(plan('2026-11')).params[2],[vin]);
  assert.equal(buildSalesCandidateVinSql(plan('2026-12')).params.length,2);
});
test('invalid or duplicate configuration fails closed',()=>{
  assert.throws(()=>parseCommercialDateAdjustments(JSON.stringify([adjustment,adjustment])));
  assert.throws(()=>parseCommercialDateAdjustments(JSON.stringify([{...adjustment,to:'2026-02-30'}])));
});
