import test from 'node:test';
import assert from 'node:assert/strict';
import { loadForumBacklog } from '../scripts/recover-forum-snapshots-azure.js';

function fixture(entries) {
  const calls = [];
  return { calls, container: { async *listBlobsFlat() {
    for (const [date, types] of entries) for (const type of types)
      yield { name: 'Forum/' + type + '_Cidef_' + date.replaceAll('-', '') + '.csv' };
  } }, loadDay: async ({ date }) => { calls.push(date); return { snapshot_date: date }; } };
}
const all = ['Cotizacion', 'Precurse', 'Curse'];
test('backlog skips dates without files, including starting date and holidays', async () => {
  const f = fixture([['2026-12-10', all], ['2026-12-08', all]]);
  const result = await loadForumBacklog('2026-12-07', f);
  assert.deepEqual(result.completed_dates, ['2026-12-08', '2026-12-10']);
  assert.deepEqual(f.calls, result.completed_dates);
});
test('partial dates fail before subsequent dates are loaded', async () => {
  const f = fixture([['2026-12-08', all], ['2026-12-10', ['Curse']], ['2026-12-11', all]]);
  await assert.rejects(loadForumBacklog('2026-12-08', f), /incomplete FORUM files for 2026-12-10/);
  assert.deepEqual(f.calls, ['2026-12-08']);
});
test('no dates at or after the cutoff returns no new files', async () => {
  const f = fixture([['2026-12-08', all]]);
  assert.equal((await loadForumBacklog('2026-12-09', f)).status, 'NO_NEW_FORUM_SNAPSHOT_FILES');
  assert.deepEqual(f.calls, []);
});
