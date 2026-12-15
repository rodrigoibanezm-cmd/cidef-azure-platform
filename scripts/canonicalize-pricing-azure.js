import { priceEpisodeCanonicalizerV01 } from './pricing/price-episode-canonicalizer-v01.js';
import { closeAzurePool, getAzurePool } from '../lib/azure-postgres.js';

try {
  const tables = (await getAzurePool().query(`SELECT to_regclass('public.price_episode_vin_v01') AS vin,
    to_regclass('public.price_episode_canonico_v01') AS episode`)).rows[0];
  if (!tables.vin || !tables.episode) throw new Error('PRICING_CANONICAL_TABLES_MISSING');
  const result = await priceEpisodeCanonicalizerV01();
  if (result.price_versions?.unresolved) throw new Error('PRICING_UNRESOLVED_VERSIONS');
  if (result.audit?.overlaps !== '0' && Number(result.audit?.overlaps || 0) !== 0) throw new Error('PRICING_EPISODES_OVERLAP');
  console.log(JSON.stringify({stage:'PRICING_CANONICALIZED', ...result}));
} finally {
  await closeAzurePool();
}
