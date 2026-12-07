import { azureQueryWithTimeout } from '../../azure-postgres.js';
import { validDate } from '../../longitudinal/common.js';
import { DATA_SOURCE, CERTIFIER_VERSION, MEASURES, DIMENSIONS, DIMENSION_LABEL_REPAIRS, lineage } from './contract.js';
import { normalizedFilters, where, FORUM_FROM, NETWORK_SQL, DEALER_GROUP_SQL, fromForDealerIdentity, fromForStoreIdentity, fromForSellerIdentity, STORE_IDENTITY_JOIN, SELLER_IDENTITY_JOIN } from './query.js';
import { norm, iso, bounds } from './values.js';
import { observeForumOperationSnapshot } from './snapshot.js';

// Avoid the measured 191M-comparison nested-loop plan only for plain
// FORUM funnel view observations; keep other joins and SQL unchanged.
function queryDb(sql, params = [], timeoutMs = 120000) {
  const disableNestloop = sql.includes('forum_funnel_universe_v01')
    && !sql.includes('LEFT JOIN LATERAL');
  return azureQueryWithTimeout(sql, params, timeoutMs, { disableNestloop });
}

// Event bounds are shared by totals and groupings; snapshot measures stay separate.
function eventBounds(input){
  const {date_from,date_to,period,period_from,period_to,cutoff}=input;
  if(date_from!=null||date_to!=null){
    if(period!=null||period_from!=null||period_to!=null||cutoff!=null||
      !validDate(date_from)||!validDate(date_to)||date_from>date_to)
      throw new Error('INVALID_FORUM_DATE_RANGE');
    return {from:date_from,to:date_to,fromPeriod:date_from.slice(0,7),toPeriod:date_to.slice(0,7)};
  }
  const fromPeriod=period_from||period,toPeriod=period_to||period;
  if(!fromPeriod||!toPeriod)throw new Error('FORUM_PERIOD_REQUIRED');
  const fb=bounds(fromPeriod),tb=bounds(toPeriod),from=fb.from,to=cutoff?iso(cutoff):tb.to;
  if(fromPeriod>toPeriod||to<from||to>tb.to)throw new Error('INVALID_FORUM_CUTOFF');
  return {from,to,fromPeriod,toPeriod};
}
// Reuse the exact dimensional event rules for individual and batched observations.
function dimensionalEvent(measure,lo,hi){
  let expr,rule,eventPredicate,status='DATED_EVENT';
  if(measure==='QUOTATIONS'){eventPredicate='fecha_cotizacion BETWEEN '+lo+' AND '+hi;rule='ALL_COTIZACION_RECORDS';}
  else if(measure==='APPLICATIONS'){expr="CASE WHEN fecha_cotizacion BETWEEN "+lo+" AND "+hi+" AND upper(btrim(estado_actual)) <> 'COTIZACION' THEN 1 ELSE 0 END";rule='TIPO_PROCESO_NOT_COTIZACION';}
  else if(measure==='CURSES'){eventPredicate='has_curse_evidence AND fecha_curse BETWEEN '+lo+' AND '+hi;rule='CURSE_OPERATION_BY_FECHA_CURSE';}
  else if(measure==='UFIS'){expr='CASE WHEN has_curse_evidence AND fecha_curse BETWEEN '+lo+' AND '+hi+' THEN ufi_curse ELSE 0 END';rule='CURSE_VEHICLE_UNITS_BY_FECHA_CURSE';}
  else if(measure==='COHORT_CONVERTED'){expr='CASE WHEN fecha_cotizacion BETWEEN '+lo+' AND '+hi+' AND has_curse_evidence THEN 1 ELSE 0 END';rule='QUOTATION_COHORT_HAS_CERTIFIED_CURSE';status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';}
  else if(measure==='COHORT_APPROVED'){expr="CASE WHEN fecha_cotizacion BETWEEN "+lo+" AND "+hi+" AND NOT has_curse_evidence AND upper(btrim(estado_actual))='APROBADA' THEN 1 ELSE 0 END";rule='QUOTATION_COHORT_APPROVED_NOT_CURSED';status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';}
  else if(measure==='COHORT_EXPIRED'){expr="CASE WHEN fecha_cotizacion BETWEEN "+lo+" AND "+hi+" AND NOT has_curse_evidence AND upper(btrim(estado_actual))='SOLICITUD CADUCADA' THEN 1 ELSE 0 END";rule='QUOTATION_COHORT_EXPIRED_NOT_CURSED';status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';}
  else {expr="CASE WHEN fecha_cotizacion BETWEEN "+lo+" AND "+hi+" AND NOT has_curse_evidence AND upper(btrim(estado_actual))='RECHAZADA' THEN 1 ELSE 0 END";rule='QUOTATION_COHORT_REJECTED_NOT_CURSED';status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';}
  return {expr,rule,eventPredicate,status};
}

function dimensionalIdentity(dimension,f){
  const column=DIMENSIONS[dimension];
  if(!column)throw new Error('UNSUPPORTED_FORUM_DIMENSION: '+dimension);
  if(dimension==='STORE'){
    const label="coalesce(forum_store.nombre_canonico,nullif(btrim(sucursal::text),''),'UNRESOLVED')";
    const id="coalesce(forum_store.sucursal_id::text,'UNRESOLVED:'||coalesce(nullif(btrim(sucursal::text),''),'EMPTY'))";
    return {id,label,source:fromForStoreIdentity(),identity:'store_v01',hasId:true};
  }
  if(dimension==='SELLER'){
    const label="coalesce(forum_seller.nombre_canonico,nullif(btrim(vendedor::text),''),'UNRESOLVED')";
    const id="coalesce(forum_seller.persona_id::text,'UNRESOLVED:'||coalesce(nullif(btrim(vendedor::text),''),'EMPTY'))";
    return {id,label,source:fromForSellerIdentity(),identity:'personas_master',hasId:true};
  }
  const label=dimension==='BRAND'?"coalesce(forum_brand.nombre_canonico,'UNRESOLVED')":dimension==='COMMERCIAL_OUTCOME'?"CASE WHEN has_curse_evidence THEN 'CONVERTED' ELSE 'NOT_CONVERTED' END":dimension==='NETWORK'?NETWORK_SQL:dimension==='DISTRIBUTOR'?DEALER_GROUP_SQL:"coalesce(nullif(btrim("+column+"::text),''),'UNRESOLVED')";
  const source=dimension==='DISTRIBUTOR'?fromForDealerIdentity():f.brand_id==null&&dimension!=='BRAND'?'forum_funnel_universe_v01':FORUM_FROM;
  return {id:label,label,source,identity:dimension==='BRAND'?'brand_v01':dimension==='DISTRIBUTOR'?'dealer_group_v01':'FORUM_SOURCE_LABEL',hasId:false};
}

function dimensionalEvidence(rows,{dimension,measure,f,from,to,fromPeriod,toPeriod,identity,rule,status}){
  const repairs=DIMENSION_LABEL_REPAIRS[dimension]||{};
  let members;
  if(identity.hasId){
    members=rows.map(r=>({member_id:String(r.member_id),member_label:repairs[r.member_label]||r.member_label,value:Number(r.value||0)}));
  }else{
    const merged=new Map();
    for(const r of rows){const label=repairs[r.member_label]||r.member_label;merged.set(label,(merged.get(label)||0)+Number(r.value||0));}
    members=[...merged.entries()].map(([member_label,value])=>({member_id:member_label,member_label,value}));
  }
  members.sort((a,b)=>b.value-a.value||a.member_label.localeCompare(b.member_label));
  const total=members.reduce((s,r)=>s+r.value,0);
  const unresolved=identity.hasId?members.filter(r=>r.member_id.startsWith('UNRESOLVED:')).reduce((s,r)=>s+r.value,0):members.find(r=>r.member_id==='UNRESOLVED')?.value||0;
  return {evidence_id:'FORUM:'+measure+':'+dimension+':'+fromPeriod+':'+toPeriod+':'+to+':'+Date.now(),evidence_contract:'P1_DIMENSIONAL_QUANTITATIVE_DATASET',evidence_version:CERTIFIER_VERSION,authority:'P1_CERTIFIED',status:'COMPLETE',source:DATA_SOURCE,operation:'OBSERVE',grain:'FORUM_OPERATION',measure:{id:measure,unit:measure==='UFIS'?'VEHICLE_UNIT':'OPERATION'},universe:f,dimensions:{group_by:dimension},temporal:{cohort_basis:measure.startsWith('COHORT_')?'QUOTATION_DATE':null,period_from:fromPeriod,period_to:toPeriod,from,to,period_status:status},coverage:{complete:true,total_value:total,dimension_unresolved_value:unresolved},payload:{dimension:{id:dimension,identity_contract:identity.identity,identity_version:'0.1',unresolved_member_policy:'EXPLICIT_UNRESOLVED_MEMBER'},members,rule},lineage:lineage()};
}

async function observeDimensionalForum(input,measure){
  const dimension=norm(input.dimension);
  const {from,to,fromPeriod,toPeriod}=eventBounds(input);
  const f=normalizedFilters({filters:input.filters||{}}),w=where(f),p=[...w.params];
  const identity=dimensionalIdentity(dimension,f);
  p.push(from,to);const lo='$'+(p.length-1)+'::date',hi='$'+p.length+'::date';
  const {expr,eventPredicate,rule,status}=dimensionalEvent(measure,lo,hi);
  const filterSql=eventPredicate?(w.sql?w.sql+' AND ':'WHERE ')+eventPredicate:w.sql;
  const value=eventPredicate?'1':expr;
  const select=identity.hasId?identity.id+' member_id, '+identity.label+' member_label':identity.label+' member_label';
  const sql='SELECT '+select+', coalesce(sum('+value+'),0)::bigint value FROM '+identity.source+' '+filterSql+' GROUP BY '+(identity.hasId?'1,2':'1')+' HAVING coalesce(sum('+value+'),0)>0 ORDER BY value DESC,member_label';
  const rows=await queryDb(sql,p);
  return dimensionalEvidence(rows,{dimension,measure,f,from,to,fromPeriod,toPeriod,identity,rule,status});
}

// Internal P1 batch: one materialized identity slice per dimension, all
// requested dated measures and monthly cutoffs in the same grouped query.
// No snapshot-stock measures, new business rules, or changes to public tools.
// The loader can import this function directly; MCP integration is separate.
export async function observeForumMany({periods,measures,dimensions,filters={}}={},execute=queryDb){
  const started=Date.now();
  if(!Array.isArray(periods)||!periods.length||!Array.isArray(measures)||!measures.length||!Array.isArray(dimensions)||!dimensions.length)
    throw new Error('FORUM_BATCH_SCOPE_REQUIRED');
  const normalizedMeasures=measures.map(norm),normalizedDimensions=dimensions.map(norm);
  if(normalizedMeasures.some(m=>!MEASURES.includes(m)||m==='PRECURSE'||m==='OPERATION_STATES'))
    throw new Error('FORUM_BATCH_REQUIRES_DATED_MEASURES');
  if(new Set(normalizedMeasures).size!==normalizedMeasures.length||new Set(normalizedDimensions).size!==normalizedDimensions.length)
    throw new Error('FORUM_BATCH_DUPLICATE_OPERATION');
  const scopes=periods.map(({period,cutoff})=>{
    if(!validDate(period+'-01')||(cutoff!=null&&!validDate(cutoff)))throw new Error('INVALID_FORUM_BATCH_DATE');
    const {from,to}=eventBounds({period,cutoff});
    return {period,from_date:from,to_date:to};
  });
  if(new Set(scopes.map(s=>s.period)).size!==scopes.length)throw new Error('FORUM_BATCH_DUPLICATE_PERIOD');
  const f=normalizedFilters({filters}),w=where(f);
  const identities=normalizedDimensions.map(dimension=>({dimension,...dimensionalIdentity(dimension,f)}));
  const events=normalizedMeasures.map(measure=>({measure,...dimensionalEvent(measure,'scope.from_date','scope.to_date')}));
  const evidenceByKey=new Map();
  for(const identity of identities){
    const {dimension}=identity,p=[...w.params,JSON.stringify(scopes)];
    const sums=events.map(({expr,eventPredicate},i)=>'coalesce(sum('+(eventPredicate?'CASE WHEN '+eventPredicate+' THEN 1 ELSE 0 END':expr)+'),0)::bigint AS value_'+i);
    const sql=`WITH source AS MATERIALIZED (
      SELECT fecha_cotizacion,fecha_curse,has_curse_evidence,estado_actual,ufi_curse,
        ${identity.id} AS member_id,${identity.label} AS member_label
      FROM ${identity.source} ${w.sql}
    )
    SELECT scope.period,member_id,member_label,${sums.join(',')}
    FROM source
    JOIN jsonb_to_recordset($${p.length}::jsonb) AS scope(period text,from_date date,to_date date)
      ON fecha_cotizacion BETWEEN scope.from_date AND scope.to_date
      OR (has_curse_evidence AND fecha_curse BETWEEN scope.from_date AND scope.to_date)
    GROUP BY scope.period,member_id,member_label`;
    const rows=await execute(sql,p);
    const byPeriod=new Map(scopes.map(s=>[s.period,[]]));
    for(const row of rows){
      if(!byPeriod.has(row.period))throw new Error('FORUM_BATCH_UNEXPECTED_PERIOD');
      byPeriod.get(row.period).push(row);
    }
    for(const scope of scopes)for(const [i,event] of events.entries()){
      // Identical HAVING semantics to single observations: discard nonpositive
      // raw member groups before merging repaired labels.
      const members=byPeriod.get(scope.period).filter(r=>Number(r['value_'+i])>0).map(r=>({member_id:r.member_id,member_label:r.member_label,value:r['value_'+i]}));
      const evidence=dimensionalEvidence(members,{dimension,measure:event.measure,f,from:scope.from_date,to:scope.to_date,fromPeriod:scope.period,toPeriod:scope.period,identity,rule:event.rule,status:event.status});
      evidenceByKey.set(scope.period+':'+event.measure+':'+dimension,evidence);
    }
  }
  const results=scopes.flatMap(({period})=>normalizedMeasures.flatMap(measure=>normalizedDimensions.map(dimension=>({operation:{period,measure,dimension},evidence:evidenceByKey.get(period+':'+measure+':'+dimension)}))));
  return {source:DATA_SOURCE,results,execution:{query_count:identities.length,elapsed_ms:Date.now()-started}};
}
async function openMonth(){const [r={}]=await queryDb('SELECT max(last_snapshot_date)::text d FROM forum_funnel_universe_v01');const d=iso(r.d);return d?d.slice(0,7):null;}
async function observePrecurseSnapshot(input={}){
  const shape=input.evidence_shape||'QUANTITATIVE_OBSERVATION';
  if(!['QUANTITATIVE_OBSERVATION','DIMENSIONAL_QUANTITATIVE_DATASET'].includes(shape))throw new Error('PRECURSE_REQUIRES_LATEST_SNAPSHOT_SHAPE');
  if(input.period||input.period_from||input.period_to)throw new Error('PRECURSE_IS_SNAPSHOT_STOCK_NOT_PERIOD_EVENT');
  const dimension=norm(input.dimension),supported=['BRAND','STORE','SELLER'];
  const requestedFilters=input.filters||{};
  const bundleFilterKeys=new Set(['operation_number','stage','network','status','distributor','store','seller','executive','model','version','rut']);
  const canBundle=Object.keys(requestedFilters).every(key=>bundleFilterKeys.has(key))&&
    (shape==='QUANTITATIVE_OBSERVATION'||['STORE','SELLER'].includes(dimension));
  if(canBundle){
    const bundle=await observePrecurseSnapshotBundle({cutoff:input.cutoff,filters:requestedFilters});
    return shape==='DIMENSIONAL_QUANTITATIVE_DATASET'?bundle.dimensions[dimension]:bundle.company;
  }
  if(shape==='DIMENSIONAL_QUANTITATIVE_DATASET'&&!dimension)throw new Error('PRECURSE_DIMENSION_REQUIRED');
  if(shape==='DIMENSIONAL_QUANTITATIVE_DATASET'&&!supported.includes(dimension))throw new Error('PRECURSE_UNSUPPORTED_DIMENSION: '+dimension);
  if(shape!=='DIMENSIONAL_QUANTITATIVE_DATASET'&&dimension)throw new Error('PRECURSE_DIMENSION_REQUIRES_DIMENSIONAL_SHAPE');

  const [latest={}]=await queryDb('SELECT max(last_snapshot_date)::text snapshot_date FROM forum_funnel_universe_v01');
  const snapshotDate=iso(latest.snapshot_date);
  if(!snapshotDate)throw new Error('PRECURSE_SNAPSHOT_NOT_AVAILABLE');
  const requestedCutoff=input.cutoff?iso(input.cutoff):null;
  if(requestedCutoff&&requestedCutoff!==snapshotDate)throw new Error('PRECURSE_REQUIRES_LATEST_AVAILABLE_SNAPSHOT: '+snapshotDate);

  const f=normalizedFilters({filters:input.filters||{}}),w=where(f);
  const temporal={snapshot_date:snapshotDate,cutoff:snapshotDate,observation_semantics:'LATEST_AVAILABLE_CERTIFIED_SNAPSHOT'};
  const dimensions=shape==='DIMENSIONAL_QUANTITATIVE_DATASET'?{group_by:dimension}:{};
  const common={evidence_version:CERTIFIER_VERSION,authority:'P1_CERTIFIED',status:'COMPLETE',source:DATA_SOURCE,operation:'OBSERVE',grain:'FORUM_OPERATION',measure:{id:'PRECURSE',unit:'OPERATION'},universe:f,dimensions,temporal,coverage:{complete:true},lineage:{...lineage(),precurse_snapshot_source:'forum_funnel_universe_v01',precurse_snapshot_date:snapshotDate}};

  if(shape==='DIMENSIONAL_QUANTITATIVE_DATASET'){
    let sourceFrom,idExpr,labelExpr,identityContract,identityVersion;
    if(dimension==='BRAND'){
      sourceFrom=FORUM_FROM; idExpr="coalesce(forum_product.brand_id::text,'UNRESOLVED')";
      labelExpr="coalesce(forum_brand.nombre_canonico,'No resuelto')"; identityContract='brand_v01';
    }else if(dimension==='STORE'){
      sourceFrom=fromForStoreIdentity();
      idExpr="coalesce(forum_store.sucursal_id::text,'UNRESOLVED:'||coalesce(nullif(btrim(sucursal::text),''),'EMPTY'))";
      labelExpr="coalesce(forum_store.nombre_canonico,nullif(btrim(sucursal::text),''),'UNRESOLVED')"; identityContract='store_v01';
    }else{
      sourceFrom=fromForSellerIdentity();
      idExpr="coalesce(forum_seller.persona_id::text,'UNRESOLVED:'||coalesce(nullif(btrim(vendedor::text),''),'EMPTY'))";
      labelExpr="coalesce(forum_seller.nombre_canonico,nullif(btrim(vendedor::text),''),'UNRESOLVED')"; identityContract='personas_master'; identityVersion='0.1';
    }
    const rows=await queryDb("SELECT "+idExpr+" member_id, "+labelExpr+" member_label, count(*) FILTER (WHERE etapa_certificada='PRECURSE')::bigint value FROM "+sourceFrom+" "+w.sql+" GROUP BY 1,2 HAVING count(*) FILTER (WHERE etapa_certificada='PRECURSE')>0 ORDER BY value DESC,member_label",w.params);
    const repairs=DIMENSION_LABEL_REPAIRS[dimension]||{};
    const members=rows.map(r=>({member_id:String(r.member_id),member_label:repairs[r.member_label]||r.member_label,value:Number(r.value||0)}));
    const total=members.reduce((sum,row)=>sum+row.value,0);
    const unresolved=members.filter(row=>row.member_id==='UNRESOLVED'||row.member_id.startsWith('UNRESOLVED:')).reduce((sum,row)=>sum+row.value,0);
    return {evidence_id:'FORUM:PRECURSE:'+dimension+':'+snapshotDate+':'+Date.now(),evidence_contract:'P1_DIMENSIONAL_QUANTITATIVE_DATASET',...common,coverage:{complete:true,total_value:total,dimension_unresolved_value:unresolved},payload:{dimension:{id:dimension,identity_contract:identityContract,...(identityVersion?{identity_version:identityVersion}:{}),unresolved_member_policy:'EXPLICIT_UNRESOLVED_MEMBER'},members,rule:'CERTIFIED_PRECURSE_STAGE_NO_CERTIFIED_CURSE'}};
  }

  const [result={}]=await queryDb("SELECT count(*) FILTER (WHERE etapa_certificada='PRECURSE')::bigint value FROM "+FORUM_FROM+" "+w.sql,w.params);
  return {evidence_id:'FORUM:PRECURSE:'+snapshotDate+':'+Date.now(),evidence_contract:'P1_FACTUAL_OBSERVATION',...common,dimensions:{},payload:{value:Number(result.value||0),rule:'CERTIFIED_PRECURSE_STAGE_NO_CERTIFIED_CURSE'}};
}

export async function observePrecurseSnapshotBundle(input={}){
  const started=Date.now();
  const f=normalizedFilters({filters:input.filters||{}});
  if(f.brand_id!=null||f.dealer_group!=null)throw new Error('PRECURSE_BUNDLE_FILTER_UNSUPPORTED');
  const w=where(f);
  const filterSql=w.sql?w.sql.replace(/^WHERE\s+/,'AND '):'';
  const rows=await queryDb(`
    WITH universe AS MATERIALIZED (
      SELECT numero_operacion, etapa_certificada, last_snapshot_date, distribuidor, estado_actual,
        sucursal, vendedor, ejecutivo, modelo_vehiculo, version_vehiculo, rut
      FROM forum_funnel_universe_v01
    ),
    snapshot_info AS MATERIALIZED (
      SELECT max(last_snapshot_date)::text AS snapshot_date FROM universe
    ),
    precurse AS MATERIALIZED (
      SELECT numero_operacion, last_snapshot_date, distribuidor, estado_actual,
        sucursal, vendedor, ejecutivo, modelo_vehiculo, version_vehiculo, rut
      FROM universe
      WHERE etapa_certificada='PRECURSE' ${filterSql}
    ),
    identities AS MATERIALIZED (
      SELECT p.numero_operacion, p.last_snapshot_date,
        coalesce(forum_store.sucursal_id::text,
          'UNRESOLVED:'||coalesce(nullif(btrim(p.sucursal::text),''),'EMPTY')) AS store_member_id,
        coalesce(forum_store.nombre_canonico,
          nullif(btrim(p.sucursal::text),''),'UNRESOLVED') AS store_member_label,
        coalesce(forum_seller.persona_id::text,
          'UNRESOLVED:'||coalesce(nullif(btrim(p.vendedor::text),''),'EMPTY')) AS seller_member_id,
        coalesce(forum_seller.nombre_canonico,
          nullif(btrim(p.vendedor::text),''),'UNRESOLVED') AS seller_member_label
      FROM precurse p
      ${STORE_IDENTITY_JOIN}
      ${SELLER_IDENTITY_JOIN}
    )
    SELECT CASE
        WHEN GROUPING(store_member_id)=1 AND GROUPING(seller_member_id)=1 THEN 'COMPANY'
        WHEN GROUPING(store_member_id)=0 AND GROUPING(seller_member_id)=1 THEN 'STORE'
        WHEN GROUPING(store_member_id)=1 AND GROUPING(seller_member_id)=0 THEN 'SELLER'
        ELSE 'STORE_SELLER'
      END AS level,
      CASE WHEN GROUPING(store_member_id)=1 THEN NULL ELSE store_member_id END AS store_member_id,
      CASE WHEN GROUPING(store_member_id)=1 THEN NULL ELSE store_member_label END AS store_member_label,
      CASE WHEN GROUPING(seller_member_id)=1 THEN NULL ELSE seller_member_id END AS seller_member_id,
      CASE WHEN GROUPING(seller_member_id)=1 THEN NULL ELSE seller_member_label END AS seller_member_label,
      (SELECT snapshot_date FROM snapshot_info) AS snapshot_date,
      count(*)::bigint AS value
    FROM identities
    GROUP BY GROUPING SETS (
      (),
      (store_member_id,store_member_label),
      (seller_member_id,seller_member_label),
      (store_member_id,store_member_label,seller_member_id,seller_member_label)
    )
  `,w.params);
  const snapshotDate=iso(rows[0]?.snapshot_date);
  if(!snapshotDate)throw new Error('PRECURSE_SNAPSHOT_NOT_AVAILABLE');
  const requestedCutoff=input.cutoff?iso(input.cutoff):null;
  if(requestedCutoff&&requestedCutoff!==snapshotDate)throw new Error('PRECURSE_REQUIRES_LATEST_AVAILABLE_SNAPSHOT: '+snapshotDate);

  const evidenceTime=Date.now();
  const temporal={snapshot_date:snapshotDate,cutoff:snapshotDate,observation_semantics:'LATEST_AVAILABLE_CERTIFIED_SNAPSHOT'};
  const common={evidence_version:CERTIFIER_VERSION,authority:'P1_CERTIFIED',status:'COMPLETE',source:DATA_SOURCE,operation:'OBSERVE',grain:'FORUM_OPERATION',measure:{id:'PRECURSE',unit:'OPERATION'},universe:f,temporal,coverage:{complete:true},lineage:{...lineage(),precurse_snapshot_source:'forum_funnel_universe_v01',precurse_snapshot_date:snapshotDate}};
  const valueOf=(level)=>Number(rows.find(row=>row.level===level)?.value||0);
  const dimensionMembers=(level,idKey,labelKey,dimension)=>{
    const repairs=DIMENSION_LABEL_REPAIRS[dimension]||{};
    return rows.filter(row=>row.level===level).map(row=>({
      member_id:String(row[idKey]),
      member_label:repairs[row[labelKey]]||row[labelKey],
      value:Number(row.value||0),
    })).sort((a,b)=>b.value-a.value||a.member_label.localeCompare(b.member_label));
  };
  const company={
    evidence_id:'FORUM:PRECURSE:'+snapshotDate+':'+evidenceTime,
    evidence_contract:'P1_FACTUAL_OBSERVATION',
    ...common,
    dimensions:{},
    payload:{value:valueOf('COMPANY'),rule:'CERTIFIED_PRECURSE_STAGE_NO_CERTIFIED_CURSE'},
  };
  const stores=dimensionMembers('STORE','store_member_id','store_member_label','STORE');
  const sellers=dimensionMembers('SELLER','seller_member_id','seller_member_label','SELLER');
  const makeDimension=(dimension,members,identityContract,identityVersion)=>{
    const total=members.reduce((sum,row)=>sum+row.value,0);
    const unresolved=members.filter(row=>row.member_id==='UNRESOLVED'||row.member_id.startsWith('UNRESOLVED:')).reduce((sum,row)=>sum+row.value,0);
    return {
      evidence_id:'FORUM:PRECURSE:'+dimension+':'+snapshotDate+':'+evidenceTime,
      evidence_contract:'P1_DIMENSIONAL_QUANTITATIVE_DATASET',
      ...common,
      dimensions:{group_by:dimension},
      coverage:{complete:true,total_value:total,dimension_unresolved_value:unresolved},
      payload:{dimension:{id:dimension,identity_contract:identityContract,...(identityVersion?{identity_version:identityVersion}:{}),unresolved_member_policy:'EXPLICIT_UNRESOLVED_MEMBER'},members,rule:'CERTIFIED_PRECURSE_STAGE_NO_CERTIFIED_CURSE'},
    };
  };
  const sellersByStore=new Map();
  for(const row of rows.filter(row=>row.level==='STORE_SELLER')){
    const storeId=String(row.store_member_id);
    if(storeId==='UNRESOLVED'||storeId.startsWith('UNRESOLVED:'))continue;
    if(!sellersByStore.has(storeId)){
      const store=stores.find(member=>member.member_id===storeId);
      sellersByStore.set(storeId,{store_label:store?.member_label||row.store_member_label,value:store?.value||0,members:[]});
    }
    sellersByStore.get(storeId).members.push({
      member_id:String(row.seller_member_id),
      member_label:row.seller_member_label,
      value:Number(row.value||0),
    });
  }
  for(const value of sellersByStore.values()){
    value.members.sort((a,b)=>b.value-a.value||a.member_label.localeCompare(b.member_label));
    if(value.members.reduce((sum,row)=>sum+row.value,0)!==value.value)throw new Error('PRECURSE_SELLER_STORE_RECONCILIATION_FAILED');
  }
  const storeEvidence=makeDimension('STORE',stores,'store_v01');
  const sellerEvidence=makeDimension('SELLER',sellers,'personas_master','0.1');
  if(storeEvidence.coverage.total_value!==company.payload.value)throw new Error('PRECURSE_STORE_RECONCILIATION_FAILED');
  if(sellerEvidence.coverage.total_value!==company.payload.value)throw new Error('PRECURSE_SELLER_RECONCILIATION_FAILED');
  return {
    company,
    dimensions:{STORE:storeEvidence,SELLER:sellerEvidence},
    sellers_by_store:Object.fromEntries(sellersByStore),
    execution:{query_count:1,elapsed_ms:Date.now()-started},
  };
}

export async function resolveForumObservation(request) {
  const {measure: identifier, time = {}, filters = {}, group_by = []} = request ?? {};
  if (typeof identifier !== 'string' || !identifier.trim()) throw new Error('FORUM_MEASURE_REQUIRED');
  if (Object.keys(request).some(key => !['measure', 'time', 'filters', 'group_by'].includes(key))) {
    throw new Error('UNSUPPORTED_FORUM_DECLARATIVE_FIELD');
  }
  if (!time || typeof time !== 'object' || Array.isArray(time) ||
      Object.keys(time).some(key => !['period', 'cutoff', 'from_period', 'to_period', 'snapshot_date', 'bucket'].includes(key))) {
    throw new Error('UNSUPPORTED_FORUM_DECLARATIVE_TIME');
  }
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw new Error('INVALID_FORUM_FILTERS');
  if (!Array.isArray(group_by) || group_by.length > 1 ||
      group_by.some(dimension => typeof dimension !== 'string' || !dimension.trim())) {
    throw new Error('UNSUPPORTED_FORUM_DECLARATIVE_GROUP_BY');
  }

  const qualifiedMeasure = norm(identifier);
  const prefix = DATA_SOURCE + '.';
  const measure = qualifiedMeasure.startsWith(prefix) ? qualifiedMeasure.slice(prefix.length) : qualifiedMeasure;
  const {period, cutoff, from_period, to_period, snapshot_date, bucket} = time;
  if ([period, from_period, to_period].some(value => value != null && !validDate(value + '-01'))) {
    throw new Error('INVALID_FORUM_PERIOD');
  }
  if ([cutoff, snapshot_date].some(value => value != null && !validDate(value))) {
    throw new Error('INVALID_FORUM_DECLARATIVE_DATE');
  }
  const [dimension] = group_by;
  const hasRange = from_period != null || to_period != null;
  if (hasRange && (period != null || from_period == null || to_period == null || from_period > to_period)) {
    throw new Error('UNSUPPORTED_FORUM_DECLARATIVE_RANGE');
  }
  if (snapshot_date != null && (cutoff != null || !['PRECURSE', 'OPERATION_STATES'].includes(measure))) {
    throw new Error('UNSUPPORTED_FORUM_DECLARATIVE_SNAPSHOT');
  }
  if (measure === 'OPERATION_STATES' && (period != null || hasRange || dimension)) {
    throw new Error('UNSUPPORTED_FORUM_DECLARATIVE_SNAPSHOT');
  }
  const {date_from,date_to,...eventFilters}=filters;
  const hasDates=date_from!=null||date_to!=null;
  if(hasDates && (Object.keys(time).length || !validDate(date_from)||!validDate(date_to)||date_from>date_to||
    ['PRECURSE','OPERATION_STATES'].includes(measure))) throw new Error('INVALID_FORUM_DATE_RANGE');
  if(bucket!=null){
    if(bucket!=='DAY'||!hasRange||cutoff!=null||snapshot_date!=null||dimension||hasDates||!['QUOTATIONS','CURSES','UFIS'].includes(measure))throw new Error('UNSUPPORTED_FORUM_DAILY_SERIES');
    return observeForumEvidence({measure,filters:eventFilters,evidence_shape:'DAILY_OBSERVATION_SERIES',period_from:from_period,period_to:to_period});
  }
  const evidence_shape = measure === 'OPERATION_STATES' ? 'OPERATION_STATE_SNAPSHOT' :
    dimension ? 'DIMENSIONAL_QUANTITATIVE_DATASET' : 'QUANTITATIVE_OBSERVATION';
  return observeForumEvidence({measure, filters:eventFilters, dimension, evidence_shape,
    period, period_from:from_period, period_to:to_period, cutoff:snapshot_date ?? cutoff,
    ...(hasDates?{date_from,date_to}:{})});
}

// Dated event series only; consolidated states are not historical snapshots.
async function observeDailyForumSeries(input,measure,execute=queryDb){
  if(!['QUOTATIONS','CURSES','UFIS'].includes(measure))throw new Error('FORUM_DAILY_SERIES_REQUIRES_DATED_EVENTS');
  const {from,to}=eventBounds(input);
  const count=Math.round((Date.parse(to)-Date.parse(from))/86400000)+1;
  if(count<1||count>366)throw new Error('DAILY_SERIES_RANGE_TOO_LARGE');
  const f=normalizedFilters({filters:input.filters||{}}),w=where(f),p=[...w.params,from,to];
  const lo='
  const measure=norm(input.measure);
  if(!MEASURES.includes(measure))throw new Error('UNSUPPORTED_FORUM_MEASURE: '+measure);
  if(measure==='PRECURSE')return observePrecurseSnapshot(input);
  if(measure==='OPERATION_STATES'){
    if(input.evidence_shape!=='OPERATION_STATE_SNAPSHOT')throw new Error('OPERATION_STATES_REQUIRES_SNAPSHOT_SHAPE');
    return observeForumOperationSnapshot(input);
  }

  const shape=input.evidence_shape||'QUANTITATIVE_OBSERVATION';
  if(shape==='DAILY_OBSERVATION_SERIES')return observeDailyForumSeries(input,measure);
  if(shape==='DIMENSIONAL_QUANTITATIVE_DATASET')return observeDimensionalForum(input,measure);
  if(!['QUANTITATIVE_OBSERVATION','CUMULATIVE_PERIOD_OBSERVATION'].includes(shape))throw new Error('UNSUPPORTED_FORUM_EVIDENCE_SHAPE');
  const {from,to:cutoff,fromPeriod,toPeriod}=eventBounds(input);
  const b={from};

  const f=normalizedFilters({filters:input.filters||{}});
  const w=where(f);
  const p=[...w.params];
  const prefix=w.sql?w.sql+' AND ':'WHERE ';
  const source=f.brand_id==null?'forum_funnel_universe_v01':FORUM_FROM;
  let sql,rule,status='DATED_EVENT';

  if(measure==='QUOTATIONS'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      'fecha_cotizacion BETWEEN $'+(p.length-1)+'::date AND $'+p.length+'::date';
    rule='ALL_COTIZACION_RECORDS';
  }else if(measure==='APPLICATIONS'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      "fecha_cotizacion BETWEEN $"+(p.length-1)+"::date AND $"+p.length+
      "::date AND upper(btrim(estado_actual)) <> 'COTIZACION'";
    rule='TIPO_PROCESO_NOT_COTIZACION';
  }else if(measure==='CURSES'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      'has_curse_evidence AND fecha_curse BETWEEN $'+(p.length-1)+'::date AND $'+p.length+'::date';
    rule='CURSE_OPERATION_BY_FECHA_CURSE';
  }else if(measure==='UFIS'){
    const om=await openMonth();
    const open=toPeriod===om;
    p.push(b.from,cutoff);
    sql='SELECT coalesce(sum(ufi_curse),0)::bigint value FROM '+source+' '+prefix+
      'has_curse_evidence AND fecha_curse BETWEEN $'+(p.length-1)+'::date AND $'+p.length+'::date';
    rule='CURSE_VEHICLE_UNITS_BY_FECHA_CURSE';
    status=open?'OPEN':'CLOSED';
  }else if(measure==='COHORT_CONVERTED'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      'fecha_cotizacion BETWEEN $'+(p.length-1)+'::date AND $'+p.length+'::date AND has_curse_evidence';
    rule='QUOTATION_COHORT_HAS_CERTIFIED_CURSE';
    status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';
  }else if(measure==='COHORT_APPROVED'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      "fecha_cotizacion BETWEEN $"+(p.length-1)+"::date AND $"+p.length+
      "::date AND NOT has_curse_evidence AND upper(btrim(estado_actual))='APROBADA'";
    rule='QUOTATION_COHORT_APPROVED_NOT_CURSED';
    status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';
  }else if(measure==='COHORT_EXPIRED'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      "fecha_cotizacion BETWEEN $"+(p.length-1)+"::date AND $"+p.length+
      "::date AND NOT has_curse_evidence AND upper(btrim(estado_actual))='SOLICITUD CADUCADA'";
    rule='QUOTATION_COHORT_EXPIRED_NOT_CURSED';
    status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';
  }else{
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      "fecha_cotizacion BETWEEN $"+(p.length-1)+"::date AND $"+p.length+
      "::date AND NOT has_curse_evidence AND upper(btrim(estado_actual))='RECHAZADA'";
    rule='QUOTATION_COHORT_REJECTED_NOT_CURSED';
    status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';
  }

  const [r={}]=await queryDb(sql,p);
  const value=Number(r.value||0);
  return {
    evidence_id:'FORUM:'+measure+':'+from+':'+cutoff+':'+Date.now(),
    evidence_contract:'P1_FACTUAL_OBSERVATION',
    evidence_version:CERTIFIER_VERSION,
    authority:'P1_CERTIFIED',
    status:'COMPLETE',
    source:DATA_SOURCE,
    operation:'OBSERVE',
    grain:'FORUM_OPERATION',
    measure:{id:measure,unit:measure==='UFIS'?'VEHICLE_UNIT':'OPERATION'},
    universe:f,
    dimensions:{},
    temporal:{...(input.period?{period:input.period}:{period_from:fromPeriod,period_to:toPeriod}),from:b.from,to:cutoff,period_status:status},
    coverage:{complete:true},
    payload:{value,rule},
    lineage:lineage()
  };
}
+(p.length-1)+'::date',hi='
  const measure=norm(input.measure);
  if(!MEASURES.includes(measure))throw new Error('UNSUPPORTED_FORUM_MEASURE: '+measure);
  if(measure==='PRECURSE')return observePrecurseSnapshot(input);
  if(measure==='OPERATION_STATES'){
    if(input.evidence_shape!=='OPERATION_STATE_SNAPSHOT')throw new Error('OPERATION_STATES_REQUIRES_SNAPSHOT_SHAPE');
    return observeForumOperationSnapshot(input);
  }

  const shape=input.evidence_shape||'QUANTITATIVE_OBSERVATION';
  if(shape==='DIMENSIONAL_QUANTITATIVE_DATASET')return observeDimensionalForum(input,measure);
  if(!['QUANTITATIVE_OBSERVATION','CUMULATIVE_PERIOD_OBSERVATION'].includes(shape))throw new Error('UNSUPPORTED_FORUM_EVIDENCE_SHAPE');
  const {from,to:cutoff,fromPeriod,toPeriod}=eventBounds(input);
  const b={from};

  const f=normalizedFilters({filters:input.filters||{}});
  const w=where(f);
  const p=[...w.params];
  const prefix=w.sql?w.sql+' AND ':'WHERE ';
  const source=f.brand_id==null?'forum_funnel_universe_v01':FORUM_FROM;
  let sql,rule,status='DATED_EVENT';

  if(measure==='QUOTATIONS'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      'fecha_cotizacion BETWEEN $'+(p.length-1)+'::date AND $'+p.length+'::date';
    rule='ALL_COTIZACION_RECORDS';
  }else if(measure==='APPLICATIONS'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      "fecha_cotizacion BETWEEN $"+(p.length-1)+"::date AND $"+p.length+
      "::date AND upper(btrim(estado_actual)) <> 'COTIZACION'";
    rule='TIPO_PROCESO_NOT_COTIZACION';
  }else if(measure==='CURSES'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      'has_curse_evidence AND fecha_curse BETWEEN $'+(p.length-1)+'::date AND $'+p.length+'::date';
    rule='CURSE_OPERATION_BY_FECHA_CURSE';
  }else if(measure==='UFIS'){
    const om=await openMonth();
    const open=toPeriod===om;
    p.push(b.from,cutoff);
    sql='SELECT coalesce(sum(ufi_curse),0)::bigint value FROM '+source+' '+prefix+
      'has_curse_evidence AND fecha_curse BETWEEN $'+(p.length-1)+'::date AND $'+p.length+'::date';
    rule='CURSE_VEHICLE_UNITS_BY_FECHA_CURSE';
    status=open?'OPEN':'CLOSED';
  }else if(measure==='COHORT_CONVERTED'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      'fecha_cotizacion BETWEEN $'+(p.length-1)+'::date AND $'+p.length+'::date AND has_curse_evidence';
    rule='QUOTATION_COHORT_HAS_CERTIFIED_CURSE';
    status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';
  }else if(measure==='COHORT_APPROVED'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      "fecha_cotizacion BETWEEN $"+(p.length-1)+"::date AND $"+p.length+
      "::date AND NOT has_curse_evidence AND upper(btrim(estado_actual))='APROBADA'";
    rule='QUOTATION_COHORT_APPROVED_NOT_CURSED';
    status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';
  }else if(measure==='COHORT_EXPIRED'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      "fecha_cotizacion BETWEEN $"+(p.length-1)+"::date AND $"+p.length+
      "::date AND NOT has_curse_evidence AND upper(btrim(estado_actual))='SOLICITUD CADUCADA'";
    rule='QUOTATION_COHORT_EXPIRED_NOT_CURSED';
    status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';
  }else{
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      "fecha_cotizacion BETWEEN $"+(p.length-1)+"::date AND $"+p.length+
      "::date AND NOT has_curse_evidence AND upper(btrim(estado_actual))='RECHAZADA'";
    rule='QUOTATION_COHORT_REJECTED_NOT_CURSED';
    status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';
  }

  const [r={}]=await queryDb(sql,p);
  const value=Number(r.value||0);
  return {
    evidence_id:'FORUM:'+measure+':'+from+':'+cutoff+':'+Date.now(),
    evidence_contract:'P1_FACTUAL_OBSERVATION',
    evidence_version:CERTIFIER_VERSION,
    authority:'P1_CERTIFIED',
    status:'COMPLETE',
    source:DATA_SOURCE,
    operation:'OBSERVE',
    grain:'FORUM_OPERATION',
    measure:{id:measure,unit:measure==='UFIS'?'VEHICLE_UNIT':'OPERATION'},
    universe:f,
    dimensions:{},
    temporal:{...(input.period?{period:input.period}:{period_from:fromPeriod,period_to:toPeriod}),from:b.from,to:cutoff,period_status:status},
    coverage:{complete:true},
    payload:{value,rule},
    lineage:lineage()
  };
}
+p.length+'::date';
  const {expr,eventPredicate,rule}=dimensionalEvent(measure,lo,hi);
  const day=measure==='QUOTATIONS'?'fecha_cotizacion':'fecha_curse';
  const filterSql=eventPredicate?(w.sql?w.sql+' AND ':'WHERE ')+eventPredicate:w.sql;
  const source=f.brand_id==null?'forum_funnel_universe_v01':FORUM_FROM;
  const sql='WITH daily AS (SELECT '+day+'::date AS day, coalesce(sum('+(eventPredicate?'1':expr)+'),0)::bigint AS value FROM '+source+' '+filterSql+' GROUP BY 1) SELECT calendar.day::date::text AS date,coalesce(daily.value,0)::bigint AS value FROM generate_series('+lo+','+hi+",interval '1 day') AS calendar(day) LEFT JOIN daily ON daily.day=calendar.day::date ORDER BY calendar.day";
  // Reject requests beyond the latest source snapshot rather than invent future zeroes.
  const [coverage]=await execute('SELECT max(last_snapshot_date)::text AS through FROM forum_funnel_universe_v01',[]);
  if(!validDate(coverage?.through)||to>coverage.through)throw new Error('FORUM_DAILY_SERIES_OUTSIDE_SOURCE_COVERAGE');
  const rows=await execute(sql,p);
  if(rows.length!==count)throw new Error('FORUM_DAILY_SERIES_INCOMPLETE');
  const observations=rows.map((r,i)=>{
    const expected=new Date(Date.parse(from)+i*86400000).toISOString().slice(0,10);
    const value=Number(r.value);
    if(r.date!==expected||r.value==null||!Number.isSafeInteger(value)||value<0)throw new Error('FORUM_DAILY_SERIES_INVALID_ROW');
    return {date:expected,value};
  });
  return {evidence_id:'FORUM:'+measure+':DAY:'+from+':'+to+':'+Date.now(),evidence_contract:'p1.daily_observation_series',evidence_version:CERTIFIER_VERSION,authority:'P1_CERTIFIED',status:'COMPLETE',source:DATA_SOURCE,operation:'OBSERVE',grain:'CALENDAR_DAY',measure:{id:measure,unit:measure==='UFIS'?'VEHICLE_UNIT':'OPERATION'},universe:f,dimensions:{},temporal:{date_from:from,date_to:to,ordering:'ASCENDING',date_semantics:day,period_status:'DATED_EVENT'},coverage:{complete:true,requested_days:count,observed_days:observations.length,gaps:[],available_through:coverage.through},payload:{observations,rule},lineage:{...lineage(),historical_mode:'RECONSTRUCTED_DATED_EVENTS_NOT_AS_OF'}};
}

export async function observeForumEvidence(input={}){
  const measure=norm(input.measure);
  if(!MEASURES.includes(measure))throw new Error('UNSUPPORTED_FORUM_MEASURE: '+measure);
  if(measure==='PRECURSE')return observePrecurseSnapshot(input);
  if(measure==='OPERATION_STATES'){
    if(input.evidence_shape!=='OPERATION_STATE_SNAPSHOT')throw new Error('OPERATION_STATES_REQUIRES_SNAPSHOT_SHAPE');
    return observeForumOperationSnapshot(input);
  }

  const shape=input.evidence_shape||'QUANTITATIVE_OBSERVATION';
  if(shape==='DIMENSIONAL_QUANTITATIVE_DATASET')return observeDimensionalForum(input,measure);
  if(!['QUANTITATIVE_OBSERVATION','CUMULATIVE_PERIOD_OBSERVATION'].includes(shape))throw new Error('UNSUPPORTED_FORUM_EVIDENCE_SHAPE');
  const {from,to:cutoff,fromPeriod,toPeriod}=eventBounds(input);
  const b={from};

  const f=normalizedFilters({filters:input.filters||{}});
  const w=where(f);
  const p=[...w.params];
  const prefix=w.sql?w.sql+' AND ':'WHERE ';
  const source=f.brand_id==null?'forum_funnel_universe_v01':FORUM_FROM;
  let sql,rule,status='DATED_EVENT';

  if(measure==='QUOTATIONS'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      'fecha_cotizacion BETWEEN $'+(p.length-1)+'::date AND $'+p.length+'::date';
    rule='ALL_COTIZACION_RECORDS';
  }else if(measure==='APPLICATIONS'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      "fecha_cotizacion BETWEEN $"+(p.length-1)+"::date AND $"+p.length+
      "::date AND upper(btrim(estado_actual)) <> 'COTIZACION'";
    rule='TIPO_PROCESO_NOT_COTIZACION';
  }else if(measure==='CURSES'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      'has_curse_evidence AND fecha_curse BETWEEN $'+(p.length-1)+'::date AND $'+p.length+'::date';
    rule='CURSE_OPERATION_BY_FECHA_CURSE';
  }else if(measure==='UFIS'){
    const om=await openMonth();
    const open=toPeriod===om;
    p.push(b.from,cutoff);
    sql='SELECT coalesce(sum(ufi_curse),0)::bigint value FROM '+source+' '+prefix+
      'has_curse_evidence AND fecha_curse BETWEEN $'+(p.length-1)+'::date AND $'+p.length+'::date';
    rule='CURSE_VEHICLE_UNITS_BY_FECHA_CURSE';
    status=open?'OPEN':'CLOSED';
  }else if(measure==='COHORT_CONVERTED'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      'fecha_cotizacion BETWEEN $'+(p.length-1)+'::date AND $'+p.length+'::date AND has_curse_evidence';
    rule='QUOTATION_COHORT_HAS_CERTIFIED_CURSE';
    status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';
  }else if(measure==='COHORT_APPROVED'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      "fecha_cotizacion BETWEEN $"+(p.length-1)+"::date AND $"+p.length+
      "::date AND NOT has_curse_evidence AND upper(btrim(estado_actual))='APROBADA'";
    rule='QUOTATION_COHORT_APPROVED_NOT_CURSED';
    status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';
  }else if(measure==='COHORT_EXPIRED'){
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      "fecha_cotizacion BETWEEN $"+(p.length-1)+"::date AND $"+p.length+
      "::date AND NOT has_curse_evidence AND upper(btrim(estado_actual))='SOLICITUD CADUCADA'";
    rule='QUOTATION_COHORT_EXPIRED_NOT_CURSED';
    status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';
  }else{
    p.push(b.from,cutoff);
    sql='SELECT count(*)::bigint value FROM '+source+' '+prefix+
      "fecha_cotizacion BETWEEN $"+(p.length-1)+"::date AND $"+p.length+
      "::date AND NOT has_curse_evidence AND upper(btrim(estado_actual))='RECHAZADA'";
    rule='QUOTATION_COHORT_REJECTED_NOT_CURSED';
    status='CURRENT_OUTCOME_OF_QUOTATION_COHORT';
  }

  const [r={}]=await queryDb(sql,p);
  const value=Number(r.value||0);
  return {
    evidence_id:'FORUM:'+measure+':'+from+':'+cutoff+':'+Date.now(),
    evidence_contract:'P1_FACTUAL_OBSERVATION',
    evidence_version:CERTIFIER_VERSION,
    authority:'P1_CERTIFIED',
    status:'COMPLETE',
    source:DATA_SOURCE,
    operation:'OBSERVE',
    grain:'FORUM_OPERATION',
    measure:{id:measure,unit:measure==='UFIS'?'VEHICLE_UNIT':'OPERATION'},
    universe:f,
    dimensions:{},
    temporal:{...(input.period?{period:input.period}:{period_from:fromPeriod,period_to:toPeriod}),from:b.from,to:cutoff,period_status:status},
    coverage:{complete:true},
    payload:{value,rule},
    lineage:lineage()
  };
}
