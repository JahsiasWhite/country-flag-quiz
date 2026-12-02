/**
 * Builds public/countries.geojson, the simplified country borders the globe
 * loads at startup (~1 MB instead of the 14.6 MB source).
 *
 *   npm run build:borders
 *
 * Simplification is topology-aware, so a border shared by two countries stays
 * identical in both — the highlight code relies on that to recolor shared edges.
 * Country names are kept exactly as in the source, which is what
 * src/countries-map.json is keyed by.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import process from 'process';
import { fileURLToPath } from 'url';
import mapshaper from 'mapshaper';

const SOURCE_URL =
  'https://raw.githubusercontent.com/datasets/geo-countries/master/data/countries.geojson';
// Share of vertices kept. 10% looks identical at the globe's closest zoom.
const SIMPLIFY = process.env.BORDERS_SIMPLIFY || '10%';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const output = path.join(root, 'public', 'countries.geojson');
const source = path.join(os.tmpdir(), 'cfq-countries-source.geojson');

async function main() {
  console.log(`Downloading ${SOURCE_URL}`);
  const res = await fetch(SOURCE_URL);
  if (!res.ok) throw new Error(`Failed to fetch borders: ${res.status}`);
  fs.writeFileSync(source, Buffer.from(await res.arrayBuffer()));

  await mapshaper.runCommands(
    [
      `-i "${source}"`,
      // keep-shapes stops tiny island nations from being simplified away.
      `-simplify ${SIMPLIFY} keep-shapes`,
      '-filter-fields name',
      // 0.001° (~100 m) matches the precision the highlight edge index uses.
      `-o "${output}" format=geojson precision=0.001`,
    ].join(' ')
  );

  const kb = Math.round(fs.statSync(output).size / 1024);
  console.log(`Wrote ${path.relative(root, output)} (${kb} KB)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
