// Time helpers. Every timestamp in the contest is "YYYY-MM-DDTHH:MM:SS+06:00" (Dhaka time, whole seconds).

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface ParsedTs {
  epoch: number;      // seconds since 1970-01-01T00:00:00Z
  dhakaHour: number;  // 0..23, the hour a Dhaka clock showed
  dhakaDay: number;   // days since epoch of the Dhaka calendar date
  hourBucket: string; // "YYYY-MM-DDTHH" (Dhaka) for hold capacity
}

function validYmd(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function parseTs(s: unknown): ParsedTs | null {
  if (typeof s !== 'string') return null;
  const m = TS_RE.exec(s);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5], se = +m[6];
  if (!validYmd(y, mo, d) || h > 23 || mi > 59 || se > 59) return null;
  const dayMs = Date.UTC(y, mo - 1, d);
  return {
    epoch: dayMs / 1000 + h * 3600 + mi * 60 + se - 6 * 3600,
    dhakaHour: h,
    dhakaDay: dayMs / 86400000,
    hourBucket: s.slice(0, 13),
  };
}

/** Days since epoch for a "YYYY-MM-DD" date, or null if malformed. */
export function parseDate(s: unknown): number | null {
  if (typeof s !== 'string') return null;
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (!validYmd(y, mo, d)) return null;
  return Date.UTC(y, mo - 1, d) / 86400000;
}
