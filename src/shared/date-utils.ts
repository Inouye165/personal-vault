const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/**
 * Returns the number of calendar days in a 1-indexed month (`1` = January, `12` = December),
 * accounting for Gregorian leap years.
 */
export function daysInCalendarMonth(year: number, month1: number): number {
  if (month1 === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    return isLeap ? 29 : 28
  }
  return DAYS_IN_MONTH[month1 - 1] ?? 30
}

/**
 * Adds `months` (positive, zero, or negative) to a local calendar `(year, month1, day)`,
 * clamping the day to the last valid day of the destination month.
 * For example, `(2020, 2, 29) + 12` → `{ year: 2021, month1: 2, day: 28 }`.
 */
export function addCalendarMonthsLocal(
  year: number,
  month1: number,
  day: number,
  months: number
): { year: number; month1: number; day: number } {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month1) ||
    month1 < 1 ||
    month1 > 12 ||
    !Number.isInteger(day) ||
    day < 1 ||
    day > daysInCalendarMonth(year, month1)
  ) {
    throw new RangeError(`Invalid calendar date: ${year}-${month1}-${day}`)
  }
  if (!Number.isInteger(months)) {
    throw new RangeError(`Months offset must be an integer, got: ${months}`)
  }

  const totalMonths = year * 12 + (month1 - 1) + months
  const targetYear = Math.floor(totalMonths / 12)
  const targetMonth1 = (((totalMonths % 12) + 12) % 12) + 1
  const maxDay = daysInCalendarMonth(targetYear, targetMonth1)
  return {
    year: targetYear,
    month1: targetMonth1,
    day: Math.min(day, maxDay)
  }
}

/**
 * Adds `months` (positive, zero, or negative) to an ISO calendar date (`YYYY-MM-DD`),
 * clamping the day to the last valid day of the destination month.
 * For example, `addCalendarMonths('2020-02-29', 12)` → `'2021-02-28'`.
 */
export function addCalendarMonths(isoDate: string, months: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate)
  if (!m || !m[1] || !m[2] || !m[3]) {
    throw new RangeError(`Invalid ISO date string: ${isoDate}`)
  }
  const next = addCalendarMonthsLocal(Number(m[1]), Number(m[2]), Number(m[3]), months)
  return `${String(next.year).padStart(4, '0')}-${String(next.month1).padStart(2, '0')}-${String(next.day).padStart(2, '0')}`
}
