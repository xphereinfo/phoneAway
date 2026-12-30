import type { DailyHoursWindow, DayOfWeek, WeeklyHours } from "../types/domain.js";

const WEEKDAY_MAP: Record<string, DayOfWeek> = {
  Sun: "sun",
  Mon: "mon",
  Tue: "tue",
  Wed: "wed",
  Thu: "thu",
  Fri: "fri",
  Sat: "sat",
};

export interface HoursCheckResult {
  isOpenNow: boolean;
  acceptsImmediatePickup: boolean;
  localDate: string; // YYYY-MM-DD
  localTime: string; // HH:MM
  dayOfWeek: DayOfWeek;
  todayWindows: DailyHoursWindow[];
  spokenTodayHours: string;
}

function parseHhMm(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(":");
  return Number(hStr) * 60 + Number(mStr);
}

/**
 * Formats 24-hour "HH:MM" into natural spoken 12-hour time ("11 AM", "9:30 PM").
 */
export function formatTimeSpoken(hhmm: string): string {
  const [hStr, mStr] = hhmm.split(":");
  const h24 = Number(hStr);
  const m = Number(mStr);
  const normalizedHour = h24 === 24 ? 0 : h24;
  const period = normalizedHour >= 12 ? "PM" : "AM";
  const h12 = normalizedHour % 12 === 0 ? 12 : normalizedHour % 12;
  if (m === 0) return `${h12} ${period}`;
  if (m < 10) return `${h12} oh ${m} ${period}`;
  return `${h12}:${String(m).padStart(2, "0")} ${period}`;
}

/** Restaurant-local calendar date (`YYYY-MM-DD`) for daily order numbering. */
export function localBusinessDate(nowUtc: Date, timeZone: string): string {
  return getLocalParts(nowUtc, timeZone).localDate;
}

/** UTC ISO bounds covering one restaurant-local calendar day. */
export function localDayUtcRange(
  localDate: string,
  timeZone: string
): { startIso: string; endIso: string } {
  const start = localDateTimeToUtc(localDate, "00:00", timeZone);
  const end = localDateTimeToUtc(addCalendarDays(localDate, 1), "00:00", timeZone);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

function getLocalParts(nowUtc: Date, timeZone: string): {
  localDate: string;
  localTime: string;
  minutesSinceMidnight: number;
  dayOfWeek: DayOfWeek;
} {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const parts = fmt.formatToParts(nowUtc);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const weekdayShort = get("weekday");
  let hour = Number(get("hour"));
  if (hour === 24) hour = 0;
  const minute = Number(get("minute"));

  return {
    localDate: `${year}-${month}-${day}`,
    localTime: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    minutesSinceMidnight: hour * 60 + minute,
    dayOfWeek: WEEKDAY_MAP[weekdayShort] ?? "mon",
  };
}

/**
 * Deterministic opening-hours check (Section 9, D7).
 * Uses restaurant timezone + holiday overrides; never delegates hours math to the LLM.
 */
export function checkOpeningHours(
  weeklyHours: WeeklyHours,
  holidayHours: Record<string, DailyHoursWindow[]> | null,
  timeZone: string,
  nowUtc: Date = new Date()
): HoursCheckResult {
  const { localDate, localTime, minutesSinceMidnight, dayOfWeek } = getLocalParts(nowUtc, timeZone);

  const todayWindows =
    holidayHours && Object.prototype.hasOwnProperty.call(holidayHours, localDate)
      ? (holidayHours[localDate] ?? [])
      : (weeklyHours[dayOfWeek] ?? []);

  let isOpenNow = false;
  let acceptsImmediatePickup = false;

  const applyWindow = (w: DailyHoursWindow, minutes: number, overnightSpillover: boolean) => {
    const openMin = parseHhMm(w.open);
    const closeMin = parseHhMm(w.close);
    const cutoff = w.lastOrderCutoffMinutes ?? 0;
    const overnight = closeMin <= openMin;
    if (overnightSpillover) {
      if (!overnight || closeMin === 0) return;
      if (minutes < closeMin) {
        isOpenNow = true;
        if (minutes < closeMin - cutoff) acceptsImmediatePickup = true;
      }
      return;
    }
    if (overnight) {
      if (minutes >= openMin) {
        isOpenNow = true;
        const closeAbs = closeMin + 1440;
        if (minutes < closeAbs - cutoff) acceptsImmediatePickup = true;
      }
      return;
    }
    if (minutes >= openMin && minutes < closeMin) {
      isOpenNow = true;
      if (minutes < closeMin - cutoff) {
        acceptsImmediatePickup = true;
      }
    }
  };

  for (const w of todayWindows) {
    applyWindow(w, minutesSinceMidnight, false);
  }

  const yesterdayDate = addCalendarDays(localDate, -1);
  const yesterdayProbe = localDateTimeToUtc(yesterdayDate, "12:00", timeZone);
  const yesterdayDow = getLocalParts(yesterdayProbe, timeZone).dayOfWeek;
  const yesterdayWindows =
    holidayHours && Object.prototype.hasOwnProperty.call(holidayHours, yesterdayDate)
      ? (holidayHours[yesterdayDate] ?? [])
      : (weeklyHours[yesterdayDow] ?? []);
  for (const w of yesterdayWindows) {
    applyWindow(w, minutesSinceMidnight, true);
  }

  const spokenTodayHours =
    todayWindows.length === 0
      ? "closed today"
      : todayWindows
          .map((w) => `${formatTimeSpoken(w.open)} to ${formatTimeSpoken(w.close)}`)
          .join(" and ");

  return {
    isOpenNow,
    acceptsImmediatePickup,
    localDate,
    localTime,
    dayOfWeek,
    todayWindows,
    spokenTodayHours,
  };
}

export interface UpcomingOpeningWindow {
  localDate: string; // YYYY-MM-DD
  dayOfWeek: DayOfWeek;
  dayLabel: string; // "today", "tomorrow", or weekday name
  open: string; // HH:MM
  close: string; // HH:MM
  lastOrderCutoffMinutes: number;
  spoken: string;
}

export interface PickupTimeValidationResult {
  valid: boolean;
  pickupAtUtc?: string;
  localDate?: string;
  localTime?: string;
  spokenPickupTime?: string;
  isScheduled: boolean;
  error?: string;
  nextOpeningSpoken?: string;
}

const FULL_DAY_NAMES: Record<DayOfWeek, string> = {
  sun: "Sunday",
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
};

/**
 * Adds `days` calendar days to a YYYY-MM-DD string.
 */
function addCalendarDays(yyyyMmDd: string, days: number): string {
  const [y, m, d] = yyyyMmDd.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return dt.toISOString().slice(0, 10);
}

/**
 * Converts a local wall-clock date + time in an IANA `timeZone` to a UTC `Date`
 * using Intl offset inspection (handles DST transitions deterministically).
 */
export function localDateTimeToUtc(
  localDate: string,
  localTime: string,
  timeZone: string
): Date {
  const [y, m, d] = localDate.split("-").map(Number);
  const [hh, mm] = localTime.split(":").map(Number);
  const guessUtcMs = Date.UTC(y!, m! - 1, d!, hh!, mm!, 0, 0);

  // Two iterations converge accurately across DST boundaries
  let utcMs = guessUtcMs;
  for (let i = 0; i < 2; i++) {
    const parts = getLocalParts(new Date(utcMs), timeZone);
    const [py, pm, pd] = parts.localDate.split("-").map(Number);
    const [ph, pmin] = parts.localTime.split(":").map(Number);
    const asUtcMs = Date.UTC(py!, pm! - 1, pd!, ph!, pmin!, 0, 0);
    const diffMs = guessUtcMs - asUtcMs;
    utcMs += diffMs;
  }
  return new Date(utcMs);
}

/**
 * Returns upcoming opening windows over the next `maxDaysAhead` days in restaurant local time.
 */
export function getNextOpeningWindows(
  weeklyHours: WeeklyHours,
  holidayHours: Record<string, DailyHoursWindow[]> | null,
  timeZone: string,
  nowUtc: Date = new Date(),
  maxDaysAhead = 7
): UpcomingOpeningWindow[] {
  const nowLocal = getLocalParts(nowUtc, timeZone);
  const results: UpcomingOpeningWindow[] = [];

  for (let offset = 0; offset <= maxDaysAhead; offset++) {
    const targetDate = addCalendarDays(nowLocal.localDate, offset);
    // Midday UTC on targetDate safely determines its weekday
    const probeUtc = localDateTimeToUtc(targetDate, "12:00", timeZone);
    const { dayOfWeek } = getLocalParts(probeUtc, timeZone);

    const windows =
      holidayHours && Object.prototype.hasOwnProperty.call(holidayHours, targetDate)
        ? (holidayHours[targetDate] ?? [])
        : (weeklyHours[dayOfWeek] ?? []);

    const dayLabel =
      offset === 0 ? "today" : offset === 1 ? "tomorrow" : FULL_DAY_NAMES[dayOfWeek];

    for (const w of windows) {
      const openMin = parseHhMm(w.open);
      const closeMin = parseHhMm(w.close);
      const cutoff = w.lastOrderCutoffMinutes ?? 0;
      const overnight = closeMin <= openMin;
      // Skip windows today whose last-order cutoff has already passed
      if (offset === 0) {
        if (overnight) {
          if (closeMin > 0 && nowLocal.minutesSinceMidnight < closeMin - cutoff) {
            // Yesterday's overnight spillover is still accepting orders this morning;
            // today's overnight window is still upcoming later tonight.
          } else if (nowLocal.minutesSinceMidnight >= openMin && nowLocal.minutesSinceMidnight < 1440) {
            // Evening portion of today's overnight window is still open.
          } else if (nowLocal.minutesSinceMidnight < openMin) {
            // Today's overnight window has not started yet.
          } else {
            continue;
          }
        } else if (nowLocal.minutesSinceMidnight >= closeMin - cutoff) {
          continue;
        }
      }
      results.push({
        localDate: targetDate,
        dayOfWeek,
        dayLabel,
        open: w.open,
        close: w.close,
        lastOrderCutoffMinutes: cutoff,
        spoken: `${dayLabel} from ${formatTimeSpoken(w.open)} to ${formatTimeSpoken(w.close)}`,
      });
    }
  }

  return results;
}

/**
 * Computes an offered immediate pickup time (`nowUtc + prepMinutes`) when open (Section 9).
 */
export function computeImmediatePickupTime(
  weeklyHours: WeeklyHours,
  holidayHours: Record<string, DailyHoursWindow[]> | null,
  timeZone: string,
  prepMinutes: number,
  nowUtc: Date = new Date()
): PickupTimeValidationResult {
  const status = checkOpeningHours(weeklyHours, holidayHours, timeZone, nowUtc);
  if (!status.acceptsImmediatePickup) {
    const next = getNextOpeningWindows(weeklyHours, holidayHours, timeZone, nowUtc, 7);
    const nextSpoken = next[0]?.spoken ?? "our next opening hours";
    return {
      valid: false,
      isScheduled: true,
      error: `The restaurant is currently closed for immediate pickup. We can schedule an order for ${nextSpoken}.`,
      nextOpeningSpoken: nextSpoken,
    };
  }

  const pickupDate = new Date(nowUtc.getTime() + prepMinutes * 60_000);
  const local = getLocalParts(pickupDate, timeZone);
  return {
    valid: true,
    isScheduled: false,
    pickupAtUtc: pickupDate.toISOString(),
    localDate: local.localDate,
    localTime: local.localTime,
    spokenPickupTime: `about ${prepMinutes} minutes, around ${formatTimeSpoken(local.localTime)}`,
  };
}

const SPOKEN_HOUR_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};

const SPOKEN_MINUTE_WORDS: Record<string, number> = {
  "o'clock": 0,
  oclock: 0,
  oh: 0,
  fifteen: 15,
  thirty: 30,
  "forty-five": 45,
  "forty five": 45,
};

/**
 * Parses natural spoken or formatted local times ("12:00 PM", "12 PM", "12pm", "noon",
 * "12:30 p.m.", "twelve pm", "13:30") into canonical 24-hour `HH:MM`, or `null` if invalid.
 */
export function parseLocalTimeTo24Hour(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  let norm = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (!norm) return null;

  if (norm === "noon" || norm === "12 noon" || norm === "12:00 noon" || norm === "midday") {
    return "12:00";
  }
  if (norm === "midnight" || norm === "12 midnight" || norm === "12:00 midnight") {
    return "00:00";
  }

  // Spoken word hours with am/pm (e.g. "twelve pm", "twelve thirty p.m.", "one fifteen pm")
  const wordMatch = norm.match(
    /^(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\s+(o'?clock|fifteen|thirty|forty[- ]five))?\s*(a\.?m\.?|p\.?m\.?)$/i
  );
  if (wordMatch) {
    const h = SPOKEN_HOUR_WORDS[wordMatch[1]!.toLowerCase()]!;
    const minWord = wordMatch[2]?.toLowerCase().replace(/\s+/g, " ");
    const m = minWord ? (SPOKEN_MINUTE_WORDS[minWord] ?? 0) : 0;
    const isPm = wordMatch[3]!.toLowerCase().startsWith("p");
    const h24 = isPm ? (h === 12 ? 12 : h + 12) : h === 12 ? 0 : h;
    return `${String(h24).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  // Strip optional trailing "o'clock" before numeric am/pm check (e.g. "12 o'clock pm")
  norm = norm.replace(/\bo'?clock\b/g, "").replace(/\s+/g, " ").trim();

  // 12-hour numeric time with AM/PM: "12:00 PM", "12 PM", "12pm", "12:30 p.m.", "12.30pm"
  const amPmMatch = norm.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)$/i);
  if (amPmMatch) {
    const h = Number(amPmMatch[1]);
    const m = amPmMatch[2] !== undefined ? Number(amPmMatch[2]) : 0;
    if (!Number.isInteger(h) || h < 1 || h > 12 || !Number.isInteger(m) || m < 0 || m > 59) {
      return null;
    }
    const isPm = amPmMatch[3]!.toLowerCase().startsWith("p");
    const h24 = isPm ? (h === 12 ? 12 : h + 12) : h === 12 ? 0 : h;
    return `${String(h24).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  // 24-hour numeric time: "12:00", "9:30", "17:45", "12:00:00"
  const h24Match = norm.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (h24Match) {
    const h = Number(h24Match[1]);
    const m = Number(h24Match[2]);
    if (!Number.isInteger(h) || h < 0 || h > 23 || !Number.isInteger(m) || m < 0 || m > 59) {
      return null;
    }
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  return null;
}

/**
 * Extracts a spoken pickup time expression from a caller utterance (e.g. "I'll pick it up at
 * twelve PM" -> "12:00", "around 12:30 p.m." -> "12:30", "at noon" -> "12:00").
 */
export function extractSpokenPickupTime(utterance: string): string | null {
  const cleaned = utterance.trim();
  if (!cleaned) return null;

  if (/\b(noon|midday)\b/i.test(cleaned)) {
    return "12:00";
  }

  const numericAmPm = cleaned.match(/\b(\d{1,2}(?:[:.]\d{2})?\s*(?:a\.?m\.?|p\.?m\.?))\b/i);
  if (numericAmPm?.[1]) {
    const parsed = parseLocalTimeTo24Hour(numericAmPm[1]);
    if (parsed) return parsed;
  }

  const wordAmPm = cleaned.match(
    /\b((?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\s+(?:o'?clock|fifteen|thirty|forty[- ]five))?\s*(?:a\.?m\.?|p\.?m\.?))\b/i
  );
  if (wordAmPm?.[1]) {
    const parsed = parseLocalTimeTo24Hour(wordAmPm[1]);
    if (parsed) return parsed;
  }

  return null;
}

/**
 * Validates a caller-requested scheduled pickup time against restaurant opening hours (D7, S6).
 * Accepts either a UTC ISO string OR a local `{ localDate, localTime }` pair (including spoken
 * 12-hour times like "12:00 PM", "12 PM", "noon"). Falls back to `localTime` if `pickupAtUtc`
 * is missing or invalid.
 */
export function validateScheduledPickupTime(
  weeklyHours: WeeklyHours,
  holidayHours: Record<string, DailyHoursWindow[]> | null,
  timeZone: string,
  prepMinutes: number,
  requested: { pickupAtUtc?: string; localDate?: string; localTime?: string },
  nowUtc: Date = new Date()
): PickupTimeValidationResult {
  const next = getNextOpeningWindows(weeklyHours, holidayHours, timeZone, nowUtc, 7);
  const nextSpoken = next[0]?.spoken ?? "our next opening hours";
  const nowLocal = getLocalParts(nowUtc, timeZone);

  const resolveLocalDate = (rawDate?: string): string => {
    const trimmed = rawDate?.trim().toLowerCase() ?? "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    if (trimmed === "today") return nowLocal.localDate;
    if (trimmed === "tomorrow") return addCalendarDays(nowLocal.localDate, 1);
    return next[0]?.localDate ?? nowLocal.localDate;
  };

  let targetUtc: Date | null = null;
  if (requested.pickupAtUtc && requested.pickupAtUtc.trim().length > 0) {
    const parsedUtc = new Date(requested.pickupAtUtc.trim());
    if (!Number.isNaN(parsedUtc.getTime())) {
      targetUtc = parsedUtc;
    }
  }

  // Fall back to localTime when pickupAtUtc is missing or invalid
  if (!targetUtc && requested.localTime) {
    const normalizedTime = parseLocalTimeTo24Hour(requested.localTime);
    if (normalizedTime) {
      const targetDate = resolveLocalDate(requested.localDate);
      targetUtc = localDateTimeToUtc(targetDate, normalizedTime, timeZone);
    }
  }

  if (!targetUtc) {
    return {
      valid: false,
      isScheduled: true,
      error: `Please pick a time during our opening hours. Next available: ${nextSpoken}.`,
      nextOpeningSpoken: nextSpoken,
    };
  }

  // Must be at least `prepMinutes` in the future
  const minAllowedMs = nowUtc.getTime() + prepMinutes * 60_000;
  if (targetUtc.getTime() < minAllowedMs) {
    return {
      valid: false,
      isScheduled: true,
      error: `Scheduled pickup must be at least ${prepMinutes} minutes from now. Next opening hours: ${nextSpoken}.`,
      nextOpeningSpoken: nextSpoken,
    };
  }

  const targetLocal = getLocalParts(targetUtc, timeZone);
  const dayWindows =
    holidayHours && Object.prototype.hasOwnProperty.call(holidayHours, targetLocal.localDate)
      ? (holidayHours[targetLocal.localDate] ?? [])
      : (weeklyHours[targetLocal.dayOfWeek] ?? []);

  const yesterdayDate = addCalendarDays(targetLocal.localDate, -1);
  const yesterdayProbe = localDateTimeToUtc(yesterdayDate, "12:00", timeZone);
  const yesterdayDow = getLocalParts(yesterdayProbe, timeZone).dayOfWeek;
  const yesterdayWindows =
    holidayHours && Object.prototype.hasOwnProperty.call(holidayHours, yesterdayDate)
      ? (holidayHours[yesterdayDate] ?? [])
      : (weeklyHours[yesterdayDow] ?? []);

  const windowAcceptsPickup = (
    w: DailyHoursWindow,
    minutes: number,
    overnightSpillover: boolean
  ): boolean => {
    const openMin = parseHhMm(w.open);
    const closeMin = parseHhMm(w.close);
    const cutoff = w.lastOrderCutoffMinutes ?? 0;
    const overnight = closeMin <= openMin;
    if (overnightSpillover) {
      if (!overnight || closeMin === 0) return false;
      return minutes <= closeMin - cutoff;
    }
    if (overnight) {
      return minutes >= openMin && minutes <= closeMin + 1440 - cutoff;
    }
    return minutes >= openMin && minutes <= closeMin - cutoff;
  };

  const insideWindow =
    dayWindows.some((w) => windowAcceptsPickup(w, targetLocal.minutesSinceMidnight, false)) ||
    yesterdayWindows.some((w) => windowAcceptsPickup(w, targetLocal.minutesSinceMidnight, true));

  if (!insideWindow) {
    return {
      valid: false,
      isScheduled: true,
      error: `We are not open for pickup at ${formatTimeSpoken(targetLocal.localTime)} on ${FULL_DAY_NAMES[targetLocal.dayOfWeek]}. Next opening hours: ${nextSpoken}.`,
      nextOpeningSpoken: nextSpoken,
    };
  }

  const tomorrowDate = addCalendarDays(nowLocal.localDate, 1);
  const dayPrefix =
    targetLocal.localDate === nowLocal.localDate
      ? "today"
      : targetLocal.localDate === tomorrowDate
        ? "tomorrow"
        : FULL_DAY_NAMES[targetLocal.dayOfWeek];

  return {
    valid: true,
    isScheduled: true,
    pickupAtUtc: targetUtc.toISOString(),
    localDate: targetLocal.localDate,
    localTime: targetLocal.localTime,
    spokenPickupTime: `${dayPrefix} at ${formatTimeSpoken(targetLocal.localTime)}`,
  };
}

