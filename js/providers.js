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

/**
 * Deterministic demo scenarios for testing/previewing intelligent selection edge cases
 * without requiring outdoor GPS movement or real-world late-night hours.
 */
export function getDemoScenario(scenarioKey) {
  const origin = { lat: 37.7749, lng: -122.4194 }; // San Francisco center

  if (scenarioKey === 'close-call') {
    // Anchor at 22:45 local time (10:45 PM)
    const now = createTodayAt(22, 45);
    return {
      label: 'Close Call (Buffer Rejects Nearest)',
      origin,
      now,
      stores: [
        {
          id: 'demo-1',
          name: 'Blackbeard Bottle Shop',
          location: { lat: 37.7815, lng: -122.4162 },
          openingHours: 'Mo-Su 09:00-23:00', // Closes 11:00 PM (15m left)
          address: '412 O’Farrell St',
          category: 'alcohol',
          demoRoute: { durationSeconds: 360, distanceMeters: 1100, trafficDelaySeconds: 60, includesTraffic: true, source: 'Simulated Traffic' },
          // Arrives 10:51 PM + 10m buffer = 11:01 PM >= 11:00 PM -> REJECTED!
        },
        {
          id: 'demo-2',
          name: 'Port Royal Wine & Spirits',
          location: { lat: 37.7685, lng: -122.4290 },
          openingHours: 'Mo-Su 10:00-00:00', // Closes Midnight
          address: '890 Valencia St',
          category: 'alcohol',
          demoRoute: { durationSeconds: 540, distanceMeters: 2300, trafficDelaySeconds: 0, includesTraffic: true, source: 'Simulated Traffic' },
          // Arrives 10:54 PM + 10m buffer = 11:04 PM < 12:00 AM -> SELECTED!
        },
        {
          id: 'demo-3',
          name: 'Marina Barrel & Co.',
          location: { lat: 37.7990, lng: -122.4350 },
          openingHours: 'Mo-Su 10:00-22:00', // Already closed
          address: '2110 Chestnut St',
          category: 'alcohol',
          demoRoute: { durationSeconds: 780, distanceMeters: 3900, trafficDelaySeconds: 0, includesTraffic: true, source: 'Simulated Traffic' },
        },
      ],
    };
  }

  if (scenarioKey === 'traffic-detour') {
    const now = createTodayAt(21, 30);
    return {
      label: 'Traffic & ETA Re-ordering',
      origin,
      now,
      stores: [
        {
          id: 'demo-t1',
          name: 'Harbor Bridge Spirits',
          location: { lat: 37.7800, lng: -122.4120 }, // Closest straight-line (~0.85 km)
          openingHours: 'Mo-Su 09:00-22:00',
          address: '185 Embarcadero',
          category: 'alcohol',
          // Heavy gridlock: 22 min drive -> arrives 21:52 + 10m = 22:02 >= 22:00!
          demoRoute: { durationSeconds: 1320, distanceMeters: 1900, trafficDelaySeconds: 780, includesTraffic: true, source: 'Simulated Traffic' },
        },
        {
          id: 'demo-t2',
          name: 'Noe Valley Reserve',
          location: { lat: 37.7565, lng: -122.4310 }, // Farther straight-line (~2.3 km)
          openingHours: 'Mo-Su 10:00-23:30',
          address: '3912 24th St',
          category: 'alcohol',
          // Clear road: 7 min drive -> wins by ETA & reachability!
          demoRoute: { durationSeconds: 420, distanceMeters: 2600, trafficDelaySeconds: 0, includesTraffic: true, source: 'Simulated Traffic' },
        },
      ],
    };
  }

  if (scenarioKey === 'overnight') {
    // 01:15 AM local time on a Saturday morning (yesterday = Friday)
    const now = createNextSaturdayAt(1, 15);
    return {
      label: 'Overnight Past-Midnight Schedule',
      origin,
      now,
      stores: [
        {
          id: 'demo-o1',
          name: 'Corner Cellars',
          location: { lat: 37.7780, lng: -122.4230 },
          openingHours: null, // Unknown hours -> never assume open!
          address: '620 Polk St',
          category: 'alcohol',
          demoRoute: { durationSeconds: 240, distanceMeters: 750, trafficDelaySeconds: 0, includesTraffic: false, source: 'Simulated' },
        },
        {
          id: 'demo-o2',
          name: 'Tortuga Midnight Rum',
          location: { lat: 37.7642, lng: -122.4198 },
          openingHours: 'Mo-Th 11:00-23:00; Fr-Sa 11:00-02:30; Su 12:00-22:00',
          address: '1540 Mission St',
          category: 'alcohol',
          demoRoute: { durationSeconds: 480, distanceMeters: 1850, trafficDelaySeconds: 0, includesTraffic: false, source: 'Simulated' },
        },
      ],
    };
  }

  // 'all-closed'
  const now = createTodayAt(23, 55);
  return {
    label: 'All Stores Closed / Unreachable',
    origin,
    now,
    stores: [
      {
        id: 'demo-c1',
        name: 'Quarterdeck Liquors',
        location: { lat: 37.7795, lng: -122.4150 },
        openingHours: 'Mo-Su 09:00-23:00',
        address: '301 Taylor St',
        category: 'alcohol',
        demoRoute: { durationSeconds: 300, distanceMeters: 850, trafficDelaySeconds: 0, includesTraffic: false, source: 'Simulated' },
      },
      {
        id: 'demo-c2',
        name: 'Siren Spirits',
        location: { lat: 37.7710, lng: -122.4265 },
        openingHours: 'Mo-Su 10:00-00:00', // Closes in 5 min, 6 min drive!
        address: '712 Gough St',
        category: 'alcohol',
        demoRoute: { durationSeconds: 360, distanceMeters: 1300, trafficDelaySeconds: 0, includesTraffic: false, source: 'Simulated' },
      },
      {
        id: 'demo-c3',
        name: 'Uncharted Provisions',
        location: { lat: 37.7690, lng: -122.4110 },
        openingHours: null,
        address: '980 Howard St',
        category: 'alcohol',
        demoRoute: { durationSeconds: 420, distanceMeters: 1600, trafficDelaySeconds: 0, includesTraffic: false, source: 'Simulated' },
      },
    ],
  };
}

function createTodayAt(hour, minute) {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  return d;
}

function createNextSaturdayAt(hour, minute) {
  const d = new Date();
  const day = d.getDay();
  const diffToSat = (6 - day + 7) % 7;
  d.setDate(d.getDate() + diffToSat);
  d.setHours(hour, minute, 0, 0);
  return d;
}
