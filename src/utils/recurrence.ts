/**
 * Recurrence rules, ported from the app's `src/utils/recurrence.ts`. (TODO-420)
 *
 * MCP had none: `td_update_task` wrote `status: "done"` and stopped, so a
 * recurring task closed through MCP never came back. The app only advances
 * recurrence from its own UI path, so nothing else would either.
 *
 * A copy of the rules is a known risk - this repo has seen two copies of the
 * same thing drift apart. `recurrence.parity.test.ts` therefore runs the app's
 * real function against this one over a table of cases, including the edge
 * cases each rule exists for, and fails on the first disagreement.
 *
 * Keep this file a faithful port. Fix a bug in the app first, then here.
 */

export type RecurrenceType = 'daily' | 'weekly' | 'monthly' | 'yearly' | 'custom'

/**
 * The types this function knows how to advance.
 *
 * MCP offered `yearly` in four of its schemas while this union had four other
 * members and the switch below had no `default`, so a yearly task landed on no
 * branch at all and came back with the deadline it went in with: it recurred
 * forever on one date and nothing said so. The switch is exhaustive over the
 * union now, which makes the compiler catch the next addition, and this set
 * catches a value that only exists in stored data. (TODO-296)
 */
const KNOWN_RECURRENCE_TYPES: ReadonlySet<string> = new Set([
  'daily',
  'weekly',
  'monthly',
  'yearly',
  'custom',
])

/**
 * Calculate the next deadline based on recurrence settings.
 *
 * Counted from the original deadline, not from the day the task was ticked
 * off: a Monday task closed on Wednesday comes back on Monday. Occurrences
 * missed in the meantime are skipped, the result is the first one after today.
 * It used to restart from today, so every late completion moved the whole
 * series. (TODO-560)
 *
 * @param currentDeadline - Current deadline ISO date string (or null to use today)
 * @param recurrenceType - Type of recurrence
 * @param interval - Number of units to add (default 1)
 * @param recurrenceDay - Target day: weekly 1=Mon..7=Sun (ISO), monthly 1-31 or 0=last day
 * @returns Next deadline as ISO date string (YYYY-MM-DD)
 */
export function calculateNextDeadline(
  currentDeadline: string | null,
  recurrenceType: RecurrenceType,
  interval: number = 1,
  recurrenceDay?: number | null
): string {
  const today = startOfDay(new Date())
  const stored = currentDeadline ? startOfDay(new Date(currentDeadline)) : today
  const base = Number.isNaN(stored.getTime()) ? today : stored

  if (!KNOWN_RECURRENCE_TYPES.has(recurrenceType)) {
    console.error(`[recurrence] unknown recurrence type "${recurrenceType}", the deadline was left where it was`)
    return formatDate(base < today ? today : base)
  }

  // Stored data can hold a zero or a fraction, and the loop has to move.
  const step = Math.max(1, Math.trunc(interval) || 1)
  // Always from the base, never from the previous round: 31 January, 28
  // February, 31 March, instead of staying on the 28th.
  let units = step
  let next = occurrenceAfter(base, recurrenceType, units, recurrenceDay)
  while (next <= today) {
    units += step
    next = occurrenceAfter(base, recurrenceType, units, recurrenceDay)
  }
  return formatDate(next)
}

/** The occurrence `units` days, weeks, months or years after `base`. */
function occurrenceAfter(
  base: Date,
  recurrenceType: RecurrenceType,
  units: number,
  recurrenceDay?: number | null
): Date {
  const date = new Date(base)

  switch (recurrenceType) {
    case 'daily':
      date.setDate(date.getDate() + units)
      break
    case 'weekly': {
      date.setDate(date.getDate() + units * 7)
      if (recurrenceDay != null && recurrenceDay >= 1 && recurrenceDay <= 7) {
        // ISO weekday: 1=Mon..7=Sun → JS getDay(): 0=Sun..6=Sat
        const targetJsDay = recurrenceDay === 7 ? 0 : recurrenceDay
        const diff = (targetJsDay - date.getDay() + 7) % 7
        date.setDate(date.getDate() + diff)
      }
      break
    }
    case 'monthly': {
      // Resolve the target month first, then pick a day that exists in it.
      //
      // Doing it the other way round is the TODO-250 bug: setMonth() on a day the
      // target month does not have rolls over into the month after, so Aug 31 + 1
      // month became Oct 1 and "monthly" silently skipped a month. Clamping
      // afterwards could not repair that — with recurrenceDay set it fixed the day
      // and left the wrong month, turning "the 15th of every month" into a
      // two-month step. Seven days a year land on this (Jan 29-31 and the 31st of
      // Mar, May, Aug, Oct), which is why it went unnoticed.
      //
      // Day 1 is safe for the intermediate date, so the month arithmetic — and its
      // year rollover, for units > 12 — cannot overflow on the way.
      const targetMonth = new Date(date.getFullYear(), date.getMonth() + units, 1)
      const year = targetMonth.getFullYear()
      const month = targetMonth.getMonth()
      const daysInMonth = new Date(year, month + 1, 0).getDate()

      let day: number
      if (recurrenceDay === 0) {
        // Last day of month
        day = daysInMonth
      } else if (recurrenceDay != null) {
        day = Math.min(recurrenceDay, daysInMonth)
      } else {
        // No target day: keep the day of the month, shortened if it does not exist.
        // Note this does not spring back — a Jan 31 deadline becomes Feb 28 and then
        // Mar 28, because only the deadline is stored. Pinning it needs recurrenceDay.
        day = Math.min(date.getDate(), daysInMonth)
      }

      // All three set at once, so no intermediate value can overflow either.
      date.setFullYear(year, month, day)
      break
    }
    case 'yearly': {
      // Same shape as monthly and for the same reason: land on day 1 of the
      // target year and month first, then pick a day that exists there, so a
      // 29 February deadline does not roll into March in a common year.
      const targetYear = date.getFullYear() + units
      const month = date.getMonth()
      const daysInMonth = new Date(targetYear, month + 1, 0).getDate()
      date.setFullYear(targetYear, month, Math.min(date.getDate(), daysInMonth))
      break
    }
    case 'custom':
      // Custom uses days as the unit
      date.setDate(date.getDate() + units)
      break
  }

  return date
}

/**
 * Skončilo opakování? Rozhoduje **příští výskyt**, ne okamžik dokončení.
 * (TODO-506)
 *
 * Konec opakování je hranice pro termíny, ne pro to, kdy člověk odškrtne
 * poslední kolo. Dřív se porovnával jen dnešek, a to opakování pustilo za
 * hranici: měsíční úkol s termínem 6. 12. a koncem 7. 12. se 4. 12. odškrtl,
 * kontrola prošla, protože dnešek je před koncem, a další termín vyšel na
 * 6. 1., tedy měsíc za limitem.
 *
 * Dnešek se kontroluje dál jako druhá podmínka: úkol dokončený dlouho po konci
 * okna nemá začínat další kolo.
 *
 * Tatáž oprava je v appce; obě kopie té funkce měly stejnou vadu.
 *
 * Check if recurrence has expired (end date reached).
 * @param recurrenceEndDate - ISO date string of recurrence end date (or null for no end)
 * @returns true if recurrence has expired
 */
export function isRecurrenceExpired(
  recurrenceEndDate: string | null,
  nextOccurrence: string | null = null,
): boolean {
  if (!recurrenceEndDate) return false
  const endNormalized = startOfDay(new Date(recurrenceEndDate))
  if (startOfDay(new Date()) > endNormalized) return true
  if (!nextOccurrence) return false
  return startOfDay(new Date(nextOccurrence)) > endNormalized
}

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

/**
 * Check if a task has recurrence configured.
 */
export function isRecurring(recurrenceType: string | null | undefined): boolean {
  return recurrenceType != null && recurrenceType !== ''
}

/**
 * Format date to YYYY-MM-DD string.
 */
function formatDate(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}
