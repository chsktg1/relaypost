/**
 * Minimal IANA timezone helpers built on Intl (no external dependency),
 * used to evaluate recipient quiet hours in the recipient's local time.
 */

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function dtf(timeZone: string): Intl.DateTimeFormat {
  let f = dtfCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    dtfCache.set(timeZone, f);
  }
  return f;
}

export function tzOffsetMs(timeZone: string, utcInstant: Date): number {
  const parts = dtf(timeZone).formatToParts(utcInstant);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(utcInstant.getTime() / 1000) * 1000;
}

export function localToUtc(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): Date {
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  const off1 = tzOffsetMs(timeZone, new Date(guessUtc));
  let utc = guessUtc - off1;
  const off2 = tzOffsetMs(timeZone, new Date(utc));
  if (off2 !== off1) utc = guessUtc - off2;
  return new Date(utc);
}

/** Local wall-clock parts of a UTC instant in `timeZone`. */
export function utcToLocalParts(
  timeZone: string,
  utcInstant: Date,
): { year: number; month: number; day: number; hour: number; minute: number; weekday: number } {
  const parts = dtf(timeZone).formatToParts(utcInstant);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const year = get("year");
  const month = get("month");
  const day = get("day");
  return {
    year,
    month,
    day,
    hour: get("hour") % 24,
    minute: get("minute"),
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}
