import test from 'node:test';
import assert from 'node:assert/strict';
import { journalP3Tool, getP3Run } from '../lib/p3/executionJournal.js';

test('P3 writes and reads a supplied isolated SQL adapter', async()=>{
  const queries=[];
  const target={query:async(sql,params=[])=>{
    queries.push({sql,params});
    if(sql.includes('SELECT parent_run_id,floor'))return [{parent_run_id:null,floor:'ROOT'}];
    if(sql.includes('RETURNING sequence_no'))return [{sequence_no:1}];
    if(sql.includes('SELECT run_id,parent_run_id,floor,created_at,updated_at FROM p3_runs'))
      return [{run_id:'stage-run',floor:'ROOT'}];
    return [];
  }};
  await journalP3Tool({run_id:'stage-run',floor:'P1',tool_name:'data_observe',
    input:{source:'SALES'},output:{evidence_id:'p1.x'}},target);
  const trace=await getP3Run('stage-run',target);
  assert.equal(trace.run.run_id,'stage-run');
  assert(queries.some(q=>q.sql.includes('INSERT INTO p3_events')));
  assert(queries.some(q=>q.sql.includes('CREATE TABLE IF NOT EXISTS p3_runs')));
});
