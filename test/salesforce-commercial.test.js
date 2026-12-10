import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {prepareCommercialSnapshots} from '../scripts/prepare-salesforce-commercial.js';
import {pushCommercialSnapshots} from '../scripts/publish-salesforce-commercial.js';

const stamp='2026-11-30';
function evidence(metric,dimension,value){
  return {authority:'P1_CERTIFIED',measure:{id:metric},coverage:{complete:true},
    evidence_id:'P1-'+metric+'-'+dimension,temporal:{to:stamp},
    payload:{members:[{member_id:dimension==='BRAND'?'FOTON':dimension==='STORE'?'10':'40',
      member_label:'canonical',value}]}};
}
function bundle(network,quantity){
  const detail={};for(const measure of ['QUOTATIONS','APPLICATIONS','CURSES','UFIS'])
    detail[measure]={value:quantity,dimensions:{BRAND:evidence(measure,'BRAND',quantity),
      [network==='OWN_STORES'?'STORE':'DISTRIBUTOR']:evidence(measure,network==='OWN_STORES'?'STORE':'DISTRIBUTOR',quantity)}};
  return {period:'2026-11',network,generation_id:'verified-generation',
    sales_cutoff:stamp,forum_cutoff:stamp,payload:{
      sales_p1:{results:[{operation:{kind:'TOTAL'},evidence:{authority:'P1_CERTIFIED',
        measure:{id:'VIN_SALES'},coverage:{quality:{validation:{valid:true}}},
        payload:{value:quantity},evidence_id:'P1-'+network}}]},
      facts:Array.from({length:quantity},()=>({sale_date:'2026-11-07',quantity:1,brand_id:71,model_id:860,
        brand:'FOTON',model:'Crew',seller_id:3,store_id:network==='OWN_STORES'?10:null,
        dealer_group_id:network==='DEALERS'?40:null,entity_label:'canonical',
        vin:'VIN_MUST_NEVER_BE_DELIVERED',rut:'PII_MUST_NEVER_BE_DELIVERED'})),
      forum_p1:detail
    }};
}
function pool(own=2,dealer=1){
  return {query:async sql=>sql.includes('FROM public.forum_ventas_snapshot_v01')
    ?{rows:[bundle('OWN_STORES',own),bundle('DEALERS',dealer)]}
    :{rows:[{model_id:'860',familia:'Comerciales'}]}};
}
const deps={
  rvm:async()=>({status:'CERTIFIED',total:7,from:'2026-11-24',to:stamp,source_status:'CONSOLIDATED',
    by_brand:[{id:'FOTON',label:'Foton',value:7}]}),
  precurse:async()=>({OWN_STORES:{total:3,snapshot_date:stamp},DEALERS:{total:4,snapshot_date:stamp}})
};
test('certified company snapshots combine both networks and preserve domains',async()=>{
  const prepared=await prepareCommercialSnapshots(pool(),'2026-11',deps);
  assert.equal(prepared.records.length,1);
  const row=prepared.records[0],payload=JSON.parse(row.Payload__c);
  assert.equal(payload.sales.total,3);
  assert.deepEqual(payload.sales.networks.map(x=>x.total),[2,1]); // Canonical network sequence
  assert.equal(payload.sales.cells.reduce((n,c)=>n+c.units,0),3);
  assert.ok(payload.sales.cells.every(c=>c.family==='Comerciales'));
  assert.equal(payload.forum.networks.reduce((n,x)=>n+x.measures.UFIS.total,0),3);
  assert.equal(payload.forum.precurse.networks.OWN_STORES.total,3);
  assert.equal(payload.rvm.total,7);
  assert.doesNotMatch(row.Payload__c,/VIN_MUST_NEVER|PII_MUST_NEVER/);
  assert.equal(row.Generation__c,createHash('sha256').update(row.Payload__c).digest('hex'));
});
test('certifier refuses inconsistent signed sales cells',async()=>{
  const db=pool();
  const original=db.query;
  db.query=async sql=>{
    const result=await original(sql);
    if(sql.includes('forum_ventas_snapshot_v01'))result.rows[0].payload.sales_p1.results[0].evidence.payload.value=99;
    return result;
  };
  await assert.rejects(prepareCommercialSnapshots(db,'2026-11',deps),/GLOBAL_SALES_TOTAL_MISMATCH/);
});
test('publisher upserts atomically, verifies readback and skips identical retries',async()=>{
  const data={records:[]};
  const requests=[];
  const request=async(url,opts)=>{
    requests.push({url,method:opts.method||'GET'});
    if(url.endsWith('/services/oauth2/token'))return Response.json({access_token:'TEST_TOKEN',instance_url:'https://test.salesforce.com/'});
    if(url.includes('/composite/sobjects/')) {
      const body=JSON.parse(opts.body);
      data.records=body.records.map(x=>({...x}));
      return Response.json(body.records.map(()=>({success:true})));
    }
    if(url.includes('/query?q='))return Response.json({done:true,records:data.records});
    throw Error('Unexpected URL');
  };
  const env={SF_INSTANCE_URL:'https://test.salesforce.com/',SF_CLIENT_ID:'test',SF_CLIENT_SECRET:'secret'};
  const records=(await prepareCommercialSnapshots(pool(),'2026-11',deps)).records;
  const first=await pushCommercialSnapshots(records,{env,request});
  assert.equal(first.changed,1);
  const second=await pushCommercialSnapshots(records,{env,request});
  assert.equal(second.changed,0);
  assert.equal(requests.filter(x=>x.method==='PATCH').length,1);
});
test('publisher rejects stale month before changing any state',async()=>{
  const records=(await prepareCommercialSnapshots(pool(),'2026-11',deps)).records;
  const request=async(url)=>{
    if(url.endsWith('/services/oauth2/token'))return Response.json({access_token:'token',instance_url:'https://test.salesforce.com/'});
    return Response.json({done:true,records:[{Period__c:'2026-11',Cutoff__c:'2026-12-01'}]});
  };
  const env={SF_INSTANCE_URL:'https://test.salesforce.com/',SF_CLIENT_ID:'id',SF_CLIENT_SECRET:'secret'};
  await assert.rejects(pushCommercialSnapshots(records,{env,request}),/GLOBAL_SF_INVALID_RECORD/);
});