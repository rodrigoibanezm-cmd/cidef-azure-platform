import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../lib/mcp/server.js';
import { interactionAccess, keyFromEnv, openInteraction, sealInteraction, recordInteraction } from '../lib/p3/interaction.js';
const key=randomBytes(32);
const env={P3_INTERACTION_ENCRYPTION_KEY:key.toString('base64')};
const question='¿Cómo va la sucursal sintética?',answer='**Resultado:** 14 VIN simulados.';
const run='test-commerce',id=randomUUID();

test('capture requires server key; no plaintext; authenticated encryption binds identity',()=>{
  assert.equal(interactionAccess({}),null);
  assert.equal(interactionAccess({P3_INTERACTION_ENCRYPTION_KEY:'invalid'}),null);
  assert.deepEqual(interactionAccess(env),key);
  assert.equal(keyFromEnv('!'+key.toString('base64')),null);
  const sealed=sealInteraction(question,answer,key,id,run);
  assert.ok(!JSON.stringify(sealed).includes(question));
  assert.ok(!JSON.stringify(sealed).includes(answer));
  assert.deepEqual(openInteraction(sealed,key,id,run),{question,answer});
  assert.throws(()=>openInteraction(sealed,key,id,'wrong-run'));
  assert.throws(()=>openInteraction(sealed,randomBytes(32),id,run));
  assert.notEqual(sealInteraction(question,answer,key,id,run).iv,sealed.iv);
});
async function withMcp(record,fn){
  const server=createMcpServer(record?{recordP3Interaction:record}:{});
  const client=new Client({name:'p3-test',version:'1'});
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  try{await server.connect(serverTransport);await client.connect(clientTransport);return await fn(client);}
  finally{await client.close();await server.close();}
}
test('MCP without server key has no capture tool; open capture is a separate append tool',async()=>{
  await withMcp(null,async client=>{
    assert.ok(!(await client.listTools()).tools.some(t=>t.name==='p3_record_interaction'));
    assert.equal((await client.callTool({name:'p3_record_interaction',arguments:{}})).isError,true);
  });
  await withMcp(async()=>({status:'RECORDED'}),async client=>{
    const tools=(await client.listTools()).tools;
    const tool=tools.find(t=>t.name==='p3_record_interaction');
    assert.ok(tool);assert.equal(tool.annotations.readOnlyHint,false);
    assert.ok(!tools.find(t=>t.name==='data_query').inputSchema.properties.action.enum.includes(tool.name));
  });
});
test('invalid interaction rejected without connecting to database',async()=>{
  await assert.rejects(recordInteraction({connect(){throw Error('unexpected DB access');}},{question:'bad'},key),{code:'INVALID_INTERACTION'});
});

const url=process.env.P3_TEST_DB_URL;
test('isolated PostgreSQL through open MCP: encryption, references, idempotence, one per run and rollback',{skip:!url},async()=>{
  const u=new URL(url);
  assert.equal(u.hostname,'127.0.0.1');assert.equal(u.pathname,'/p3_ci');
  const db=new pg.Pool({connectionString:url,max:3});
  try{
    await db.query(`CREATE TABLE p3_runs (run_id text PRIMARY KEY, parent_run_id text REFERENCES p3_runs,
       floor text, updated_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now());
       CREATE TABLE p3_events (event_id uuid PRIMARY KEY, run_id text NOT NULL REFERENCES p3_runs,
       floor text, sequence_no bigserial, tool_name text, status text, input_fingerprint text,
       output_fingerprint text,input_json jsonb NOT NULL,output_json jsonb, error_code text,duration_ms integer,created_at timestamptz DEFAULT now())`);
    await db.query("INSERT INTO p3_runs(run_id,floor) VALUES($1,'ROOT'),('other','ROOT')",[run]);
    await db.query(`INSERT INTO p3_events(event_id,run_id,floor,tool_name,status,input_json,output_json) VALUES
       ($1,$3,'P1','data_observe','SUCCESS','{}','{"authority":"P1_CERTIFIED","evidence_id":"p1-certified"}'),
       ($2,$3,'P2','p2_execute','SUCCESS','{}','{"status":"EXECUTED","lineage":{"execution_id":"p2-certified"}}'),
       ($4,'other','P1','data_observe','SUCCESS','{}','{"authority":"P1_CERTIFIED","evidence_id":"foreign"}')`,
       [randomUUID(),randomUUID(),run,randomUUID()]);
    const input={interaction_id:id,run_id:run,question,answer,family:'TRAJECTORY',delivery_status:'GENERATED',
      evidence_ids:['p1-certified'],p2_execution_ids:['p2-certified']};
    await withMcp(args=>recordInteraction(db,args,key),async client=>{
      const call=arguments_=>client.callTool({name:'p3_record_interaction',arguments:arguments_});
      const a=await call(input);
      assert.equal(a.structuredContent.status,'RECORDED');
      assert.equal(a.structuredContent.delivery_status,'GENERATED');
      assert.ok(!JSON.stringify(a).includes(answer));assert.ok(!JSON.stringify(a).includes(question));
      const b=await call(input);assert.equal(b.structuredContent.status,'ALREADY_RECORDED');
      assert.equal(b.structuredContent.sequence_no,a.structuredContent.sequence_no);
      const conflict=await call({...input,answer:'changed'});
      assert.equal(conflict.isError,true);assert.equal(conflict.structuredContent.error,'INTERACTION_RUN_ALREADY_RECORDED');
      const duplicate=await call({...input,interaction_id:randomUUID()});
      assert.equal(duplicate.isError,true);assert.equal(duplicate.structuredContent.error,'INTERACTION_RUN_ALREADY_RECORDED');
      const foreign=await call({...input,run_id:'other',interaction_id:randomUUID(),evidence_ids:['p1-certified']});
      assert.equal(foreign.isError,true);assert.equal(foreign.structuredContent.error,'INTERACTION_REFERENCE_NOT_FOUND');
      const failed=await call({...input,run_id:'missing-run',interaction_id:randomUUID()});
      assert.equal(failed.isError,true);assert.equal(failed.structuredContent.error,'RUN_IDENTITY_VIOLATION');
      assert.equal((await db.query("SELECT count(*)::int n FROM p3_runs WHERE run_id='missing-run'")).rows[0].n,0);
    });
    const {rows}=await db.query("SELECT * FROM p3_events WHERE tool_name='p3_record_interaction'");
    assert.equal(rows.length,1);assert.equal(rows[0].floor,'P3');
    assert.ok(!JSON.stringify(rows[0]).includes(question));assert.ok(!JSON.stringify(rows[0]).includes(answer));
    assert.deepEqual(openInteraction(rows[0].input_json.sealed,key,id,run),{question,answer});
    assert.equal(rows[0].output_json.authority,'P3_CLIENT_REPORTED');
    assert.equal(rows[0].output_json.capture_authority,'ANONYMOUS_CLIENT_REPORTED');
    assert.equal(rows[0].output_json.delivery_authority,'CLIENT_DECLARED');
  }finally{await db.end();}
});
