import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateStoreHours } from '../public/js/hours.js';
import { computeBearing, formatDistance } from '../public/js/geo.js';
import { selectReachableStore } from '../public/js/selector.js';

test('Unknown or missing hours never assumed open', () => {
  for (const val of [null, undefined, '', 'unknown', '24/7 maybe', '10:00+', { periods: [] }]) {
    const res = evaluateStoreHours(val, new Date('2026-12-09T18:00:00Z'), 'UTC');
    assert.equal(res.isOpen, false);
    assert.equal(res.status, 'unknown');
  }
});

test('24/7 OSM and Google Places formats are always open', () => {
  const osm = evaluateStoreHours('24/7', new Date('2026-12-09T03:30:00Z'), 'UTC');
  assert.equal(osm.isOpen, true);
  assert.equal(osm.is24x7, true);

  const google24 = evaluateStoreHours(
    { periods: [{ open: { day: 0, hour: 0, minute: 0 } }] },
    new Date('2026-12-09T03:30:00Z'),
    'UTC'
  );
  assert.equal(google24.isOpen, true);
  assert.equal(google24.is24x7, true);
});

test('Google Places overnight periods (Fri 11:00 -> Sat 02:30) evaluated after midnight', () => {
  const googleHours = {
    periods: [
      { open: { day: 5, hour: 11, minute: 0 }, close: { day: 6, hour: 2, minute: 30 } },
    ],
  };

  // Saturday 01:15 UTC
  const openRes = evaluateStoreHours(googleHours, new Date('2026-12-12T01:15:00Z'), 'UTC');
  assert.equal(openRes.isOpen, true);
  assert.equal(openRes.closingTime.toISOString(), '2026-12-12T02:30:00.000Z');

  // Saturday 02:45 UTC
  const closedRes = evaluateStoreHours(googleHours, new Date('2026-12-12T02:45:00Z'), 'UTC');
  assert.equal(closedRes.isOpen, false);
});

test('Midnight closing (00:00 / 24:00) handled properly', () => {
  const now = new Date('2026-12-09T23:45:00Z');
  const res = evaluateStoreHours('Mo-Su 10:00-00:00', now, 'UTC');
  assert.equal(res.isOpen, true);
  assert.equal(res.closingTime.toISOString(), '2026-12-10T00:00:00.000Z');

  const res24 = evaluateStoreHours('Mo-Su 10:00-24:00', now, 'UTC');
  assert.equal(res24.isOpen, true);
  assert.equal(res24.closingTime.toISOString(), '2026-12-10T00:00:00.000Z');
});

test('Timezone evaluation respects target timezone', () => {
  const instant = new Date('2026-12-10T03:30:00Z'); // 22:30 EST
  const ny = evaluateStoreHours('Mo-Su 09:00-23:00', instant, 'America/New_York');
  assert.equal(ny.isOpen, true);

  const utc = evaluateStoreHours('Mo-Su 09:00-23:00', instant, 'UTC');
  assert.equal(utc.isOpen, false);
});

test('Selector skips nearest store closing within safety buffer and selects next store', async () => {
  const origin = { lat: 37.7749, lng: -122.4194 };
  const now = new Date('2026-12-09T22:45:00Z');
  const stores = [
    {
      id: 's1',
      name: 'Closest Liquor',
      location: { lat: 37.778, lng: -122.4194 },
      openingHours: {
        periods: [{ open: { day: 3, hour: 9, minute: 0 }, close: { day: 3, hour: 23, minute: 0 } }],
      },
    },
    {
      id: 's2',
      name: 'Second Best Rum',
      location: { lat: 37.79, lng: -122.4194 },
      openingHours: {
        periods: [{ open: { day: 3, hour: 9, minute: 0 }, close: { day: 4, hour: 0, minute: 0 } }],
      },
    },
  ];

  const routes = {
    s1: { durationSeconds: 360, distanceMeters: 800, includesTraffic: true, trafficDelaySeconds: 60 },
    s2: { durationSeconds: 600, distanceMeters: 2200, includesTraffic: true, trafficDelaySeconds: 0 },
  };

  const res = await selectReachableStore({
    currentLocation: origin,
    stores,
    getDrivingETA: async (_o, _d, s) => routes[s.id],
    now,
    safetyBufferMinutes: 10,
    timeZone: 'UTC',
  });

  assert.equal(res.recommended?.id, 's2');
  assert.ok(res.explanation?.includes('Closest Liquor'));

  const resNoBuffer = await selectReachableStore({
    currentLocation: origin,
    stores,
    getDrivingETA: async (_o, _d, s) => routes[s.id],
    now,
    safetyBufferMinutes: 0,
    timeZone: 'UTC',
  });
  assert.equal(resNoBuffer.recommended?.id, 's1');
});

test('Selector orders by actual driving ETA rather than straight-line distance', async () => {
  const origin = { lat: 37.7749, lng: -122.4194 };
  const now = new Date('2026-12-09T18:00:00Z');
  const stores = [
    {
      id: 'close-straight-slow-eta',
      name: 'Bridge Gridlock Wine',
      location: { lat: 37.776, lng: -122.4194 },
      openingHours: 'Mo-Su 09:00-23:00',
    },
    {
      id: 'farther-straight-fast-eta',
      name: 'Expressway Spirits',
      location: { lat: 37.795, lng: -122.4194 },
      openingHours: 'Mo-Su 09:00-23:00',
    },
  ];
  const routes = {
    'close-straight-slow-eta': { durationSeconds: 1200, distanceMeters: 4500 },
    'farther-straight-fast-eta': { durationSeconds: 300, distanceMeters: 2500 },
  };

  const res = await selectReachableStore({
    currentLocation: origin,
    stores,
    getDrivingETA: async (_o, _d, s) => routes[s.id],
    now,
    safetyBufferMinutes: 10,
    timeZone: 'UTC',
  });

  assert.equal(res.recommended?.id, 'farther-straight-fast-eta');
});

test('Selector returns null with clear reason when no store is reachable', async () => {
  const origin = { lat: 37.7749, lng: -122.4194 };
  const now = new Date('2026-12-09T23:55:00Z');
  const stores = [
    { id: 'a', name: 'A', location: { lat: 37.78, lng: -122.42 }, openingHours: 'Mo-Su 09:00-22:00' },
    { id: 'b', name: 'B', location: { lat: 37.79, lng: -122.42 }, openingHours: null },
  ];
  const res = await selectReachableStore({
    currentLocation: origin,
    stores,
    getDrivingETA: async () => ({ durationSeconds: 300, distanceMeters: 1000 }),
    now,
    safetyBufferMinutes: 10,
    timeZone: 'UTC',
  });
  assert.equal(res.recommended, null);
  assert.ok(res.emptyReason.length > 0);
});

test('Bearing and formatting utilities', () => {
  const north = computeBearing({ lat: 37, lng: -122 }, { lat: 38, lng: -122 });
  assert.ok(north < 1 || north > 359);
  assert.equal(formatDistance(450, 'km').text, '450 m');
  assert.equal(formatDistance(1420, 'km').text, '1.4 km');
  assert.equal(formatDistance(1609.344, 'mi').text, '1.0 mi');
});
