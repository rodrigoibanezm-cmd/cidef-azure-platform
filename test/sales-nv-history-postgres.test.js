import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { withSourceContext } from '../src/loaders/sales/source-io.js';
import { recoverHistoricalNotes } from '../src/loaders/sales/import-notas-venta.js';
import { replaceTableSnapshot } from '../src/loaders/sales/db.js';

const fields='chasis nro_operacion nota_de_venta fecha_nota_de_venta fecha_creacion_nv desc_sucursal_vta vendedor tiene_operacion esta_autorizado esta_pendiente_entrega razon_social cliente region comuna ciudad email modelo modelo_comercial deposito_unidad desc_mae_marca factura fecha_factura precio_vta precio_vta_pesos_con_iva reserva numero_recibo importe etapa entidad_financiera comision_entidad_finan comentario'.split(' ');
const row=(nv,c,f,comment='')=>fields.map(k=>({nota_de_venta:nv,fecha_creacion_nv:c,fecha_factura:f,comentario:comment}[k]??null));
test('NV backfill preserves current notes, rejects stale open notes, survives reduced daily load',async t=>{
 if(!process.env.PG_TEST_DATABASE_URL)return t.skip('Isolated PostgreSQL required');
 const client=new pg.Client({connectionString:process.env.PG_TEST_DATABASE_URL});
 await client.connect();
 try{
  await client.query('BEGIN');
  await client.query('CREATE TABLE public.notas_venta_raw ('+fields.map(x=>x+' text').join(',')+')');
  await withSourceContext({client},async()=>{
   await replaceTableSnapshot('notas_venta_raw',fields,[row('live','46000',null),row('closed','46001','46002'),row('cancel','46003',null)]);
   const old=[row('old','44000','44005','a'),row('old','44000','44005','b'),row('stale','44001',null),row('closed','46001','46002','obsolete')];
   assert.equal((await recoverHistoricalNotes(old)).rows_recovered,2);
   assert.equal((await recoverHistoricalNotes(old)).rows_recovered,0);
   await replaceTableSnapshot('notas_venta_raw',fields,[row('live','46000',null,'updated'),row('closed','46001','46002'),row('new','46004',null)]);
   const {rows}=await client.query('SELECT nota_de_venta,comentario FROM public.notas_venta_raw ORDER BY 1,2');
   assert.deepEqual(rows.map(r=>r.nota_de_venta),['closed','live','new','old','old']);
   assert.equal(rows.find(r=>r.nota_de_venta==='live').comentario,'updated');
  });
 }finally{await client.query('ROLLBACK');await client.end();}
});
