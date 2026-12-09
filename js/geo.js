/**
 * Geographic calculations, bearing math, formatting, and browser geolocation helpers.
 */

const EARTH_RADIUS_M = 6371000;
const toRad = (deg) => (deg * Math.PI) / 180;
const toDeg = (rad) => (rad * 180) / Math.PI;

/**
 * Straight-line Haversine distance in meters between two { lat, lng } coordinates.
 */
export function haversineMeters(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Initial compass bearing in degrees [0, 360) from `from` to `to`.
 */
export function computeBearing(from, to) {
  const lat1 = toRad(from.lat);
  const lat2 = toRad(to.lat);
  const dLng = toRad(to.lng - from.lng);

  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  const brng = toDeg(Math.atan2(y, x));
  return (brng + 360) % 360;
}

/**
 * 8-point or 16-point cardinal label for a bearing in degrees.
 */
export function bearingToCardinal(deg) {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const idx = Math.round(((deg % 360) / 45)) % 8;
  return dirs[idx];
}

/**
 * Format distance meters cleanly into metric ('km') or imperial ('mi').
 * Returns { value, unit, text } for prominent central typography.
 */
export function formatDistance(meters, unitSystem = 'km') {
  if (!Number.isFinite(meters) || meters < 0) {
    return { value: '—', unit: '', text: '—' };
  }

  if (unitSystem === 'mi') {
    const miles = meters / 1609.344;
    if (miles < 0.1) {
      const feet = Math.round((meters * 3.28084) / 10) * 10;
      return { value: String(feet), unit: 'ft', text: `${feet} ft` };
    }
    const formatted = miles < 10 ? miles.toFixed(1) : Math.round(miles).toString();
    return { value: formatted, unit: 'mi', text: `${formatted} mi` };
  }

  if (meters < 1000) {
    const rounded = Math.max(10, Math.round(meters / 10) * 10);
    return { value: String(rounded), unit: 'm', text: `${rounded} m` };
  }
  const km = meters / 1000;
  const formatted = km < 10 ? km.toFixed(1) : Math.round(km).toString();
  return { value: formatted, unit: 'km', text: `${formatted} km` };
}

/**
 * Format seconds into compact driving ETA text.
 */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const totalMin = Math.max(1, Math.round(seconds / 60));
  if (totalMin < 60) return `${totalMin} min`;
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins === 0 ? `${hrs} hr` : `${hrs} hr ${mins} min`;
}

/**
 * Promisified browser geolocation lookup.
 */
export function getCurrentPosition(options = {}) {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(new Error('Geolocation is not supported by this browser.'));
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        resolve({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          heading: pos.coords.heading,
        });
      },
      (err) => {
        const messages = {
          1: 'Location access was denied. Enable GPS permissions or try Demo Mode.',
          2: 'Unable to determine your GPS position right now.',
          3: 'GPS location request timed out.',
        };
        reject(new Error(messages[err.code] || err.message || 'Location lookup failed.'));
      },
      {
        enableHighAccuracy: true,
        timeout: 12000,
        maximumAge: 30000,
        ...options,
      }
    );
  });
}
