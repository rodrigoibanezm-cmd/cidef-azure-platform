import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import XLSX from 'xlsx';
import { readSalesDateAdjustments, planCommercialDateAdjustments,
  salesDateAdjustmentSignature } from '../src/loaders/sales/commercial-date-adjustments.js';
import { withSourceContext, SOURCE_PREFIXES } from '../src/loaders/sales/source-io.js';
import { run } from '../src/loaders/sales/import-estadisticas-venta.js';

const v = n => 'TEST' + String(n).padStart(13, '0');
const rule = (id, vin, from, to) => ({ id, vin, factura: 'FVE-' + id, from, to });
const rules = [rule('1',v(1),null,'2026-08-31'), rule('2',v(2),'2026-12-01','2026-11-30'),
  rule('5',v(5),'2026-12-02','2026-11-30')];
const configured = readSalesDateAdjustments(JSON.stringify(rules));
const row = (id, vin, date) => ({id,nro_vin_chasis:vin,factura:'FVE-'+id,fecha_factura:date,
  desc_mae_marca:'FOTON',categoria_cliente:'Cliente General',nro_factura:id});
const original = [row('1',v(1),'2026-09-01'), row('2',v(2),'12/1/2026'),
  row('3',v(2),'2026-12-22'), row('4',v(4),'2026-12-01'), row('5',v(5),'2026-12-02')];

test('only exact ID/VIN/invoice changes, including reissued invoice and same-day different invoice', () => {
  const duplicateDate = row('6',v(2),'2026-12-01');
  const plan = planCommercialDateAdjustments(configured,[...original,duplicateDate]);
  assert.deepEqual(plan.changes.map(r=>r.id),['1','2','5']);
  assert.equal(plan.alreadyCorrect,0);
  assert.equal(duplicateDate.fecha_factura,'2026-12-01');
  const changed = original.map(r=>({...r,fecha_factura:plan.changes.find(c=>c.id===r.id)?.corrected??r.fecha_factura}));
  assert.equal(changed.find(r=>r.id==='3').fecha_factura,'2026-12-22');
  assert.deepEqual(planCommercialDateAdjustments(configured,changed),{changes:[],alreadyCorrect:3});
});

test('configuration rejects ambiguity and missing or changed invoice/date before any update', () => {
  for(const bad of [undefined,'[]',JSON.stringify([rules[0],rules[0]]),
    JSON.stringify([{...rules[0],factura:''}]),JSON.stringify([{...rules[0],to:'2026-02-30'}]),
    JSON.stringify([{...rules[0],from:undefined}])]) {
    assert.throws(()=>readSalesDateAdjustments(bad));
  }
  assert.throws(()=>planCommercialDateAdjustments(configured, original.slice(1)),/identity mismatch/);
  for(const field of [{factura:'DIFFERENT'},{nro_vin_chasis:v(8)},{fecha_factura:'2026-12-03'}]) {
    assert.throws(()=>planCommercialDateAdjustments(configured,original.map(r=>r.id==='2'?{...r,...field}:r)));
  }
  assert.throws(()=>planCommercialDateAdjustments(configured,[...original,original[0]]),/Duplicate source ID/);
});

test('source signature changes only when commercial config changes and is stable on reorder', async () => {
  const { sourceSignature } = await import('../src/loaders/sales/refresh.js');
  const files = [{Key:'fixture.xlsx',ETag:'v1',size:42}];
  const hash = salesDateAdjustmentSignature(configured);
  const reversed=readSalesDateAdjustments(JSON.stringify(rules.toReversed()));
  assert.equal(hash,salesDateAdjustmentSignature(reversed));
  assert.notEqual(sourceSignature(files,hash),sourceSignature(files));
  assert.notEqual(sourceSignature(files,hash),
    sourceSignature(files,salesDateAdjustmentSignature(readSalesDateAdjustments(JSON.stringify([rules[1]])))));
});

const columns = ('id nro_operacion razon_social cliente ciudad region articulo desc_articulo nro_vin_chasis nombre_usuario ' +
  'fecha_factura precio_vta precio_vta_pesos_con_iva id_sucursal_vta desc_sucursal_vta id_mae_marca desc_mae_marca ' +
  'id_tipo_operacion desc_tipo_oper nro_propuesta fecha_propuesta factura nro_factura fecha_eta categoria_cliente '+
  'entidad_financiera comision_entidad_finan').split(' ');
function fixture(rows, client) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([columns,...rows.map(r=>columns.map(c=>r[c]??null))]),'Ventas');
  const buffer=XLSX.write(book,{bookType:'xlsx',type:'buffer'});
  const files=[{prefix:SOURCE_PREFIXES[1],Key:'fixture.xlsx',ETag:'v1',size:buffer.length}];
  return withSourceContext({client,files,date:'2026-12-24',
    container:{containerName:'fixture',getBlobClient:()=>({downloadToBuffer:async()=>buffer})}},run);
}

test('PostgreSQL: real XLS loader, partial merge, reissue, repeated import and rollback',async t=>{
  if(!process.env.PG_TEST_DATABASE_URL)return t.skip('Ephemeral PostgreSQL not configured');
  const url=new URL(process.env.PG_TEST_DATABASE_URL);
  assert.ok(['localhost','127.0.0.1'].includes(url.hostname)&&url.pathname==='/sales_fixture',
    'Only local ephemeral sales_fixture may be written');
  const client=new pg.Client({connectionString:url.href});
  const prior=process.env.SALES_LOADER_COMMERCIAL_DATE_ADJUSTMENTS;
  process.env.SALES_LOADER_COMMERCIAL_DATE_ADJUSTMENTS=JSON.stringify(rules);
  await client.connect();
  try {
    await client.query('CREATE TABLE public.ventas_raw ('+columns.map(c=>c+' text').join(',')+')');
    await client.query("CREATE TABLE public.notas_credito_raw (n_factura text); INSERT INTO public.notas_credito_raw VALUES ('sentinel')");
    // First load contains legacy original and both December invoices of the same VIN.
    await client.query('BEGIN');
    const first=await fixture(original,client);
    assert.equal(first.commercialDateAdjustments.changed,3);
    await client.query('COMMIT');
    const selected=async()=>(await client.query('SELECT id,fecha_factura,factura,nro_vin_chasis FROM public.ventas_raw ORDER BY id')).rows;
    const after=await selected();
    assert.deepEqual(after.map(r=>[r.id,r.fecha_factura]),[
      ['1','2026-08-31 00:00:00'],['2','2026-11-30 00:00:00'],['3','2026-12-22'],
      ['4','2026-12-01'],['5','2026-11-30 00:00:00']]);
    // Same original XLS re-applies only same invoice; final table unchanged.
    await client.query('BEGIN');
    await fixture(original,client);
    await client.query('COMMIT');
    assert.deepEqual(await selected(),after);
    // Partial workbook does not contain historic rows; no adjustment is reapplied.
    await client.query('BEGIN');
    const partial=await fixture([original[2]],client);
    assert.equal(partial.commercialDateAdjustments.changed,0);
    assert.equal(partial.commercialDateAdjustments.alreadyCorrect,3);
    await client.query('COMMIT');
    assert.deepEqual(await selected(),after);
    // Reject changed source date after merge; existing transaction protects history.
    await client.query('BEGIN');
    await assert.rejects(fixture([{...original[1],fecha_factura:'2026-12-03'}],client),/Unexpected original date/);
    await client.query('ROLLBACK');
    assert.deepEqual(await selected(),after);
    assert.deepEqual((await client.query('SELECT * FROM public.notas_credito_raw')).rows,[{n_factura:'sentinel'}]);
  } finally {
    if(prior===undefined)delete process.env.SALES_LOADER_COMMERCIAL_DATE_ADJUSTMENTS;
    else process.env.SALES_LOADER_COMMERCIAL_DATE_ADJUSTMENTS=prior;
    await client.end();
  }
});
