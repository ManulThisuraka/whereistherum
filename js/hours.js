/**
 * Opening hours parser and evaluator.
 * Supports OpenStreetMap `opening_hours` strings as well as structured daily maps.
 * Handles midnight closings (24:00 / 00:00), overnight shifts (e.g. 10:00-02:00),
 * multi-window days, local timezones, and strictly refuses to assume unknown hours are open.
 */

const DAY_INDEX = {
  mo: 1, mon: 1, monday: 1,
  tu: 2, tue: 2, tues: 2, tuesday: 2,
  we: 3, wed: 3, wednesday: 3,
  th: 4, thu: 4, thur: 4, thurs: 4, thursday: 4,
  fr: 5, fri: 5, friday: 5,
  sa: 6, sat: 6, saturday: 6,
  su: 0, sun: 0, sunday: 0,
};

const WEEKDAY_SHORT_TO_NUM = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

/**
 * Extract local calendar components for `date` in `timeZone`.
 */
export function getLocalParts(date, timeZone) {
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  const parts = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }

  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    weekday: WEEKDAY_SHORT_TO_NUM[parts.weekday],
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
    timeZone: tz,
  };
}

/**
 * Convert a local wall-clock date + minute offset (can exceed 1440 for next-day)
 * into an exact UTC Date in the target timeZone.
 */
export function zonedMinutesToDate(year, month, day, totalMinutes, timeZone) {
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const extraDays = Math.floor(totalMinutes / 1440);
  const minsInDay = ((totalMinutes % 1440) + 1440) % 1440;
  const hh = Math.floor(minsInDay / 60);
  const mm = minsInDay % 60;

  const targetUTC = Date.UTC(year, month - 1, day + extraDays, hh, mm, 0, 0);
  let guess = targetUTC;

  // Two-pass offset correction handles DST boundaries cleanly.
  for (let i = 0; i < 2; i++) {
    const p = getLocalParts(new Date(guess), tz);
    const seenUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
    const diff = seenUTC - targetUTC;
    if (diff === 0) break;
    guess -= diff;
  }

  return new Date(guess);
}

/**
 * Shift calendar Y-M-D by deltaDays using UTC calendar arithmetic (DST-safe).
 */
function shiftCalendarDate(year, month, day, deltaDays) {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
  };
}

function parseTimeToken(token) {
  const clean = token.trim().toLowerCase();
  // 24h: HH:MM or H:MM
  let m = clean.match(/^(\d{1,2}):(\d{2})$/);
  if (m) {
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h >= 0 && h <= 28 && min >= 0 && min < 60) {
      return h * 60 + min;
    }
    return null;
  }
  // 12h: H[:MM] am/pm
  m = clean.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/);
  if (m) {
    let h = Number(m[1]);
    const min = m[2] ? Number(m[2]) : 0;
    if (h < 1 || h > 12 || min < 0 || min >= 60) return null;
    if (m[3] === 'am') {
      if (h === 12) h = 0;
    } else if (h !== 12) {
      h += 12;
    }
    return h * 60 + min;
  }
  return null;
}

function expandDayRange(startDay, endDay) {
  const days = [];
  // Order starting from Monday (1..6, 0)
  const order = [1, 2, 3, 4, 5, 6, 0];
  let idx = order.indexOf(startDay);
  const endIdx = order.indexOf(endDay);
  if (idx === -1 || endIdx === -1) return days;
  for (let step = 0; step < 7; step++) {
    const current = order[(idx + step) % 7];
    days.push(current);
    if ((idx + step) % 7 === endIdx) break;
  }
  return days;
}

function parseDaySpec(spec) {
  const days = new Set();
  const segments = spec.split(',').map((s) => s.trim()).filter(Boolean);
  for (const seg of segments) {
    // Ignore public/school holiday selectors unless mixed
    if (/^(ph|sh)$/i.test(seg)) continue;
    const rangeMatch = seg.match(/^([a-z]+)\s*-\s*([a-z]+)$/i);
    if (rangeMatch) {
      const a = DAY_INDEX[rangeMatch[1].toLowerCase()];
      const b = DAY_INDEX[rangeMatch[2].toLowerCase()];
      if (a === undefined || b === undefined) return null;
      for (const d of expandDayRange(a, b)) days.add(d);
    } else {
      const single = DAY_INDEX[seg.toLowerCase()];
      if (single === undefined) return null;
      days.add(single);
    }
  }
  return days;
}

function parseTimeRanges(spec) {
  const trimmed = spec.trim().toLowerCase();
  if (trimmed === 'off' || trimmed === 'closed') {
    return { closed: true, intervals: [] };
  }
  if (trimmed === 'open' || trimmed === '24/7') {
    return { closed: false, intervals: [{ start: 0, end: 1440 }] };
  }

  const intervals = [];
  const parts = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    // Reject open-ended times like "10:00+" because closing time is unknown
    if (part.endsWith('+')) return null;

    const dashIdx = part.search(/\s*[-–—]\s*/);
    if (dashIdx === -1) return null;
    const match = part.match(/^(.+?)\s*[-–—]\s*(.+)$/);
    if (!match) return null;

    const start = parseTimeToken(match[1]);
    let end = parseTimeToken(match[2]);
    if (start === null || end === null) return null;

    // 00:00 or end <= start indicates midnight or overnight closing next day
    if (end <= start) {
      end += 1440;
    }
    intervals.push({ start, end });
  }

  if (intervals.length === 0) return null;
  return { closed: false, intervals };
}

/**
 * Parse Google Places API (New) `openingHours.periods` array into our weekly schedule map.
 */
function parseGooglePeriods(periods) {
  if (!Array.isArray(periods) || periods.length === 0) return null;

  // Google represents 24/7 as a single period with open day 0 00:00 and no close object.
  if (
    periods.length === 1 &&
    periods[0]?.open &&
    !periods[0]?.close &&
    periods[0].open.hour === 0 &&
    periods[0].open.minute === 0
  ) {
    return {
      is24x7: true,
      schedule: {
        0: [{ start: 0, end: 1440 }],
        1: [{ start: 0, end: 1440 }],
        2: [{ start: 0, end: 1440 }],
        3: [{ start: 0, end: 1440 }],
        4: [{ start: 0, end: 1440 }],
        5: [{ start: 0, end: 1440 }],
        6: [{ start: 0, end: 1440 }],
      },
    };
  }

  const schedule = { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
  let validCount = 0;

  for (const period of periods) {
    const open = period?.open;
    const close = period?.close;
    if (
      !open ||
      !close ||
      !Number.isInteger(open.day) ||
      !Number.isInteger(close.day) ||
      !Number.isInteger(open.hour) ||
      !Number.isInteger(open.minute) ||
      !Number.isInteger(close.hour) ||
      !Number.isInteger(close.minute)
    ) {
      return null;
    }

    const openDay = ((open.day % 7) + 7) % 7;
    const closeDay = ((close.day % 7) + 7) % 7;
    const start = open.hour * 60 + open.minute;
    const closeMin = close.hour * 60 + close.minute;
    const dayDiff = (closeDay - openDay + 7) % 7;

    if (dayDiff === 0) {
      const end = closeMin > start ? closeMin : closeMin + 1440;
      schedule[openDay].push({ start, end });
    } else if (dayDiff === 1) {
      schedule[openDay].push({ start, end: 1440 + closeMin });
    } else {
      schedule[openDay].push({ start, end: 1440 });
      for (let d = 1; d < dayDiff; d++) {
        schedule[(openDay + d) % 7].push({ start: 0, end: 1440 });
      }
      if (closeMin > 0) {
        schedule[closeDay].push({ start: 0, end: closeMin });
      }
    }
    validCount++;
  }

  return validCount > 0 ? { is24x7: false, schedule } : null;
}

/**
 * Parse an OSM `opening_hours` string, Google Places `{ periods }` object,
 * or structured weekly map into { is24x7, schedule }.
 * Returns null if missing, empty, or unreliable/unparseable.
 */
export function parseOpeningHours(raw) {
  if (!raw) return null;

  // Support Google Places API (New) `regularOpeningHours` / `currentOpeningHours`
  if (typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.periods)) {
    return parseGooglePeriods(raw.periods);
  }

  // Support pre-structured weekly object { 0: [{start, end}], ... } or { Mon: "09:00-22:00", ... }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const schedule = { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
    let hasAny = false;
    for (const [k, v] of Object.entries(raw)) {
      const dayNum = /^\d$/.test(k) ? Number(k) : DAY_INDEX[k.toLowerCase()];
      if (dayNum === undefined || dayNum < 0 || dayNum > 6) continue;
      hasAny = true;
      if (Array.isArray(v)) {
        schedule[dayNum] = v;
      } else if (typeof v === 'string') {
        const parsed = parseTimeRanges(v);
        if (!parsed) return null;
        schedule[dayNum] = parsed.intervals;
      }
    }
    return hasAny ? { is24x7: false, schedule } : null;
  }

  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  if (!cleaned || /^(unknown|unspecified|n\/a|\?)$/i.test(cleaned)) {
    return null;
  }

  if (/^24\s*\/\s*7$/i.test(cleaned)) {
    return {
      is24x7: true,
      schedule: {
        0: [{ start: 0, end: 1440 }],
        1: [{ start: 0, end: 1440 }],
        2: [{ start: 0, end: 1440 }],
        3: [{ start: 0, end: 1440 }],
        4: [{ start: 0, end: 1440 }],
        5: [{ start: 0, end: 1440 }],
        6: [{ start: 0, end: 1440 }],
      },
    };
  }

  // Strip quoted comments like "by appointment" or trailing comments if harmless
  const rules = cleaned.split(';').map((r) => r.trim()).filter(Boolean);
  if (rules.length === 0) return null;

  const schedule = { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
  let parsedRuleCount = 0;

  for (const rule of rules) {
    // Skip pure public-holiday or school-holiday rules like "PH off"
    if (/^(ph|sh)(\s+off|\s+closed)?$/i.test(rule)) {
      continue;
    }

    // Separate optional day specification from time specification
    // Examples:
    //   "Mo-Fr 09:00-22:00"
    //   "Mo-Sa 10:00-23:00"
    //   "Su off"
    //   "09:00-21:00"
    const firstDigitIdx = rule.search(/\d/);
    let targetDays = null;
    let timePart = '';

    if (firstDigitIdx === 0) {
      // Time-only rule applies to all days
      targetDays = new Set([0, 1, 2, 3, 4, 5, 6]);
      timePart = rule;
    } else {
      // Match day prefix before time or "off"/"closed"
      const m = rule.match(/^([a-z,\-\s]+?)\s+((?:\d|off|closed|open|24\/7).*)$/i);
      if (!m) {
        // Could be unsupported selector (e.g., month/week rules like "Jan-Dec ...")
        return null;
      }
      const daySpec = m[1].replace(/\b(ph|sh)\b/gi, '').replace(/,\s*,/g, ',').replace(/^,|,$|\s+/g, '');
      if (!daySpec) continue;
      targetDays = parseDaySpec(daySpec);
      if (!targetDays || targetDays.size === 0) {
        return null;
      }
      timePart = m[2];
    }

    const parsedTimes = parseTimeRanges(timePart);
    if (!parsedTimes) return null;

    // OSM rule semantics: later rules override earlier rules for matching days.
    for (const d of targetDays) {
      schedule[d] = parsedTimes.closed ? [] : parsedTimes.intervals.map((iv) => ({ ...iv }));
    }
    parsedRuleCount++;
  }

  if (parsedRuleCount === 0) return null;
  return { is24x7: false, schedule };
}

/**
 * Evaluate a store's opening status and today's closing time at `now` in `timeZone`.
 *
 * Returns:
 * {
 *   status: 'open' | 'open_24_7' | 'closed' | 'unknown',
 *   isOpen: boolean,
 *   is24x7: boolean,
 *   closingTime: Date | null,
 *   nextOpenTime: Date | null,
 *   reason: string
 * }
 */
export function evaluateStoreHours(rawOpeningHours, now = new Date(), timeZone) {
  const parsed = parseOpeningHours(rawOpeningHours);
  if (!parsed) {
    return {
      status: 'unknown',
      isOpen: false,
      is24x7: false,
      closingTime: null,
      nextOpenTime: null,
      reason: 'Operating hours unavailable',
    };
  }

  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const local = getLocalParts(now, tz);
  const currentMin = local.hour * 60 + local.minute + local.second / 60;

  if (parsed.is24x7) {
    return {
      status: 'open_24_7',
      isOpen: true,
      is24x7: true,
      closingTime: null,
      nextOpenTime: null,
      reason: 'Open 24 hours',
    };
  }

  // 1. Check yesterday's overnight shift carrying into today
  const yesterday = shiftCalendarDate(local.year, local.month, local.day, -1);
  const yesterdayIntervals = parsed.schedule[yesterday.weekday] || [];
  const shiftedNow = currentMin + 1440;

  for (const iv of yesterdayIntervals) {
    if (iv.end > 1440 && shiftedNow >= iv.start && shiftedNow < iv.end) {
      const closingTime = zonedMinutesToDate(
        yesterday.year,
        yesterday.month,
        yesterday.day,
        iv.end,
        tz
      );
      return {
        status: 'open',
        isOpen: true,
        is24x7: false,
        closingTime,
        nextOpenTime: null,
        reason: 'Open (overnight hours)',
      };
    }
  }

  // 2. Check today's intervals
  const todayIntervals = (parsed.schedule[local.weekday] || []).slice().sort((a, b) => a.start - b.start);
  for (const iv of todayIntervals) {
    if (currentMin >= iv.start && currentMin < iv.end) {
      const closingTime = zonedMinutesToDate(
        local.year,
        local.month,
        local.day,
        iv.end,
        tz
      );
      return {
        status: 'open',
        isOpen: true,
        is24x7: false,
        closingTime,
        nextOpenTime: null,
        reason: 'Open now',
      };
    }
  }

  // 3. Currently closed: find next opening time today (or upcoming days) for display clarity
  let nextOpenTime = null;
  for (const iv of todayIntervals) {
    if (iv.start > currentMin) {
      nextOpenTime = zonedMinutesToDate(local.year, local.month, local.day, iv.start, tz);
      break;
    }
  }
  if (!nextOpenTime) {
    for (let offset = 1; offset <= 7; offset++) {
      const future = shiftCalendarDate(local.year, local.month, local.day, offset);
      const ivs = (parsed.schedule[future.weekday] || []).slice().sort((a, b) => a.start - b.start);
      if (ivs.length > 0) {
        nextOpenTime = zonedMinutesToDate(future.year, future.month, future.day, ivs[0].start, tz);
        break;
      }
    }
  }

  // Also grab today's last closing time if it already closed earlier today for informative UI
  let lastTodayClosing = null;
  if (todayIntervals.length > 0) {
    const lastIv = todayIntervals[todayIntervals.length - 1];
    lastTodayClosing = zonedMinutesToDate(local.year, local.month, local.day, lastIv.end, tz);
  }

  return {
    status: 'closed',
    isOpen: false,
    is24x7: false,
    closingTime: lastTodayClosing,
    nextOpenTime,
    reason: 'Closed right now',
  };
}

export function formatLocalTime(date, timeZone) {
  if (!date) return '—';
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}
