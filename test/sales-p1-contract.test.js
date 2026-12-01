import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateVentasMonthlyActual } from '../lib/motors/ventas-monthly-actual-v01.js';
import { recognizedSale } from '../lib/ventas/ventasContextUtils.js';
import { describeSales } from '../lib/data-floor/sales/contract.js';

test('SALES monthly engine preserves its certified result contract', () => {
  const result = calculateVentasMonthlyActual({
    cutoff_month: '2026-09',
    monthlySales: [{ month: '2026-09', sales: 42 }],
    validation: { ok: true },
    coverage: { source_rows: 50 },
    warnings: [],
  }, { cutoffMonth: '2026-09', targetMonth: '2026-09' });

  assert.deepEqual(result, {
    engine: 'ventas_monthly_actual_v01',
    version: '0.1',
    status: 'ok',
    inputs: { cutoff_month: '2026-09', target_month: '2026-09' },
    policy: {
      recognition: 'ventas_context_v01 LAST-by-VIN inside cutoff',
      temporal_guard: 'cutoff applied before VIN recognition; evidence after cutoff is excluded',
    },
    actual: { month: '2026-09', sales: 42 },
    coverage: { source_rows: 50 },
    validation: {
      ventas_context_ok: true,
      target_within_cutoff: true,
      cutoff_context_match: true,
      target_month_present: true,
      no_post_cutoff_evidence_used: true,
    },
    warnings: [],
  });
});

test('SALES monthly engine refuses a target beyond the cutoff', async () => {
  const { ventasMonthlyActualV01 } = await import('../lib/motors/ventas-monthly-actual-v01.js');
  await assert.rejects(
    ventasMonthlyActualV01({ target_month: '2026-10', cutoff_month: '2026-09' }),
    /target_month must be <= cutoff_month/,
  );
});

test('SALES VIN recognition carries the selected row financing entity unchanged', () => {
  const sale = recognizedSale({
    id: 19,
    entidad_financiera: ' FORUM ',
  }, {
    raw: '2026-09-10',
    date: new Date('2026-09-10T00:00:00.000Z'),
  }, 'vin_last_fecha_factura', 'VIN-1');

  assert.equal(sale.source_id, 19);
  assert.equal(sale.vin, 'VIN-1');
  assert.equal(sale.entidad_financiera, ' FORUM ');
});


test('SALES P1 publishes financial entity as a recognized-sale field and dimension',()=>{
  const contract=describeSales();
  assert.ok(contract.fields.includes('financial_entity'));
  assert.ok(contract.dimensions.includes('FINANCIAL_ENTITY'));
  assert.ok(contract.semantic_constraints.some(x=>/FINANCIAL_ENTITY preserves ventas_raw\.entidad_financiera/.test(x)));
});

test('SALES respects current available stock from vehicle XLS, not invoice-only history', async () => {
  const { VENTAS_CONTEXT_SELECT, loadVentasRows } = await import('../lib/ventas/loadVentasRows.js');
  assert.match(VENTAS_CONTEXT_SELECT, /LEFT JOIN\s*\(\s*SELECT DISTINCT upper\(btrim\(stock\.vin_chasis\)\) AS available_vin/);
  for (const clause of [
    "available_stock.available_vin = upper(btrim(ventas_raw.nro_vin_chasis))",
    "btrim(stock.vigente) = '1'",
    "btrim(coalesce(stock.esta_reservado, '')) = '0'",
    "nullif(btrim(stock.numero_factura), '') IS NULL",
    "nullif(btrim(stock.fecha_factura::text), '') IS NULL",
  ]) assert.ok(VENTAS_CONTEXT_SELECT.includes(clause));
  assert.doesNotMatch(VENTAS_CONTEXT_SELECT, /LVAV2AVB8TE322187|78898/);
  const queries=[];
  const sql={query:async (q,params=[]) => {queries.push([q,params]);return [];}};
  await loadVentasRows(sql);
  await loadVentasRows(sql,['LVAV2JVB4TE322929']);
  assert.equal(queries.length,2);
  assert.ok(queries.every(([q])=>q.includes('available_stock.available_vin IS NULL')));
  assert.deepEqual(queries[1][1],[['LVAV2JVB4TE322929']]);
});
