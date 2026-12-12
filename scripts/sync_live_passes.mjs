import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { queryLivePasses } from '../functions/lib/livePasses.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const passesPath = path.resolve(rootDir, 'src', 'data', 'passes.json');

const passes = JSON.parse(fs.readFileSync(passesPath, 'utf8'));

// Query live DOT status updates (Caltrans, NPS, DriveBC, WSDOT if configured)
const env = { WSDOT_API_ACCESS_CODE: process.env.WSDOT_API_ACCESS_CODE || '' };

// Query all California, BC, NPS, and Washington passes in chunks via our shared engine
const targetSlugs = passes
  .filter(
    (p) =>
      p.slug === 'tioga-pass' ||
      p.slug === 'trail-ridge-road' ||
      (p.country === 'United States' && p.region === 'California') ||
      (p.country === 'Canada' && p.region === 'British Columbia') ||
      (p.country === 'United States' && p.region === 'Washington')
  )
  .map((p) => p.slug);

const liveBySlug = new Map();
for (let i = 0; i < targetSlugs.length; i += 35) {
  const chunk = targetSlugs.slice(i, i + 35).join(',');
  const res = await queryLivePasses({ slugs: chunk }, env);
  if (res && Array.isArray(res.passes)) {
    for (const lp of res.passes) {
      liveBySlug.set(lp.slug, lp);
    }
  }
}

let updatedCount = 0;
let resetStaleCount = 0;

const refreshed = passes.map((p) => {
  const live = liveBySlug.get(p.slug);
  if (live && live.statusSource === 'live-dot' && live.last_verified_at) {
    updatedCount++;
    return {
      ...p,
      status: live.status,
      status_source_name: live.status_source_name,
      status_source_url: live.status_source_url,
      last_verified_at: live.last_verified_at,
    };
  }
  // Enforce data-agent 2-hour staleness threshold: never ship stale statuses as verified
  if (p.status !== 'unverified' || p.last_verified_at !== null) {
    resetStaleCount++;
    return {
      ...p,
      status: 'unverified',
      last_verified_at: null,
    };
  }
  return p;
});

fs.writeFileSync(passesPath, JSON.stringify(refreshed, null, 2) + '\n', 'utf8');
console.log(`Synced passes.json: ${updatedCount} live DOT-verified passes updated, ${resetStaleCount} stale statuses cleared to unverified.`);
