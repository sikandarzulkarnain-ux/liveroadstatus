import passesRaw from '../../src/data/passes.json';

export type CanonicalStatus = 'open' | 'restricted' | 'closed' | 'unverified';

export interface PassRecord {
  id: string;
  slug: string;
  name: string;
  country: string;
  region: string;
  elevation_m: number;
  route_code: string;
  lat: number;
  lng: number;
  status: CanonicalStatus;
  status_source_name: string;
  status_source_url: string;
  last_verified_at: string | null;
  seasonal_window?: string;
  winter_equipment_rule?: string;
  description?: string;
}

export interface LiveWeather {
  tempC: number;
  tempF: number;
  apparentTempC: number;
  apparentTempF: number;
  condition: string;
  weatherCode: number;
  windKmh: number;
  windMph: number;
  windGustKmh: number;
  windGustMph: number;
  snowfallCm: number;
  snowDepthCm: number;
  snowDepthIn: number;
  visibilityKm: number | null;
  visibilityMi: number | null;
  updatedAt: string;
}

export interface LiveAlert {
  event: string;
  severity: string;
  headline: string;
  expires: string | null;
}

export interface LivePassResult {
  id: string;
  slug: string;
  name: string;
  country: string;
  region: string;
  elevation_m: number;
  elevation_ft: number;
  route_code: string;
  lat: number;
  lng: number;
  status: CanonicalStatus;
  statusLabel: string;
  statusDetail: string;
  statusSource: 'live-dot' | 'unverified';
  status_source_name: string;
  status_source_url: string;
  last_verified_at: string | null;
  seasonal_window?: string;
  winter_equipment_rule?: string;
  weather: LiveWeather | null;
  alerts: LiveAlert[];
}

export interface LiveEnv {
  WSDOT_API_ACCESS_CODE?: string;
}

export interface QueryParams {
  slug?: string;
  slugs?: string;
  q?: string;
  status?: string;
  country?: string;
  region?: string;
  limit?: number;
  includeAlerts?: boolean;
}

const PASSES: PassRecord[] = passesRaw as PassRecord[];
const PASS_BY_SLUG = new Map<string, PassRecord>(PASSES.map((p) => [p.slug, p]));

export const DEFAULT_FEATURED_SLUGS = [
  'rohtang-pass',
  'khardung-la',
  'stelvio-pass',
  'baralacha-la',
  'trail-ridge-road',
  'sani-pass',
  'furka-pass',
  'pamir-highway',
];

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const STALE_THRESHOLD_MS = 2 * 60 * 60 * 1000; // 2 hours per data-agent policy

interface CacheEntry<T> {
  expiresAt: number;
  data: T;
}

interface DotStatusUpdate {
  status: CanonicalStatus;
  detail: string;
  verifiedAt: string;
  sourceName?: string;
  sourceUrl?: string;
}

const weatherCache = new Map<string, CacheEntry<LiveWeather | null>>();
const alertsCache = new Map<string, CacheEntry<LiveAlert[]>>();
let caltransCache: CacheEntry<Map<string, DotStatusUpdate>> | null = null;
let npsCache: CacheEntry<Map<string, DotStatusUpdate>> | null = null;
let driveBcCache: CacheEntry<Map<string, DotStatusUpdate>> | null = null;
let wsdotCache: CacheEntry<Map<string, DotStatusUpdate>> | null = null;

function cToF(c: number): number {
  return Math.round(((c * 9) / 5 + 32) * 10) / 10;
}

function kmhToMph(kmh: number): number {
  return Math.round(kmh * 0.621371 * 10) / 10;
}

function wmoToText(code: number): string {
  if (code === 0) return 'Clear sky';
  if (code === 1) return 'Mainly clear';
  if (code === 2) return 'Partly cloudy';
  if (code === 3) return 'Overcast';
  if (code === 45 || code === 48) return 'Freezing fog';
  if (code >= 51 && code <= 57) return 'Drizzle';
  if (code >= 61 && code <= 67) return 'Rain';
  if (code >= 71 && code <= 77) return 'Snow';
  if (code >= 80 && code <= 82) return 'Rain showers';
  if (code === 85 || code === 86) return 'Snow showers';
  if (code >= 95) return 'Thunderstorm';
  return 'Variable';
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/&amp;/g, '&')
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchWithTimeout(url: string, timeoutMs = 5000, headers: Record<string, string> = {}): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers: {
        'User-Agent': 'LiveRoadStatus/1.0 (https://www.liveroadstatus.com)',
        ...headers,
      },
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function statusToLabel(status: CanonicalStatus): string {
  switch (status) {
    case 'open':
      return '✓ OPEN';
    case 'restricted':
      return '⚠️ RESTRICTED';
    case 'closed':
      return '⛔ CLOSED';
    default:
      return '⚪ STATUS UNVERIFIED';
  }
}

function extractGeometryPoint(geom: any): [number, number] | null {
  if (!geom || !geom.coordinates) return null;
  if (geom.type === 'Point' && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
    return [Number(geom.coordinates[1]), Number(geom.coordinates[0])];
  }
  if (geom.type === 'LineString' && Array.isArray(geom.coordinates) && geom.coordinates.length > 0) {
    const mid = geom.coordinates[Math.floor(geom.coordinates.length / 2)];
    if (Array.isArray(mid) && mid.length >= 2) return [Number(mid[1]), Number(mid[0])];
  }
  return null;
}

/**
 * Fetches live Caltrans Chain Controls (CC) across mountain districts (D2, D3, D8, D9, D10).
 */
async function getCaltransUpdates(): Promise<Map<string, DotStatusUpdate>> {
  const now = Date.now();
  if (caltransCache && caltransCache.expiresAt > now) {
    return caltransCache.data;
  }

  const updates = new Map<string, DotStatusUpdate>();
  const districts = ['d2', 'd3', 'd8', 'd9', 'd10'];
  const caPasses = PASSES.filter((p) => p.country === 'United States' && p.region === 'California' && p.slug !== 'tioga-pass');

  const ccResults = await Promise.allSettled(
    districts.map(async (d) => {
      const code = d.replace('d', '').padStart(2, '0');
      const res = await fetchWithTimeout(`https://cwwp2.dot.ca.gov/data/${d}/cc/ccStatusD${code}.json`, 5000);
      if (!res.ok) return [];
      const json: any = await res.json();
      return Array.isArray(json?.data) ? json.data : [];
    })
  );

  const stations: any[] = [];
  for (const r of ccResults) {
    if (r.status === 'fulfilled') stations.push(...r.value);
  }

  if (stations.length > 0) {
    const verifiedAt = new Date().toISOString();

    for (const pass of caPasses) {
      const normName = normalizeText(pass.name.split('(')[0].split('/')[0]);
      const baseWord = normName.replace(/\b(pass|summit|the|grapevine)\b/g, '').trim();
      const hasRealCaCoords = Number.isFinite(pass.lng) && pass.lng < -114;
      const normPassRoute = normalizeText(pass.route_code || '');

      let matchedStation: any = null;
      let bestScore = -Infinity;

      for (const item of stations) {
        const cc = item?.cc;
        if (!cc || cc.inService !== 'true') continue;
        const locName = normalizeText(cc.location?.locationName || '');
        const nearby = normalizeText(cc.location?.nearbyPlace || '');
        const stRoute = normalizeText(cc.location?.route || '');
        const stLat = Number(cc.location?.latitude);
        const stLng = Number(cc.location?.longitude);
        const hasStCoords = Number.isFinite(stLat) && Number.isFinite(stLng);
        const dist = hasRealCaCoords && hasStCoords ? haversineKm(pass.lat, pass.lng, stLat, stLng) : null;

        // If the pass has verified California coordinates, never match a station > 35 km away
        if (dist !== null && dist > 35) continue;

        let score = 0;
        if (locName === normName) score += 120;
        else if (locName && locName.includes(normName)) score += 70;
        else if (locName && baseWord.length >= 4 && locName.includes(baseWord)) score += 45;
        else if (nearby && baseWord.length >= 5 && nearby.includes(baseWord)) score += 30;
        else if (dist !== null && dist < 12) score += 40;
        else continue;

        if (normPassRoute && !['road conditions', 'us pill'].includes(normPassRoute) && stRoute) {
          if (normPassRoute.includes(stRoute) || stRoute.includes(normPassRoute)) score += 50;
          else if (dist === null) score -= 40;
        }
        if (dist !== null) score -= dist;

        if (score > bestScore) {
          bestScore = score;
          matchedStation = cc;
        }
      }

      if (matchedStation?.statusData) {
        const code = String(matchedStation.statusData.status || 'R-0').toUpperCase();
        const desc = String(matchedStation.statusData.statusDescription || '').trim();
        let status: CanonicalStatus = 'open';
        if (code === 'R-1' || code === 'R-2' || code === 'R-3') {
          status = 'restricted';
        } else if (code === 'CLOSED' || desc.toLowerCase().includes('closed')) {
          status = 'closed';
        }
        const locLabel = matchedStation.location?.locationName || pass.name;
        const routeLabel = matchedStation.location?.route || pass.route_code;
        updates.set(pass.slug, {
          status,
          detail: `Caltrans ${routeLabel} (${locLabel}): ${code} — ${desc || 'Live chain control status confirmed.'}`,
          verifiedAt,
          sourceName: `Caltrans District ${matchedStation.location?.district || ''} QuickMap`.trim(),
          sourceUrl: 'https://quickmap.dot.ca.gov/',
        });
      }
    }
  }

  caltransCache = { expiresAt: now + CACHE_TTL_MS, data: updates };
  return updates;
}

/**
 * Fetches live National Park Service road conditions for Tioga Pass (Yosemite) & Trail Ridge Road (RMNP).
 */
async function getNpsUpdates(): Promise<Map<string, DotStatusUpdate>> {
  const now = Date.now();
  if (npsCache && npsCache.expiresAt > now) {
    return npsCache.data;
  }

  const updates = new Map<string, DotStatusUpdate>();
  const verifiedAt = new Date().toISOString();

  const [yoseRes, rmnpRes] = await Promise.allSettled([
    fetchWithTimeout('https://www.nps.gov/yose/planyourvisit/conditions.htm', 5000),
    fetchWithTimeout('https://www.nps.gov/romo/planyourvisit/road_status.htm', 5000),
  ]);

  if (yoseRes.status === 'fulfilled' && yoseRes.value.ok) {
    const html = await yoseRes.value.text();
    const clean = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const idx = clean.toLowerCase().indexOf('tioga road');
    if (idx >= 0) {
      const snippet = clean.slice(idx, idx + 280);
      const lower = snippet.toLowerCase();
      let status: CanonicalStatus = 'unverified';
      let detail = 'NPS Yosemite: Checking live road status.';
      if (lower.includes('closed for the season') || lower.includes('is closed') || lower.includes('temporarily closed')) {
        status = 'closed';
        detail = 'NPS Yosemite: Tioga Road (CA-120) is closed for the season due to snow.';
      } else if (lower.includes('chain') || lower.includes('restricted')) {
        status = 'restricted';
        detail = 'NPS Yosemite: Tioga Road (CA-120) is open with winter chain/travel restrictions.';
      } else if (lower.includes('open')) {
        status = 'open';
        detail = 'NPS Yosemite: Tioga Road (CA-120) is open to traffic.';
      }
      if (status !== 'unverified') {
        updates.set('tioga-pass', {
          status,
          detail,
          verifiedAt,
          sourceName: 'National Park Service (Yosemite) & Caltrans',
          sourceUrl: 'https://www.nps.gov/yose/planyourvisit/conditions.htm',
        });
      }
    }
  }

  if (rmnpRes.status === 'fulfilled' && rmnpRes.value.ok) {
    const html = await rmnpRes.value.text();
    const bodyIdx = html.indexOf('<main');
    const clean = html
      .slice(bodyIdx > 0 ? bodyIdx : 0)
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ');
    const idx = clean.toLowerCase().indexOf('trail ridge road');
    if (idx >= 0) {
      const snippet = clean.slice(idx, idx + 320);
      const lower = snippet.toLowerCase();
      let status: CanonicalStatus = 'unverified';
      let detail = 'NPS RMNP: Checking live road status.';
      if (lower.includes('closed to through travel') || lower.includes('closed for the season') || lower.includes('is closed')) {
        status = 'closed';
        detail = 'NPS Rocky Mountain: Trail Ridge Road (US-34) is closed to through travel for the season.';
      } else if (lower.includes('chain') || lower.includes('restricted') || lower.includes('ice')) {
        status = 'restricted';
        detail = 'NPS Rocky Mountain: Trail Ridge Road (US-34) has active weather/traction advisories.';
      } else if (lower.includes('is open') || lower.includes('open to through travel')) {
        status = 'open';
        detail = 'NPS Rocky Mountain: Trail Ridge Road (US-34) is open to through travel.';
      }
      if (status !== 'unverified') {
        updates.set('trail-ridge-road', {
          status,
          detail,
          verifiedAt,
          sourceName: 'National Park Service (RMNP) & CDOT',
          sourceUrl: 'https://www.nps.gov/romo/planyourvisit/road_status.htm',
        });
      }
    }
  }

  npsCache = { expiresAt: now + CACHE_TTL_MS, data: updates };
  return updates;
}

/**
 * Fetches live DriveBC Open511 active events for British Columbia passes.
 */
async function getDriveBcUpdates(): Promise<Map<string, DotStatusUpdate>> {
  const now = Date.now();
  if (driveBcCache && driveBcCache.expiresAt > now) {
    return driveBcCache.data;
  }

  const updates = new Map<string, DotStatusUpdate>();
  try {
    const res = await fetchWithTimeout('https://api.open511.gov.bc.ca/events?format=json&status=ACTIVE&limit=150', 5000);
    if (res.ok) {
      const json: any = await res.json();
      const events: any[] = Array.isArray(json?.events) ? json.events : [];
      const verifiedAt = new Date().toISOString();
      const bcPasses = PASSES.filter((p) => p.country === 'Canada' && p.region === 'British Columbia');

      for (const pass of bcPasses) {
        const isHighwayPass = /highway|hwy|trans-canada/i.test(pass.route_code) || pass.slug === 'rogers-pass';
        if (!isHighwayPass) continue;

        const normPass = normalizeText(pass.name.split('(')[0]);
        let matchedClosure: any = null;
        let matchedRestriction: any = null;

        for (const ev of events) {
          const desc = normalizeText(`${ev.headline || ''} ${ev.description || ''}`);
          const pt = extractGeometryPoint(ev.geography);
          const near = pt ? haversineKm(pass.lat, pass.lng, pt[0], pt[1]) < 18 : false;
          const named = normPass.length >= 6 && desc.includes(normPass);
          if (!near && !named) continue;

          const roadStates = Array.isArray(ev.roads) ? ev.roads.map((r: any) => String(r.state || '').toUpperCase()) : [];
          if (roadStates.includes('CLOSED') || /\bclosed\b/i.test(ev.headline || '')) {
            matchedClosure = ev;
            break;
          }
          if (ev.severity === 'MAJOR' || roadStates.some((s: string) => s && s !== 'ALL_LANES_OPEN')) {
            matchedRestriction = ev;
          }
        }

        if (matchedClosure) {
          updates.set(pass.slug, {
            status: 'closed',
            detail: `DriveBC Open511: ${matchedClosure.headline || 'Closure reported'} — ${String(matchedClosure.description || '').slice(0, 180)}`,
            verifiedAt,
            sourceName: 'DriveBC (BC Ministry of Transportation)',
            sourceUrl: 'https://drivebc.ca/',
          });
        } else if (matchedRestriction) {
          updates.set(pass.slug, {
            status: 'restricted',
            detail: `DriveBC Open511: ${matchedRestriction.headline || 'Advisory active'} — ${String(matchedRestriction.description || '').slice(0, 180)}`,
            verifiedAt,
            sourceName: 'DriveBC (BC Ministry of Transportation)',
            sourceUrl: 'https://drivebc.ca/',
          });
        } else {
          updates.set(pass.slug, {
            status: 'open',
            detail: 'DriveBC Open511: No active closures or major highway incidents reported.',
            verifiedAt,
            sourceName: 'DriveBC (BC Ministry of Transportation)',
            sourceUrl: 'https://drivebc.ca/',
          });
        }
      }
    }
  } catch {
    // Keep empty map on upstream failure so status stays honestly unverified
  }

  driveBcCache = { expiresAt: now + CACHE_TTL_MS, data: updates };
  return updates;
}

/**
 * Fetches live WSDOT Mountain Pass Conditions when WSDOT_API_ACCESS_CODE is configured.
 */
async function getWsdotUpdates(accessCode?: string): Promise<Map<string, DotStatusUpdate>> {
  const updates = new Map<string, DotStatusUpdate>();
  if (!accessCode) return updates;

  const now = Date.now();
  if (wsdotCache && wsdotCache.expiresAt > now) {
    return wsdotCache.data;
  }

  try {
    const url = `https://wsdot.com/Traffic/api/MountainPassConditions/MountainPassConditionsREST.svc/GetMountainPassConditionsAsJson?AccessCode=${encodeURIComponent(accessCode)}`;
    const res = await fetchWithTimeout(url, 5000);
    if (res.ok) {
      const items: any[] = await res.json();
      const waPasses = PASSES.filter((p) => p.country === 'United States' && p.region === 'Washington');
      const verifiedAt = new Date().toISOString();

      for (const pass of waPasses) {
        const normPass = normalizeText(pass.name.split('/')[0]);
        const match = items.find((it) => {
          const mName = normalizeText(it?.MountainPassName || '');
          return mName && (mName.includes(normPass) || normPass.includes(mName));
        });
        if (!match) continue;

        const r1 = String(match.RestrictionOne?.RestrictionText || '').toLowerCase();
        const r2 = String(match.RestrictionTwo?.RestrictionText || '').toLowerCase();
        const combined = `${r1} ${r2} ${String(match.RoadCondition || '').toLowerCase()}`;
        let status: CanonicalStatus = 'open';
        if (combined.includes('closed')) {
          status = 'closed';
        } else if (combined.includes('chain') || combined.includes('traction') || combined.includes('tires advised') || combined.includes('tires required')) {
          status = 'restricted';
        }
        const detail = [match.RoadCondition, match.RestrictionOne?.RestrictionText, match.RestrictionTwo?.RestrictionText]
          .filter(Boolean)
          .join(' · ') || 'WSDOT live condition confirmed.';
        updates.set(pass.slug, {
          status,
          detail: `WSDOT: ${detail}`,
          verifiedAt,
          sourceName: 'WSDOT (Washington State DOT)',
          sourceUrl: pass.status_source_url,
        });
      }
    }
  } catch {
    // Upstream failure leaves status unverified
  }

  wsdotCache = { expiresAt: now + CACHE_TTL_MS, data: updates };
  return updates;
}

/**
 * Fetches live Open-Meteo summit weather for a list of passes (batched + cached).
 */
async function getWeatherForPasses(targetPasses: PassRecord[]): Promise<Map<string, LiveWeather | null>> {
  const now = Date.now();
  const result = new Map<string, LiveWeather | null>();
  const toFetch: PassRecord[] = [];

  for (const p of targetPasses) {
    const cached = weatherCache.get(p.slug);
    if (cached && cached.expiresAt > now) {
      result.set(p.slug, cached.data);
    } else if (Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180) {
      toFetch.push(p);
    } else {
      result.set(p.slug, null);
    }
  }

  // Batch up to 35 coordinates per Open-Meteo request
  for (let i = 0; i < toFetch.length; i += 35) {
    const chunk = toFetch.slice(i, i + 35);
    const lats = chunk.map((p) => p.lat.toFixed(4)).join(',');
    const lngs = chunk.map((p) => p.lng.toFixed(4)).join(',');
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lngs}&current=temperature_2m,apparent_temperature,precipitation,snowfall,snow_depth,weather_code,wind_speed_10m,wind_gusts_10m,visibility&timezone=UTC`;

    try {
      const res = await fetchWithTimeout(url, 5000);
      if (!res.ok) continue;
      const json: any = await res.json();
      const rows = Array.isArray(json) ? json : [json];
      const fetchedAt = new Date().toISOString();

      chunk.forEach((pass, idx) => {
        const cur = rows[idx]?.current;
        if (!cur || typeof cur.temperature_2m !== 'number') {
          weatherCache.set(pass.slug, { expiresAt: now + CACHE_TTL_MS, data: null });
          result.set(pass.slug, null);
          return;
        }
        const tempC = Math.round(cur.temperature_2m * 10) / 10;
        const appC = typeof cur.apparent_temperature === 'number' ? Math.round(cur.apparent_temperature * 10) / 10 : tempC;
        const windKmh = typeof cur.wind_speed_10m === 'number' ? Math.round(cur.wind_speed_10m * 10) / 10 : 0;
        const gustKmh = typeof cur.wind_gusts_10m === 'number' ? Math.round(cur.wind_gusts_10m * 10) / 10 : windKmh;
        const snowfallCm = typeof cur.snowfall === 'number' ? Math.round(cur.snowfall * 10) / 10 : 0;
        const snowDepthCm = typeof cur.snow_depth === 'number' ? Math.round(cur.snow_depth * 100) : 0;
        const visKm = typeof cur.visibility === 'number' ? Math.round((cur.visibility / 1000) * 10) / 10 : null;
        const weatherCode = typeof cur.weather_code === 'number' ? cur.weather_code : 0;

        const w: LiveWeather = {
          tempC,
          tempF: cToF(tempC),
          apparentTempC: appC,
          apparentTempF: cToF(appC),
          condition: wmoToText(weatherCode),
          weatherCode,
          windKmh,
          windMph: kmhToMph(windKmh),
          windGustKmh: gustKmh,
          windGustMph: kmhToMph(gustKmh),
          snowfallCm,
          snowDepthCm,
          snowDepthIn: Math.round((snowDepthCm / 2.54) * 10) / 10,
          visibilityKm: visKm,
          visibilityMi: visKm !== null ? Math.round(visKm * 0.621371 * 10) / 10 : null,
          updatedAt: fetchedAt,
        };
        weatherCache.set(pass.slug, { expiresAt: now + CACHE_TTL_MS, data: w });
        result.set(pass.slug, w);
      });
    } catch {
      for (const pass of chunk) {
        result.set(pass.slug, null);
      }
    }
  }

  return result;
}

/**
 * Fetches live NOAA / NWS active weather alerts for a US pass coordinate.
 */
async function getNwsAlerts(lat: number, lng: number): Promise<LiveAlert[]> {
  const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  const now = Date.now();
  const cached = alertsCache.get(key);
  if (cached && cached.expiresAt > now) return cached.data;

  const alerts: LiveAlert[] = [];
  try {
    const res = await fetchWithTimeout(`https://api.weather.gov/alerts/active?point=${lat.toFixed(4)},${lng.toFixed(4)}`, 4000, {
      Accept: 'application/geo+json',
    });
    if (res.ok) {
      const json: any = await res.json();
      const features: any[] = Array.isArray(json?.features) ? json.features : [];
      for (const f of features.slice(0, 5)) {
        const p = f?.properties;
        if (!p?.event) continue;
        alerts.push({
          event: String(p.event),
          severity: String(p.severity || 'Unknown'),
          headline: String(p.headline || p.event),
          expires: p.expires ? String(p.expires) : null,
        });
      }
    }
  } catch {
    // Non-fatal
  }

  alertsCache.set(key, { expiresAt: now + CACHE_TTL_MS, data: alerts });
  return alerts;
}

function buildLivePass(
  pass: PassRecord,
  dotUpdates: Map<string, DotStatusUpdate>,
  weather: LiveWeather | null,
  alerts: LiveAlert[]
): LivePassResult {
  const liveDot = dotUpdates.get(pass.slug);
  const now = Date.now();

  let status: CanonicalStatus = 'unverified';
  let statusDetail = 'Status unverified — awaiting active automated DOT feed. Click official source below for latest dispatch.';
  let statusSource: 'live-dot' | 'unverified' = 'unverified';
  let lastVerifiedAt: string | null = null;
  let sourceName = pass.status_source_name;
  let sourceUrl = pass.status_source_url;

  if (liveDot) {
    status = liveDot.status;
    statusDetail = liveDot.detail;
    statusSource = 'live-dot';
    lastVerifiedAt = liveDot.verifiedAt;
    if (liveDot.sourceName) sourceName = liveDot.sourceName;
    if (liveDot.sourceUrl) sourceUrl = liveDot.sourceUrl;
  } else if (pass.last_verified_at && pass.status !== 'unverified') {
    const age = now - new Date(pass.last_verified_at).getTime();
    if (Number.isFinite(age) && age >= 0 && age <= STALE_THRESHOLD_MS) {
      status = pass.status;
      statusDetail = `Verified within 2-hour window via ${pass.status_source_name}.`;
      statusSource = 'live-dot';
      lastVerifiedAt = pass.last_verified_at;
    }
  }

  return {
    id: pass.id,
    slug: pass.slug,
    name: pass.name,
    country: pass.country,
    region: pass.region,
    elevation_m: pass.elevation_m,
    elevation_ft: Math.round(pass.elevation_m * 3.28084),
    route_code: pass.route_code,
    lat: pass.lat,
    lng: pass.lng,
    status,
    statusLabel: statusToLabel(status),
    statusDetail,
    statusSource,
    status_source_name: sourceName,
    status_source_url: sourceUrl,
    last_verified_at: lastVerifiedAt,
    seasonal_window: pass.seasonal_window,
    winter_equipment_rule: pass.winter_equipment_rule,
    weather,
    alerts,
  };
}

export async function queryLivePasses(params: QueryParams, env: LiveEnv = {}) {
  const [caltransRes, npsRes, driveBcRes, wsdotRes] = await Promise.allSettled([
    getCaltransUpdates(),
    getNpsUpdates(),
    getDriveBcUpdates(),
    getWsdotUpdates(env.WSDOT_API_ACCESS_CODE),
  ]);

  const dotUpdates = new Map<string, DotStatusUpdate>();
  for (const r of [caltransRes, npsRes, driveBcRes, wsdotRes]) {
    if (r.status === 'fulfilled') {
      r.value.forEach((v, k) => dotUpdates.set(k, v));
    }
  }

  // Single pass query
  if (params.slug) {
    const pass = PASS_BY_SLUG.get(params.slug);
    if (!pass) {
      return { error: 'Pass not found', status: 404 };
    }
    const [weatherMap, alerts] = await Promise.all([
      getWeatherForPasses([pass]),
      pass.country === 'United States' && params.includeAlerts !== false ? getNwsAlerts(pass.lat, pass.lng) : Promise.resolve([]),
    ]);
    return {
      updatedAt: new Date().toISOString(),
      pass: buildLivePass(pass, dotUpdates, weatherMap.get(pass.slug) ?? null, alerts),
    };
  }

  // Multi-slug query
  let selected: PassRecord[] = [];
  if (params.slugs) {
    const slugs = params.slugs
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 40);
    selected = slugs.map((s) => PASS_BY_SLUG.get(s)).filter((p): p is PassRecord => Boolean(p));
  } else if (params.q || params.country || params.region || (params.status && params.status !== 'all')) {
    const q = (params.q || '').toLowerCase().trim();
    const countryFilter = (params.country || '').toLowerCase().trim();
    const regionFilter = (params.region || '').toLowerCase().trim();
    const statusFilter = (params.status || 'all').toLowerCase().trim();
    const limit = Math.min(Math.max(Number(params.limit) || 24, 1), 40);

    const matched = PASSES.filter((p) => {
      if (countryFilter && p.country.toLowerCase() !== countryFilter) return false;
      if (regionFilter && p.region.toLowerCase() !== regionFilter) return false;
      if (q) {
        const hay = `${p.name} ${p.country} ${p.region} ${p.route_code}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (statusFilter !== 'all') {
        const liveDot = dotUpdates.get(p.slug);
        const effectiveStatus: CanonicalStatus = liveDot ? liveDot.status : 'unverified';
        if (effectiveStatus !== statusFilter) return false;
      }
      return true;
    });

    // Prioritize passes with active live DOT feeds first
    matched.sort((a, b) => {
      const aLive = dotUpdates.has(a.slug) ? 0 : 1;
      const bLive = dotUpdates.has(b.slug) ? 0 : 1;
      return aLive - bLive;
    });

    const totalMatches = matched.length;
    selected = matched.slice(0, limit);
    const weatherMap = await getWeatherForPasses(selected);
    return {
      updatedAt: new Date().toISOString(),
      totalMatches,
      liveVerifiedCount: dotUpdates.size,
      passes: selected.map((p) => buildLivePass(p, dotUpdates, weatherMap.get(p.slug) ?? null, [])),
    };
  } else {
    selected = DEFAULT_FEATURED_SLUGS.map((s) => PASS_BY_SLUG.get(s)).filter((p): p is PassRecord => Boolean(p));
  }

  const weatherMap = await getWeatherForPasses(selected);
  return {
    updatedAt: new Date().toISOString(),
    totalMatches: selected.length,
    liveVerifiedCount: dotUpdates.size,
    passes: selected.map((p) => buildLivePass(p, dotUpdates, weatherMap.get(p.slug) ?? null, [])),
  };
}
