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
  const period = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  if (m === 0) return `${h12} ${period}`;
  if (m < 10) return `${h12} oh ${m} ${period}`;
  return `${h12}:${String(m).padStart(2, "0")} ${period}`;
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

  for (const w of todayWindows) {
    const openMin = parseHhMm(w.open);
    const closeMin = parseHhMm(w.close);
    const cutoff = w.lastOrderCutoffMinutes ?? 0;

    if (minutesSinceMidnight >= openMin && minutesSinceMidnight < closeMin) {
      isOpenNow = true;
      if (minutesSinceMidnight < closeMin - cutoff) {
        acceptsImmediatePickup = true;
      }
    }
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
      const closeMin = parseHhMm(w.close);
      const cutoff = w.lastOrderCutoffMinutes ?? 0;
      // Skip windows today whose last-order cutoff has already passed
      if (offset === 0 && nowLocal.minutesSinceMidnight >= closeMin - cutoff) {
        continue;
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

/**
 * Validates a caller-requested scheduled pickup time against restaurant opening hours (D7, S6).
 * Accepts either a UTC ISO string OR a local `{ localDate, localTime }` pair.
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

  let targetUtc: Date;
  if (requested.pickupAtUtc) {
    targetUtc = new Date(requested.pickupAtUtc);
    if (Number.isNaN(targetUtc.getTime())) {
      return {
        valid: false,
        isScheduled: true,
        error: "That pickup time could not be understood. Please choose a valid time.",
        nextOpeningSpoken: nextSpoken,
      };
    }
  } else if (requested.localTime && /^\d{1,2}:\d{2}$/.test(requested.localTime)) {
    const [hRaw, mRaw] = requested.localTime.split(":");
    const normalizedTime = `${String(Number(hRaw)).padStart(2, "0")}:${mRaw}`;
    const targetDate = requested.localDate ?? next[0]?.localDate ?? getLocalParts(nowUtc, timeZone).localDate;
    targetUtc = localDateTimeToUtc(targetDate, normalizedTime, timeZone);
  } else {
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
  const nowLocal = getLocalParts(nowUtc, timeZone);
  const dayWindows =
    holidayHours && Object.prototype.hasOwnProperty.call(holidayHours, targetLocal.localDate)
      ? (holidayHours[targetLocal.localDate] ?? [])
      : (weeklyHours[targetLocal.dayOfWeek] ?? []);

  const insideWindow = dayWindows.some((w) => {
    const openMin = parseHhMm(w.open);
    const closeMin = parseHhMm(w.close);
    const cutoff = w.lastOrderCutoffMinutes ?? 0;
    return (
      targetLocal.minutesSinceMidnight >= openMin &&
      targetLocal.minutesSinceMidnight <= closeMin - cutoff
    );
  });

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

