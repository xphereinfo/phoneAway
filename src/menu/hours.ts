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
