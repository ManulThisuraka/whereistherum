import { evaluateStoreHours, formatLocalTime } from './hours.js';
import { computeBearing, haversineMeters } from './geo.js';

/**
 * Intelligent Store Selection Engine.
 *
 * Evaluates nearby liquor stores against live/local opening hours, driving ETA
 * (with traffic where supported), and a configurable safety buffer.
 * Sorts by actual driving ETA (not straight-line distance) before selecting the
 * nearest store the user can reliably reach before closing.
 */
export async function selectReachableStore({
  currentLocation,
  stores,
  getDrivingETA,
  getBatchDrivingETAs,
  now = new Date(),
  safetyBufferMinutes = 10,
  timeZone,
  maxCandidates = 18,
}) {
  const bufferMin = Math.max(0, Number(safetyBufferMinutes) || 0);
  const bufferMs = bufferMin * 60 * 1000;
  const currentMs = now.getTime();
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;

  if (!stores || stores.length === 0) {
    return {
      recommended: null,
      nearestChecked: null,
      skippedCloserStores: [],
      evaluatedStores: [],
      explanation: null,
      emptyReason: 'No nearby liquor stores were found in your area.',
    };
  }

  // 1. Pre-filter & pre-sort by straight-line distance strictly to cap routing API calls.
  const preSorted = stores
    .map((store) => ({
      ...store,
      straightLineMeters: haversineMeters(currentLocation, store.location),
      bearingDegrees: computeBearing(currentLocation, store.location),
    }))
    .sort((a, b) => a.straightLineMeters - b.straightLineMeters)
    .slice(0, maxCandidates);

  // 2. Fetch actual driving distance & ETA (single batch call if provider supports it).
  let routesById = new Map();
  if (typeof getBatchDrivingETAs === 'function') {
    routesById = await getBatchDrivingETAs(currentLocation, preSorted);
  } else if (typeof getDrivingETA === 'function') {
    const entries = await Promise.all(
      preSorted.map(async (store) => {
        try {
          const route = await getDrivingETA(currentLocation, store.location, store);
          return [store.id, route];
        } catch {
          return [store.id, null];
        }
      })
    );
    routesById = new Map(entries);
  }

  // 3. Combine route metrics + hours evaluation, then sort by ACTUAL driving ETA
  //    (with driving distance as tie-breaker; unroutable stores fall to the end).
  const enriched = preSorted.map((store) => {
    const route = routesById.get(store.id) || null;
    const hours = evaluateStoreHours(store.openingHours, now, tz);

    const hasValidRoute =
      route &&
      Number.isFinite(route.durationSeconds) &&
      route.durationSeconds >= 0 &&
      Number.isFinite(route.distanceMeters);

    const durationSeconds = hasValidRoute ? route.durationSeconds : Infinity;
    const distanceMeters = hasValidRoute ? route.distanceMeters : store.straightLineMeters;
    const arrivalTime = hasValidRoute ? new Date(currentMs + durationSeconds * 1000) : null;
    const arrivalWithBuffer = hasValidRoute
      ? new Date(currentMs + durationSeconds * 1000 + bufferMs)
      : null;

    let reachable = false;
    let rejectionCode = null;
    let rejectionReason = null;

    if (!hasValidRoute) {
      rejectionCode = 'no_route';
      rejectionReason = 'Driving route unavailable';
    } else if (hours.status === 'unknown') {
      // Never assume a store is open when operating hours are unknown.
      rejectionCode = 'unknown_hours';
      rejectionReason = 'Operating hours unknown';
    } else if (!hours.isOpen) {
      rejectionCode = 'closed';
      rejectionReason = hours.nextOpenTime
        ? `Closed · Opens ${formatLocalTime(hours.nextOpenTime, tz)}`
        : 'Currently closed';
    } else if (!hours.is24x7 && hours.closingTime) {
      if (arrivalWithBuffer.getTime() < hours.closingTime.getTime()) {
        reachable = true;
      } else if (arrivalTime.getTime() < hours.closingTime.getTime()) {
        rejectionCode = 'buffer_missed';
        rejectionReason = `Closes at ${formatLocalTime(hours.closingTime, tz)} (within ${bufferMin} min safety buffer)`;
      } else {
        rejectionCode = 'closes_before_arrival';
        rejectionReason = `Closes at ${formatLocalTime(hours.closingTime, tz)} before arrival (${formatLocalTime(arrivalTime, tz)})`;
      }
    } else if (hours.is24x7) {
      reachable = true;
    }

    const minutesUntilClose =
      hours.closingTime && arrivalTime
        ? Math.round((hours.closingTime.getTime() - arrivalTime.getTime()) / 60000)
        : null;

    return {
      ...store,
      route: hasValidRoute ? route : null,
      durationSeconds: hasValidRoute ? durationSeconds : null,
      distanceMeters,
      trafficDelaySeconds: hasValidRoute ? route.trafficDelaySeconds || 0 : 0,
      includesTraffic: Boolean(hasValidRoute && route.includesTraffic),
      hours,
      isOpen: hours.isOpen,
      closingTime: hours.closingTime,
      arrivalTime,
      arrivalWithBuffer,
      minutesUntilClose,
      reachable,
      rejectionCode,
      rejectionReason,
    };
  });

  // Sort by actual driving ETA first, then driving distance, then straight-line distance.
  const sortedByETA = enriched.slice().sort((a, b) => {
    const etaA = a.durationSeconds ?? Infinity;
    const etaB = b.durationSeconds ?? Infinity;
    if (etaA !== etaB) return etaA - etaB;
    if (a.distanceMeters !== b.distanceMeters) return a.distanceMeters - b.distanceMeters;
    return a.straightLineMeters - b.straightLineMeters;
  });

  // 4. Core selection loop: pick the first reachable store in ETA-sorted order.
  let recommended = null;
  const skippedCloserStores = [];

  for (const candidate of sortedByETA) {
    if (candidate.reachable) {
      recommended = candidate;
      break;
    }
    skippedCloserStores.push(candidate);
  }

  const nearestChecked = sortedByETA[0] || null;
  let explanation = null;
  let emptyReason = null;

  if (recommended && skippedCloserStores.length > 0) {
    const closesTooSoon = skippedCloserStores.find(
      (s) => s.rejectionCode === 'closes_before_arrival' || s.rejectionCode === 'buffer_missed'
    );
    const closedStore = skippedCloserStores.find((s) => s.rejectionCode === 'closed');
    const unknownStore = skippedCloserStores.find((s) => s.rejectionCode === 'unknown_hours');

    if (closesTooSoon) {
      explanation = `The nearest store (${closesTooSoon.name}) closes before you arrive. Here's the next closest option you can reach.`;
    } else if (closedStore) {
      explanation = `The nearest store (${closedStore.name}) is currently closed. Here's the next closest open option you can reach.`;
    } else if (unknownStore) {
      explanation = `The nearest store (${unknownStore.name}) has unverified hours. Here's the closest verified open store.`;
    }
  }

  if (!recommended) {
    const anyClosesTooSoon = sortedByETA.some(
      (s) => s.rejectionCode === 'closes_before_arrival' || s.rejectionCode === 'buffer_missed'
    );
    const anyUnknownOnly = sortedByETA.every((s) => s.rejectionCode === 'unknown_hours');
    if (anyClosesTooSoon) {
      emptyReason = `Every nearby open store closes before you could arrive (including your ${bufferMin} min buffer).`;
    } else if (anyUnknownOnly) {
      emptyReason =
        'Nearby liquor stores lack verified opening hours, so none can be guaranteed open right now.';
    } else {
      emptyReason = 'No nearby liquor stores are open and reachable right now.';
    }
  }

  return {
    recommended,
    nearestChecked,
    skippedCloserStores,
    evaluatedStores: sortedByETA,
    explanation,
    emptyReason,
    safetyBufferMinutes: bufferMin,
    timeZone: tz,
  };
}
