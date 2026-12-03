import { parseFechaFactura } from '../../ventas/parseFechaFactura.js';
import { normalizedVin } from '../../ventas/ventasContextUtils.js';
import { calculateVentasContext } from '../../ventas/buildVentasContext.js';
import { parseCommercialUniverse, scopeRecognizedSalesToCommercialUniverse } from '../../ventas-commercial/buildVentasCommercialContext.js';
import { assembleVentasUniverse } from '../../ventas-universe/buildVentasUniverse.js';
import { enrichSalesAttributes } from './attributes.js';
import { normalizeNetworkCategory } from './network.js';
import { freezeSalesValue } from './capture.js';

// Null-VIN rows have no cross-period LAST dependency. Restrict them only
// for bounded candidate fact sets; retain all VIN history and full-source behavior.
export function scopeNullVinRows(rows, filters) {
  if (!filters?.date_from || !filters?.date_to) return rows;
  return rows.filter(row => {
    if (normalizedVin(row.nro_vin_chasis) != null) return true;
    const parsed = parseFechaFactura(row.fecha_factura);
    if (!parsed || parsed.error) return true; // Existing cutoff validation handles invalid dates.
    const date = parsed.date.toISOString().slice(0, 10);
    return date >= filters.date_from && date <= filters.date_to;
  });
}

// Independent recognition/certification boundary on privately captured inputs.
// All recognition, scope, universe and enrichment authorities remain unchanged.
// This focal result never projects or replaces the historical timeline.
export function recognizeSalesPreparation(input,{commercial_universe='COMPANY',cutoff_date=null,cutoff_month=null,sales_source='AUTO',diagnostic_timings=null,partial_source_filters=null}={}){
  if (!['AUTO','SALES'].includes(sales_source)) throw new Error('INVALID_SALES_SOURCE');
  const universe=parseCommercialUniverse(commercial_universe);
  let started=performance.now();
  const mark=name=>{if(diagnostic_timings)diagnostic_timings[name]=Math.round(performance.now()-started);started=performance.now();};
  const context=calculateVentasContext(scopeNullVinRows(input.rows, partial_source_filters),{cutoffDate:cutoff_date,cutoffMonth:cutoff_month});
  mark('recognition_ms');
  const commercial=scopeRecognizedSalesToCommercialUniverse({
    recognizedSales:context.recognizedSales,commercialMap:input.commercialMap,
    historicalSalesChannelMap:input.historicalSalesChannelMap,dealerBuyerMap:input.dealerBuyerMap,universe,
  });
  mark('commercial_ms');
  const u=assembleVentasUniverse({...commercial,source_context:{
    motor:'ventas_context_v01',cutoff_date,cutoff_month,version:context.version,
    effective_cutoff_date:context.cutoff_date,effective_cutoff_month:context.cutoff_month,
    coverage:context.coverage,validation:context.validation,warnings:context.warnings,policy:context.policy,
  }},input.resources);
  mark('universe_enrichment_ms');
  const base=freezeSalesValue(enrichSalesAttributes(u.analytical_events,input.attributes));
  freezeSalesValue(u);
  mark('attributes_and_freeze_ms');
  return Object.freeze({u,base,commercial_universe:universe,cutoff_date,cutoff_month,
    effective_cutoff_date:context.effective_cutoff_date,
    network(row){return normalizeNetworkCategory(input.networkCategories.get(String(row.source_id)));},
  });
}
