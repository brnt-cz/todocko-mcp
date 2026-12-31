/**
 * A day as YYYY-MM-DD in the user's own time zone.
 *
 * `toISOString()` gives the day in UTC, which in Prague is yesterday until one
 * or two in the morning: time logged after midnight landed on the day before
 * and "today" in the summaries was the day before too. (TODO-564)
 */
export function localDay(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
