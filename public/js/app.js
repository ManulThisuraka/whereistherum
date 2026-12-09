import {
  bearingToCardinal,
  computeBearing,
  formatDistance,
  formatDuration,
  getCurrentPosition,
} from './geo.js';
import { formatLocalTime } from './hours.js';
import {
  fetchNearbyStoresGoogle,
  fetchNearbyStoresOverpass,
  getGoogleBatchETAs,
  getOSRMBatchETAs,
  getServerCapabilities,
} from './providers.js';
import { selectReachableStore } from './selector.js';

const SETTINGS_STORAGE_KEY = 'whereistherum_settings_v1';

const DEFAULT_SETTINGS = {
  safetyBufferMinutes: 10,
  unitSystem: 'km',
};

const state = {
  settings: loadSettings(),
  capabilities: { googleMapsEnabled: false, provider: 'osm' },
  location: null,
  rawStores: [],
  selectionResult: null,
  deviceHeading: null,
  gpsHeading: null,
  locationWatchId: null,
  sensorActive: false,
  ringAngle: 0,
  needleAngle: 0,
  loading: false,
};

const el = {
  refreshBtn: document.getElementById('refreshBtn'),
  settingsBtn: document.getElementById('settingsBtn'),
  compassTicks: document.getElementById('compassTicks'),
  compassRing: document.getElementById('compassRing'),
  targetNeedle: document.getElementById('targetNeedle'),
  bearingReadout: document.getElementById('bearingReadout'),
  distanceVal: document.getElementById('distanceVal'),
  distanceUnit: document.getElementById('distanceUnit'),
  etaReadout: document.getElementById('etaReadout'),
  compassSensorBtn: document.getElementById('compassSensorBtn'),
  compassSensorLabel: document.getElementById('compassSensorLabel'),

  statusDot: document.getElementById('statusDot'),
  statusText: document.getElementById('statusText'),
  storeName: document.getElementById('storeName'),
  storeSubline: document.getElementById('storeSubline'),
  explanationStrip: document.getElementById('explanationStrip'),
  explanationText: document.getElementById('explanationText'),

  valArrives: document.getElementById('valArrives'),
  valCloses: document.getElementById('valCloses'),
  valBuffer: document.getElementById('valBuffer'),
  valMargin: document.getElementById('valMargin'),

  directionsBtn: document.getElementById('directionsBtn'),
  storesCheckedBtn: document.getElementById('storesCheckedBtn'),

  storesModal: document.getElementById('storesModal'),
  closeStoresModal: document.getElementById('closeStoresModal'),
  storesList: document.getElementById('storesList'),

  settingsModal: document.getElementById('settingsModal'),
  closeSettingsModal: document.getElementById('closeSettingsModal'),
  bufferMinus: document.getElementById('bufferMinus'),
  bufferPlus: document.getElementById('bufferPlus'),
  bufferDisplay: document.getElementById('bufferDisplay'),
  unitKm: document.getElementById('unitKm'),
  unitMi: document.getElementById('unitMi'),
  providerStatusDesc: document.getElementById('providerStatusDesc'),
  providerStatusPill: document.getElementById('providerStatusPill'),
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      safetyBufferMinutes: Number.isFinite(parsed.safetyBufferMinutes)
        ? Math.min(60, Math.max(0, parsed.safetyBufferMinutes))
        : 10,
      unitSystem: parsed.unitSystem === 'mi' ? 'mi' : 'km',
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(state.settings));
  } catch {
    // Ignore storage errors in private browsing
  }
}

/**
 * Draw precision Apple Compass degree ticks & minor degree labels on the SVG ring.
 */
function buildCompassDial() {
  const ns = 'http://www.w3.org/2000/svg';
  const cx = 160;
  const cy = 160;
  const outerR = 142;

  for (let deg = 0; deg < 360; deg += 5) {
    const isMajor = deg % 30 === 0;
    const isCardinal = deg % 90 === 0;
    const innerR = isMajor ? outerR - 11 : outerR - 6;
    const rad = ((deg - 90) * Math.PI) / 180;

    const line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', (cx + innerR * Math.cos(rad)).toFixed(2));
    line.setAttribute('y1', (cy + innerR * Math.sin(rad)).toFixed(2));
    line.setAttribute('x2', (cx + outerR * Math.cos(rad)).toFixed(2));
    line.setAttribute('y2', (cy + outerR * Math.sin(rad)).toFixed(2));
    line.setAttribute('class', isMajor ? 'tick-major' : 'tick-minor');
    el.compassTicks.appendChild(line);

    if (isMajor && !isCardinal) {
      const labelR = outerR - 23;
      const text = document.createElementNS(ns, 'text');
      text.setAttribute('x', (cx + labelR * Math.cos(rad)).toFixed(2));
      text.setAttribute('y', (cy + labelR * Math.sin(rad) + 3).toFixed(2));
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('class', 'tick-degree-label');
      text.textContent = String(deg);
      el.compassTicks.appendChild(text);
    }
  }
}

/**
 * Compute continuous shortest rotation angle to avoid 359° -> 0° spin artifacts.
 */
function shortestTargetAngle(current, target) {
  const delta = ((((target - current) % 360) + 540) % 360) - 180;
  return current + delta;
}

function updateCompassVisuals(bearingDegrees) {
  const heading = Number.isFinite(state.deviceHeading)
    ? state.deviceHeading
    : state.gpsHeading;
  if (Number.isFinite(heading)) {
    state.ringAngle = shortestTargetAngle(state.ringAngle, -heading);
    el.compassRing.style.transform = `rotate(${state.ringAngle.toFixed(1)}deg)`;
  } else {
    state.ringAngle = shortestTargetAngle(state.ringAngle, 0);
    el.compassRing.style.transform = `rotate(${state.ringAngle.toFixed(1)}deg)`;
  }

  if (Number.isFinite(bearingDegrees)) {
    state.needleAngle = shortestTargetAngle(state.needleAngle, bearingDegrees);
    el.targetNeedle.style.transform = `rotate(${state.needleAngle.toFixed(1)}deg)`;
    el.targetNeedle.classList.add('active');
    const rounded = Math.round(bearingDegrees) % 360;
    const card = bearingToCardinal(rounded);
    el.bearingReadout.textContent = `${rounded}° ${card}`;
  } else {
    el.targetNeedle.classList.remove('active');
    el.bearingReadout.textContent = '—';
  }
}

function buildDirectionsUrl(destination, origin) {
  const daddr = `${destination.lat},${destination.lng}`;
  const saddr = origin ? `&origin=${origin.lat},${origin.lng}` : '';
  return `https://www.google.com/maps/dir/?api=1${saddr}&destination=${daddr}&travelmode=driving`;
}

function updateTrackedLocation(coords) {
  state.location = {
    lat: coords.latitude,
    lng: coords.longitude,
  };
  state.gpsHeading = Number.isFinite(coords.heading)
    ? coords.heading
    : null;

  const store = state.selectionResult?.recommended;
  if (store) {
    store.bearingDegrees = computeBearing(state.location, store.location);
    el.directionsBtn.href = buildDirectionsUrl(store.location, state.location);
    updateCompassVisuals(store.bearingDegrees);
  }
}

function startLocationWatch() {
  if (state.locationWatchId !== null || !('geolocation' in navigator)) return;

  state.locationWatchId = navigator.geolocation.watchPosition(
    (position) => updateTrackedLocation(position.coords),
    () => {
      el.statusText.textContent = 'Live location unavailable · refresh to retry';
    },
    {
      enableHighAccuracy: true,
      maximumAge: 5000,
      timeout: 12000,
    }
  );
}

function setLoadingState(message) {
  state.loading = true;
  el.refreshBtn.classList.add('spinning');
  el.statusDot.className = 'status-dot searching';
  el.statusText.textContent = message;
  el.storeName.textContent = 'Scanning Horizon…';
  el.storeSubline.textContent = '';
  el.explanationStrip.classList.add('hidden');
  el.directionsBtn.classList.add('disabled');
  el.directionsBtn.setAttribute('aria-disabled', 'true');
  el.distanceVal.textContent = '—';
  el.distanceUnit.textContent = '';
  el.etaReadout.textContent = message;
  updateCompassVisuals(null);
}

function setErrorState(message) {
  state.loading = false;
  el.refreshBtn.classList.remove('spinning');
  el.statusDot.className = 'status-dot closed';
  el.statusText.textContent = 'Location or network issue';
  el.storeName.textContent = 'Unable to Search';
  el.storeSubline.textContent = message;
  el.etaReadout.textContent = 'Unavailable';
  el.valArrives.textContent = '—';
  el.valCloses.textContent = '—';
  el.valMargin.textContent = '—';
  el.directionsBtn.classList.add('disabled');
  el.directionsBtn.setAttribute('aria-disabled', 'true');
  el.storesCheckedBtn.classList.add('hidden');
  updateCompassVisuals(null);
}

function renderSelection(result) {
  state.loading = false;
  state.selectionResult = result;
  el.refreshBtn.classList.remove('spinning');

  const { unitSystem, safetyBufferMinutes } = state.settings;
  el.valBuffer.textContent = `${safetyBufferMinutes} min`;

  const totalChecked = result.evaluatedStores.length;
  if (totalChecked > 0) {
    el.storesCheckedBtn.textContent = `Checked ${totalChecked} ${totalChecked === 1 ? 'store' : 'stores'} · View breakdown`;
    el.storesCheckedBtn.classList.remove('hidden');
  } else {
    el.storesCheckedBtn.classList.add('hidden');
  }

  const store = result.recommended;
  if (!store) {
    el.statusDot.className = 'status-dot closed';
    el.statusText.textContent = 'No reachable liquor stores';
    el.storeName.textContent = 'The Rum Remains Elusive';
    el.storeSubline.textContent = result.emptyReason || 'No open liquor stores can be reached before closing.';
    el.explanationStrip.classList.add('hidden');
    el.distanceVal.textContent = '0';
    el.distanceUnit.textContent = 'open';
    el.etaReadout.textContent = 'Try adjusting safety buffer';
    el.valArrives.textContent = '—';
    el.valCloses.textContent = '—';
    el.valMargin.textContent = '—';
    el.directionsBtn.classList.add('disabled');
    el.directionsBtn.setAttribute('aria-disabled', 'true');
    updateCompassVisuals(null);
    return;
  }

  const dist = formatDistance(store.distanceMeters, unitSystem);
  const etaText = formatDuration(store.durationSeconds);
  const arrivesStr = formatLocalTime(store.arrivalTime, result.timeZone);
  const closesStr = store.hours.is24x7
    ? '24/7'
    : formatLocalTime(store.closingTime, result.timeZone);

  const trafficSuffix =
    store.includesTraffic && store.trafficDelaySeconds >= 60
      ? ` (+${Math.round(store.trafficDelaySeconds / 60)}m traffic)`
      : '';

  el.distanceVal.textContent = dist.value;
  el.distanceUnit.textContent = dist.unit;
  el.etaReadout.textContent = `${etaText} drive${trafficSuffix}`;

  el.statusDot.className = 'status-dot open';
  el.statusText.textContent = store.hours.is24x7
    ? 'Open 24 Hours'
    : `Open · Closes ${closesStr}`;
  el.storeName.textContent = store.name;
  el.storeSubline.textContent = store.address || `${store.route?.source || 'Road route'}`;

  if (result.explanation) {
    el.explanationText.textContent = result.explanation;
    el.explanationStrip.classList.remove('hidden');
  } else {
    el.explanationStrip.classList.add('hidden');
  }

  el.valArrives.textContent = arrivesStr;
  el.valCloses.textContent = closesStr;
  el.valMargin.textContent = store.hours.is24x7
    ? 'Anytime'
    : `${store.minutesUntilClose} min`;

  el.directionsBtn.href = buildDirectionsUrl(store.location, state.location);
  el.directionsBtn.classList.remove('disabled');
  el.directionsBtn.removeAttribute('aria-disabled');

  updateCompassVisuals(store.bearingDegrees);
}

function renderStoresBreakdown() {
  const result = state.selectionResult;
  el.storesList.innerHTML = '';
  if (!result || result.evaluatedStores.length === 0) return;

  const { unitSystem } = state.settings;
  for (const s of result.evaluatedStores) {
    const li = document.createElement('li');
    li.className = 'store-row';

    const isPicked = result.recommended && result.recommended.id === s.id;
    const dist = formatDistance(s.distanceMeters, unitSystem);
    const eta = Number.isFinite(s.durationSeconds) ? formatDuration(s.durationSeconds) : 'No route';

    const left = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'store-row-name';
    title.textContent = s.name;

    const badge = document.createElement('span');
    badge.className = `store-row-badge ${isPicked ? 'picked' : 'skipped'}`;
    badge.textContent = isPicked ? 'Selected' : 'Skipped';
    title.appendChild(badge);

    const meta = document.createElement('div');
    meta.className = 'store-row-meta';
    if (isPicked) {
      meta.textContent = s.hours.is24x7
        ? `Open 24/7 · Arrives ${formatLocalTime(s.arrivalTime, result.timeZone)}`
        : `Arrives ${formatLocalTime(s.arrivalTime, result.timeZone)} · Closes ${formatLocalTime(s.closingTime, result.timeZone)} (${s.minutesUntilClose} min margin)`;
    } else {
      meta.textContent = s.rejectionReason || 'Unavailable';
    }

    left.appendChild(title);
    left.appendChild(meta);

    const right = document.createElement('div');
    right.className = 'store-row-eta';
    right.innerHTML = `${eta}<div class="store-row-dist">${dist.text}</div>`;

    li.appendChild(left);
    li.appendChild(right);
    el.storesList.appendChild(li);
  }
}

async function runLiveFlow() {
  try {
    setLoadingState('Acquiring GPS…');
    const pos = await getCurrentPosition();
    updateTrackedLocation({
      latitude: pos.lat,
      longitude: pos.lng,
      heading: pos.heading,
    });
    startLocationWatch();

    setLoadingState('Finding liquor stores…');
    const caps = await getServerCapabilities();
    state.capabilities = caps;
    syncProviderUI();

    let stores = [];
    let usedGoogleStores = false;
    if (caps.googleMapsEnabled) {
      try {
        const res = await fetchNearbyStoresGoogle(state.location);
        stores = res.stores;
        usedGoogleStores = true;
      } catch {
        // Fallback to OpenStreetMap if Google Places request fails transiently
      }
    }
    if (!usedGoogleStores) {
      const res = await fetchNearbyStoresOverpass(state.location);
      stores = res.stores;
    }
    state.rawStores = stores;

    if (stores.length === 0) {
      renderSelection({
        recommended: null,
        evaluatedStores: [],
        emptyReason: 'No liquor stores found within 30 km.',
      });
      return;
    }

    setLoadingState(
      caps.googleMapsEnabled ? 'Checking live traffic ETAs…' : 'Calculating driving ETAs…'
    );
    const getBatchDrivingETAs = async (origin, candidates) => {
      if (caps.googleMapsEnabled) {
        try {
          return await getGoogleBatchETAs(origin, candidates);
        } catch {
          // Graceful fallback to OSRM if Google Routes API is not enabled on key
        }
      }
      return getOSRMBatchETAs(origin, candidates);
    };

    const result = await selectReachableStore({
      currentLocation: state.location,
      stores,
      getBatchDrivingETAs,
      now: new Date(),
      safetyBufferMinutes: state.settings.safetyBufferMinutes,
    });

    renderSelection(result);
  } catch (err) {
    setErrorState(err.message || 'Unable to load nearby stores.');
  }
}

async function reevaluateCurrentData() {
  if (state.location && state.rawStores.length > 0) {
    await runLiveFlow();
  }
}

function syncProviderUI() {
  if (state.capabilities.googleMapsEnabled) {
    el.providerStatusPill.textContent = 'Google Maps';
    el.providerStatusPill.classList.add('google');
    el.providerStatusDesc.textContent = 'Google Places & Live Traffic Routes active on server';
  } else {
    el.providerStatusPill.textContent = 'OSM Fallback';
    el.providerStatusPill.classList.remove('google');
    el.providerStatusDesc.textContent = 'Using OpenStreetMap + OSRM (no Google Maps key configured on server)';
  }
}

function syncSettingsUI() {
  el.bufferDisplay.textContent = `${state.settings.safetyBufferMinutes} min`;
  el.valBuffer.textContent = `${state.settings.safetyBufferMinutes} min`;
  el.unitKm.classList.toggle('active', state.settings.unitSystem === 'km');
  el.unitMi.classList.toggle('active', state.settings.unitSystem === 'mi');
  syncProviderUI();
}

function setupDeviceCompass() {
  if (!('DeviceOrientationEvent' in window)) return;
  const isTouchDevice = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  if (!isTouchDevice) return;

  const needsPermission = typeof DeviceOrientationEvent.requestPermission === 'function';
  if (needsPermission) {
    el.compassSensorBtn.classList.remove('hidden');
    el.compassSensorBtn.addEventListener('click', async () => {
      try {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res === 'granted') startOrientationListener();
      } catch {
        // Ignore denied sensor permission; North-up mode remains active
      }
    });
  } else {
    // Auto-listen on mobile devices that don't gate DeviceOrientation behind requestPermission
    startOrientationListener();
  }
}

function startOrientationListener() {
  if (state.sensorActive) return;
  const handler = (event) => {
    let heading = null;
    if (typeof event.webkitCompassHeading === 'number') {
      heading = event.webkitCompassHeading;
    } else if (event.absolute && typeof event.alpha === 'number') {
      heading = (360 - event.alpha) % 360;
    }
    if (Number.isFinite(heading)) {
      state.deviceHeading = heading;
      state.sensorActive = true;
      el.compassSensorBtn.classList.remove('hidden');
      el.compassSensorBtn.classList.add('active');
      el.compassSensorLabel.textContent = `Live Heading ${Math.round(heading)}°`;
      updateCompassVisuals(state.selectionResult?.recommended?.bearingDegrees ?? null);
    }
  };
  window.addEventListener('deviceorientationabsolute', handler, true);
  window.addEventListener('deviceorientation', handler, true);
}

function bindEvents() {
  el.refreshBtn.addEventListener('click', runLiveFlow);

  // Stores breakdown sheet
  el.storesCheckedBtn.addEventListener('click', () => {
    renderStoresBreakdown();
    el.storesModal.classList.remove('hidden');
  });
  el.closeStoresModal.addEventListener('click', () => el.storesModal.classList.add('hidden'));
  el.storesModal.addEventListener('click', (e) => {
    if (e.target === el.storesModal) el.storesModal.classList.add('hidden');
  });

  // Settings sheet
  el.settingsBtn.addEventListener('click', () => el.settingsModal.classList.remove('hidden'));
  el.closeSettingsModal.addEventListener('click', () => el.settingsModal.classList.add('hidden'));
  el.settingsModal.addEventListener('click', (e) => {
    if (e.target === el.settingsModal) el.settingsModal.classList.add('hidden');
  });

  el.bufferMinus.addEventListener('click', () => {
    state.settings.safetyBufferMinutes = Math.max(0, state.settings.safetyBufferMinutes - 5);
    saveSettings();
    syncSettingsUI();
    reevaluateCurrentData();
  });

  el.bufferPlus.addEventListener('click', () => {
    state.settings.safetyBufferMinutes = Math.min(60, state.settings.safetyBufferMinutes + 5);
    saveSettings();
    syncSettingsUI();
    reevaluateCurrentData();
  });

  el.unitKm.addEventListener('click', () => {
    state.settings.unitSystem = 'km';
    saveSettings();
    syncSettingsUI();
    if (state.selectionResult) renderSelection(state.selectionResult);
  });

  el.unitMi.addEventListener('click', () => {
    state.settings.unitSystem = 'mi';
    saveSettings();
    syncSettingsUI();
    if (state.selectionResult) renderSelection(state.selectionResult);
  });

}

async function init() {
  buildCompassDial();
  syncSettingsUI();
  bindEvents();
  setupDeviceCompass();

  getServerCapabilities().then((caps) => {
    state.capabilities = caps;
    syncProviderUI();
  });

  runLiveFlow();
}

init();
