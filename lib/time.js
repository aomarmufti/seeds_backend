// lib/time.js — UK wall-clock time, without a date library.
//
// Seeds teaches in UK time, and lessons repeat at the same *local* time each
// week. Adding 7×24h in UTC is wrong twice a year: a 4pm Tuesday lesson
// booked in March for ten weeks would silently become 5pm after the clocks go
// forward. These helpers do arithmetic on the London calendar instead.
const TZ = 'Europe/London';

const partsFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});

// The London calendar fields for an instant.
function londonParts(date) {
  const out = {};
  for (const p of partsFmt.formatToParts(date)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return out; // { year, month, day, hour, minute, second }
}

// Milliseconds London is ahead of UTC at `date` (0 in winter, 3_600_000 in summer).
function londonOffsetMs(date) {
  const p = londonParts(date);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

// A London wall-clock time → the real instant. Accepts "YYYY-MM-DD" or
// "YYYY-MM-DDTHH:MM". Returns null for anything else.
function londonToUtc(local) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(String(local || '').trim());
  if (!m) return null;
  const [, y, mo, d, h = '00', mi = '00'] = m;
  const naive = Date.UTC(+y, +mo - 1, +d, +h, +mi);
  if (Number.isNaN(naive)) return null;
  // Two passes settle the offset either side of a clock change.
  let guess = naive - londonOffsetMs(new Date(naive));
  guess = naive - londonOffsetMs(new Date(guess));
  const check = londonParts(new Date(guess));
  if (check.year !== +y || check.month !== +mo || check.day !== +d) return null; // e.g. 31 Feb
  return new Date(guess);
}

// Same London wall-clock time, `weeks` weeks later.
function addLondonWeeks(date, weeks) {
  const p = londonParts(date);
  const naive = Date.UTC(p.year, p.month - 1, p.day + weeks * 7, p.hour, p.minute, p.second);
  let guess = naive - londonOffsetMs(new Date(naive));
  guess = naive - londonOffsetMs(new Date(guess));
  return new Date(guess);
}

// "Tue 15 Dec 2026, 4:00pm"
function formatLondon(iso) {
  const d = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const date = d.toLocaleDateString('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const time = d.toLocaleTimeString('en-GB', { timeZone: TZ, hour: 'numeric', minute: '2-digit', hour12: true }).replace(' ', '');
  return `${date}, ${time}`;
}

// "YYYY-MM-DD" for the London calendar day containing `date`.
function londonDate(date) {
  const p = londonParts(date);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

// Inclusive London date range → [startInstant, endInstantExclusive).
function londonDayRange(fromDate, toDate) {
  const from = fromDate ? londonToUtc(fromDate) : null;
  let to = null;
  if (toDate) {
    const t = londonToUtc(toDate);
    if (t) to = addLondonDays(t, 1);
  }
  return { from, to };
}

function addLondonDays(date, days) {
  const p = londonParts(date);
  const naive = Date.UTC(p.year, p.month - 1, p.day + days, p.hour, p.minute, p.second);
  let guess = naive - londonOffsetMs(new Date(naive));
  guess = naive - londonOffsetMs(new Date(guess));
  return new Date(guess);
}

// The calendar facts the assistant needs to turn "this week" into dates.
function calendarContext(now = new Date()) {
  const p = londonParts(now);
  const dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(); // 0 = Sunday
  const mondayOffset = dow === 0 ? -6 : 1 - dow;
  const today = londonToUtc(londonDate(now));
  const monday = addLondonDays(today, mondayOffset);
  const sunday = addLondonDays(monday, 6);
  const monthStart = londonToUtc(`${p.year}-${String(p.month).padStart(2, '0')}-01`);
  const lastDay = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
  const monthEnd = londonToUtc(`${p.year}-${String(p.month).padStart(2, '0')}-${lastDay}`);
  return {
    now: formatLondon(now),
    today: londonDate(now),
    weekStart: londonDate(monday),
    weekEnd: londonDate(sunday),
    monthStart: londonDate(monthStart),
    monthEnd: londonDate(monthEnd),
  };
}

module.exports = {
  londonToUtc, addLondonWeeks, addLondonDays, formatLondon, londonDate,
  londonDayRange, calendarContext, londonParts,
};
