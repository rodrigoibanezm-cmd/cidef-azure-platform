import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { runSalesRefresh, runSalesRawRefresh } from '../src/loaders/sales/refresh.js';
import { validDate } from '../src/loaders/sales/source-io.js';
import { closeAzurePool } from '../lib/azure-postgres.js';
import { spawn } from 'node:child_process';

export function requestedDates(argv) {
  const { values } = parseArgs({ args: argv, options: {
    dates: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
    'raw-only': { type: 'boolean', default: false },
    'notes-only': {type:'boolean',default:false},
    intraday: {type:'boolean',default:false},
  } });
  if (values.dates && !values.from && !values.to) return values.dates.split(',');
  if (!values.dates && validDate(values.from) && validDate(values.to) && values.from <= values.to) {
    const dates = [];
    for (let day = new Date(values.from + 'T00:00:00Z'); day.toISOString().slice(0, 10) <= values.to; day.setUTCDate(day.getUTCDate() + 1)) {
      dates.push(day.toISOString().slice(0, 10));
    }
    return dates;
  }
  throw new Error('Use --dates YYYY-MM-DD[,YYYY-MM-DD] or --from YYYY-MM-DD --to YYYY-MM-DD');
}

export async function main(argv = process.argv.slice(2)) {
  const dates = requestedDates(argv);
  const intraday=argv.includes('--intraday');
  const notesOnly=argv.includes('--notes-only');
  const rawOnly = argv.includes('--raw-only')||intraday||notesOnly;
  const url = process.env.AZURE_DATABASE_URL;
  if (!url || !new URL(url).hostname.endsWith('.postgres.database.azure.com')) {
    throw new Error('AZURE_DATABASE_URL must point to PostgreSQL Azure; no database fallback');
  }
  let refreshed;
  try {
    refreshed = await (rawOnly ? runSalesRawRefresh : runSalesRefresh)({ dates, intraday, notesOnly, log: entry => console.log(JSON.stringify(entry)) });
  } finally {
    await closeAzurePool();
  }
  if (rawOnly) return refreshed;
  // Publish only after a successful SALES load. This does not ingest FORUM files.
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['scripts/refresh-forum-ventas-snapshot-azure.js', '--publish-sales'], {
      stdio: 'inherit', env: { ...process.env, FORUM_SNAPSHOT_PUBLISHER: 'azure-platform' },
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve()
      : reject(new Error('SALES_SNAPSHOT_NOT_PUBLISHED: ' + (signal || code))));
  });
  return refreshed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(JSON.stringify({ status: 'FAILED', date: error.sourceDate,
      completedDates: error.completedDates || [],
      // Avoid logging provider/driver error messages that can contain credentials or row data.
      code: error.code || error.name,
      stage: error.salesStage || 'sales_refresh',
      message: error.code === 'ERR_ASSERTION' ? error.message
        : error.code ? 'Provider/database error; inspect the error code' : error.message,
      ...(error.code === 'ERR_ASSERTION' ? {
        expected: typeof error.expected === 'number' ? error.expected : null,
        actual: typeof error.actual === 'number' ? error.actual : null,
      } : {}),
    }));
    process.exitCode = 1;
  });
}
