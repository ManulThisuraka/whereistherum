import { haversineMeters } from './geo.js';

const OVERPASS_MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const OSRM_BASE = 'https://router.project-osrm.org';

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function formatOsmAddress(tags = {}) {
  const parts = [];
  if (tags['addr:housenumber'] && tags['addr:street']) {
    parts.push(`${tags['addr:housenumber']} ${tags['addr:street']}`);
  } else if (tags['addr:street']) {
    parts.push(tags['addr:street']);
  }
  if (tags['addr:city']) parts.push(tags['addr:city']);
  return parts.join(', ');
}

function deduplicateStores(rawStores) {
  const unique = [];
  for (const store of rawStores) {
    const duplicate = unique.some((existing) => {
      const sameName =
        existing.name.toLowerCase() === store.name.toLowerCase();
      const dist = haversineMeters(existing.location, store.location);
      return dist < 35 && (sameName || dist < 15);
    });
    if (!duplicate) unique.push(store);
  }
  return unique;
}

/**
 * Query OpenStreetMap Overpass API for nearby liquor & wine stores.
 * Automatically widens radius if few results are found.
 */
export async function fetchNearbyStoresOverpass(location) {
  const radii = [6000, 15000, 25000];
  let lastError = null;

  for (const radius of radii) {
    const query = `
[out:json][timeout:12];
(
  nwr["shop"="alcohol"](around:${radius},${location.lat},${location.lng});
  nwr["shop"="wine"](around:${radius},${location.lat},${location.lng});
);
out center tags 60;
`.trim();

    let data = null;
    for (const endpoint of OVERPASS_MIRRORS) {
      try {
        data = await fetchWithTimeout(
          endpoint,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
            body: `data=${encodeURIComponent(query)}`,
          },
          11000
        );
        break;
      } catch (err) {
        lastError = err;
      }
    }

    if (!data) continue;

    const elements = Array.isArray(data.elements) ? data.elements : [];
    const mapped = elements
      .map((el) => {
        const lat = el.lat ?? el.center?.lat;
        const lng = el.lon ?? el.center?.lon;
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
        const tags = el.tags || {};
        const name = tags.name || tags.brand || (tags.shop === 'wine' ? 'Wine Shop' : 'Liquor Store');
        return {
          id: `${el.type}-${el.id}`,
          name,
          location: { lat, lng },
          openingHours: tags.opening_hours || null,
          address: formatOsmAddress(tags),
          category: tags.shop || 'alcohol',
          source: 'OpenStreetMap',
        };
      })
      .filter(Boolean);

    const deduped = deduplicateStores(mapped);
    if (deduped.length >= 3 || radius === radii[radii.length - 1]) {
      return { stores: deduped, radiusMeters: radius };
    }
  }

  if (lastError) {
    throw new Error('Could not reach OpenStreetMap store directory. Check your connection.');
  }
  return { stores: [], radiusMeters: radii[radii.length - 1] };
}

/**
 * Batch driving distance & ETA lookup via OSRM Table API.
 * One request computes driving duration and distance to all candidate stores.
 */
export async function getOSRMBatchETAs(origin, stores) {
  if (!stores || stores.length === 0) return new Map();

  const coords = [
    `${origin.lng},${origin.lat}`,
    ...stores.map((s) => `${s.location.lng},${s.location.lat}`),
  ].join(';');

  const url = `${OSRM_BASE}/table/v1/driving/${coords}?sources=0&annotations=duration,distance`;
  const data = await fetchWithTimeout(url, {}, 10000);

  if (data.code !== 'Ok' || !data.durations?.[0] || !data.distances?.[0]) {
    throw new Error('OSRM routing returned an invalid response.');
  }

  const durations = data.durations[0];
  const distances = data.distances[0];
  const map = new Map();

  stores.forEach((store, index) => {
    const dur = durations[index + 1];
    const dist = distances[index + 1];
    if (Number.isFinite(dur) && Number.isFinite(dist)) {
      map.set(store.id, {
        durationSeconds: dur,
        distanceMeters: dist,
        trafficDelaySeconds: 0,
        includesTraffic: false,
        source: 'OSRM Driving',
      });
    }
  });

  return map;
}

/**
 * Check whether the backend has Google Maps API configured.
 * Returns { googleMapsEnabled: boolean, provider: 'google' | 'osm' }.
 */
export async function getServerCapabilities() {
  try {
    return await fetchWithTimeout('/api/capabilities', {}, 3000);
  } catch {
    return { googleMapsEnabled: false, provider: 'osm' };
  }
}

/**
 * Fetch nearby liquor stores via our Google Maps Places API backend proxy.
 */
export async function fetchNearbyStoresGoogle(location) {
  const url = `/api/stores?lat=${encodeURIComponent(location.lat)}&lng=${encodeURIComponent(location.lng)}`;
  const data = await fetchWithTimeout(url, {}, 12000);
  return {
    stores: Array.isArray(data.stores) ? data.stores : [],
    radiusMeters: data.radiusMeters || 15000,
    provider: 'google',
  };
}

/**
 * Batch driving distance & live-traffic ETA lookup via Google Routes API backend proxy.
 */
export async function getGoogleBatchETAs(origin, stores) {
  if (!stores || stores.length === 0) return new Map();
  const data = await fetchWithTimeout(
    '/api/routes',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        origin,
        destinations: stores.map((s) => ({
          id: s.id,
          lat: s.location.lat,
          lng: s.location.lng,
        })),
      }),
    },
    12000
  );

  const map = new Map();
  for (const r of data.routes || []) {
    map.set(r.id, {
      durationSeconds: r.durationSeconds,
      distanceMeters: r.distanceMeters,
      trafficDelaySeconds: r.trafficDelaySeconds || 0,
      includesTraffic: Boolean(r.includesTraffic),
      source: r.source || 'Google Maps Traffic',
    });
  }
  return map;
}

