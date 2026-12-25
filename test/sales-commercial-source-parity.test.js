import test from 'node:test';
import assert from 'node:assert/strict';
const v=n=>'TEST'+String(n).padStart(13,'0');
const rules=[{id:'1',vin:v(1),factura:'1',from:null,to:'2026-08-31'},
  {id:'2',vin:v(2),factura:'2',from:'2026-12-01',to:'2026-11-30'},
  {id:'5',vin:v(5),factura:'5',from:'2026-12-02',to:'2026-11-30'}];
process.env.SALES_COMMERCIAL_DATE_ADJUSTMENTS=JSON.stringify(rules.filter(r=>r.from).map(({vin,from,to})=>({vin,from,to})));
const {resolveVentasRecognition}=await import('../lib/ventas/resolveVentasRecognition.js');
const {filterVentasRowsThroughCutoff}=await import('../lib/ventas/filterVentasRowsThroughCutoff.js');
const {planCommercialDateAdjustments}=await import('../src/loaders/sales/commercial-date-adjustments.js');
const row=(id,vin,date)=>({id,nro_vin_chasis:vin,factura:id,fecha_factura:date});
test('P1 V1 recognition and cutoffs preserve VIN, source invoice and month after normalization',()=>{
  const original=[row('1',v(1),'2026-09-01'),row('2',v(2),'2026-12-01'),
    row('3',v(2),'2026-12-22'),row('4',v(4),'2026-12-01'),row('5',v(5),'2026-12-02')];
  // Existing loader had already realigned historical invoice #1 in the source.
  const old=original.map(r=>r.id==='1'?{...r,fecha_factura:'2026-08-31 00:00:00'}:r);
  const plan=planCommercialDateAdjustments(rules,original);
  const next=original.map(r=>({...r,fecha_factura:plan.changes.find(p=>p.id===r.id)?.corrected??r.fecha_factura}));
  function facts(rows,cutoff){
    return resolveVentasRecognition(filterVentasRowsThroughCutoff(rows,{cutoffDate:cutoff}).rows)
      .recognizedSales.map(({vin,source_id,factura,fecha_venta_iso,mes_venta})=>({vin,source_id,factura,fecha_venta_iso,mes_venta}));
  }
  for(const cutoff of ['2026-08-31','2026-09-30','2026-11-30','2026-12-01','2026-12-23']){
    assert.deepEqual(facts(next,cutoff),facts(old,cutoff));
  }
  assert.equal(facts(next,'2026-11-30').find(r=>r.vin===v(2)).factura,'2');
  assert.equal(facts(next,'2026-12-23').find(r=>r.vin===v(2)).factura,'3');
});
