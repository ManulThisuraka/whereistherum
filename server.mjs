import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

loadDotEnv(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT) || 3000;
const GOOGLE_MAPS_API_KEY = (process.env.GOOGLE_MAPS_API_KEY || '').trim();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function loadDotEnv(envPath) {
  try {
    if (!fs.existsSync(envPath)) return;
    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore unreadable .env
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > 1024 * 64) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function parseGoogleDuration(durationStr) {
  if (typeof durationStr !== 'string') return null;
  const match = durationStr.match(/^(\d+(?:\.\d+)?)s$/);
  return match ? Math.round(Number(match[1])) : null;
}

function normalizeGooglePlace(place) {
  if (!place?.location) return null;
  if (place.businessStatus && place.businessStatus !== 'OPERATIONAL') return null;

  const hoursObj = place.currentOpeningHours || place.regularOpeningHours || null;
  const openingHours =
    hoursObj && Array.isArray(hoursObj.periods) && hoursObj.periods.length > 0
      ? { periods: hoursObj.periods }
      : null;

  return {
    id: `gplaces-${place.id}`,
    name: place.displayName?.text || 'Liquor Store',
    location: {
      lat: place.location.latitude,
      lng: place.location.longitude,
    },
    address: place.shortFormattedAddress || place.formattedAddress || '',
    openingHours,
    utcOffsetMinutes: Number.isFinite(place.utcOffsetMinutes) ? place.utcOffsetMinutes : null,
    category: 'liquor_store',
    source: 'Google Places',
  };
}

async function handleNearbyStores(reqUrl, res) {
  if (!GOOGLE_MAPS_API_KEY) {
    return sendJson(res, 503, {
      error: 'Google Maps API key is not configured on the server.',
      code: 'GOOGLE_KEY_MISSING',
    });
  }

  const lat = Number(reqUrl.searchParams.get('lat'));
  const lng = Number(reqUrl.searchParams.get('lng'));
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return sendJson(res, 400, { error: 'Valid lat and lng query parameters are required.' });
  }

  const fieldMask = [
    'places.id',
    'places.displayName',
    'places.formattedAddress',
    'places.shortFormattedAddress',
    'places.location',
    'places.regularOpeningHours',
    'places.currentOpeningHours',
    'places.businessStatus',
    'places.utcOffsetMinutes',
  ].join(',');

  const radii = [5000, 15000, 30000];
  let collected = [];

  for (const radius of radii) {
    const response = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': GOOGLE_MAPS_API_KEY,
        'X-Goog-FieldMask': fieldMask,
      },
      body: JSON.stringify({
        includedTypes: ['liquor_store'],
        maxResultCount: 20,
        rankPreference: 'DISTANCE',
        locationRestriction: {
          circle: {
            center: { latitude: lat, longitude: lng },
            radius,
          },
        },
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      return sendJson(res, response.status, {
        error: data.error?.message || 'Google Places API error',
        code: 'GOOGLE_PLACES_ERROR',
      });
    }

    const places = Array.isArray(data.places) ? data.places : [];
    collected = places.map(normalizeGooglePlace).filter(Boolean);
    if (collected.length >= 3) {
      return sendJson(res, 200, {
        provider: 'google',
        radiusMeters: radius,
        stores: collected,
      });
    }
  }

  // Fallback text search if strict liquor_store type returned < 3 nearby
  if (collected.length === 0) {
    const response = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': GOOGLE_MAPS_API_KEY,
        'X-Goog-FieldMask': fieldMask,
      },
      body: JSON.stringify({
        textQuery: 'liquor store',
        maxResultCount: 15,
        locationBias: {
          circle: {
            center: { latitude: lat, longitude: lng },
            radius: 30000,
          },
        },
      }),
    });
    const data = await response.json();
    if (response.ok && Array.isArray(data.places)) {
      collected = data.places.map(normalizeGooglePlace).filter(Boolean);
    }
  }

  return sendJson(res, 200, {
    provider: 'google',
    radiusMeters: 30000,
    stores: collected,
  });
}

async function handleRouteMatrix(req, res) {
  if (!GOOGLE_MAPS_API_KEY) {
    return sendJson(res, 503, {
      error: 'Google Maps API key is not configured on the server.',
      code: 'GOOGLE_KEY_MISSING',
    });
  }

  const body = await readJsonBody(req);
  const origin = body?.origin;
  const destinations = Array.isArray(body?.destinations) ? body.destinations.slice(0, 25) : [];

  if (
    !origin ||
    !Number.isFinite(origin.lat) ||
    !Number.isFinite(origin.lng) ||
    destinations.length === 0
  ) {
    return sendJson(res, 400, { error: 'Valid origin and non-empty destinations are required.' });
  }

  const response = await fetch(
    'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': GOOGLE_MAPS_API_KEY,
        'X-Goog-FieldMask':
          'originIndex,destinationIndex,status,condition,distanceMeters,duration,staticDuration',
      },
      body: JSON.stringify({
        origins: [
          {
            waypoint: {
              location: {
                latLng: { latitude: origin.lat, longitude: origin.lng },
              },
            },
          },
        ],
        destinations: destinations.map((d) => ({
          waypoint: {
            location: {
              latLng: { latitude: d.lat, longitude: d.lng },
            },
          },
        })),
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
      }),
    }
  );

  const data = await response.json();
  if (!response.ok) {
    return sendJson(res, response.status, {
      error: data.error?.message || 'Google Routes API error',
      code: 'GOOGLE_ROUTES_ERROR',
    });
  }

  const elements = Array.isArray(data) ? data : [];
  const routes = [];

  for (const el of elements) {
    const dest = destinations[el.destinationIndex];
    if (!dest || el.condition !== 'ROUTE_EXISTS') continue;

    const durationSeconds = parseGoogleDuration(el.duration);
    const staticSeconds = parseGoogleDuration(el.staticDuration);
    const distanceMeters = el.distanceMeters;

    if (!Number.isFinite(durationSeconds) || !Number.isFinite(distanceMeters)) continue;

    const trafficDelaySeconds = Number.isFinite(staticSeconds)
      ? Math.max(0, durationSeconds - staticSeconds)
      : 0;

    routes.push({
      id: dest.id,
      durationSeconds,
      distanceMeters,
      trafficDelaySeconds,
      includesTraffic: true,
      source: 'Google Maps Traffic',
    });
  }

  return sendJson(res, 200, { provider: 'google', routes });
}

async function handleStatic(reqUrl, res) {
  let reqPath = decodeURIComponent(reqUrl.pathname);
  if (reqPath === '/') reqPath = '/index.html';

  const resolved = path.resolve(PUBLIC_DIR, `.${reqPath}`);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fsp.stat(resolved);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    });
    fs.createReadStream(resolved).pipe(res);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && reqUrl.pathname === '/api/capabilities') {
      return sendJson(res, 200, {
        googleMapsEnabled: Boolean(GOOGLE_MAPS_API_KEY),
        provider: GOOGLE_MAPS_API_KEY ? 'google' : 'osm',
      });
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/stores') {
      return await handleNearbyStores(reqUrl, res);
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/routes') {
      return await handleRouteMatrix(req, res);
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      return await handleStatic(reqUrl, res);
    }

    res.writeHead(405);
    res.end('Method not allowed');
  } catch (err) {
    sendJson(res, 500, { error: err.message || 'Internal server error' });
  }
});

server.listen(PORT, () => {
  const modeLabel = GOOGLE_MAPS_API_KEY
    ? 'Google Maps Places + Live Traffic Routes'
    : 'OpenStreetMap + OSRM fallback (set GOOGLE_MAPS_API_KEY in .env to enable Google Maps)';
  console.log(`Where Is the Rum? running at http://localhost:${PORT} [${modeLabel}]`);
});
