/**
 * Shared pieces of the Stale tab: the order and colour of each stale reason,
 * and the time and count formats every section uses.
 */

// Fixed order, so a reason keeps its colour whichever reasons are present.
// Validated as a categorical set on white (dataviz validate_palette.js): the
// orange and aqua sit below 3:1, so every chart also prints its counts.
export const REASONS = ['remade', 'source-remade', 'orphaned', 'raw-absent'];

const REASON_COLORS = {
  remade: '#1976d2',
  'source-remade': '#f47230',
  orphaned: '#00b894',
  'raw-absent': '#6a4ce2',
};

const OTHER_COLOR = '#6c757d';

// For counts that are not split by reason.
export const NEUTRAL_COLOR = '#8a939b';

// The service runs hourly: a snapshot older than two runs means it has stopped.
export const OLD_SNAPSHOT_SECONDS = 2 * 3600;

export const PRIMARY_COLOR = '#1976d2';

export const REASON_HELP = {
  remade: 'the image itself was made again',
  'source-remade': 'something it was made from was made again',
  orphaned: 'what it was made from no longer exists',
  'raw-absent': 'its raw frame is missing',
};

// What may have been re-made above a stale product (the `source` filter).
export const SOURCE_TOKENS = [
  'bias', 'dark', 'flat', 'flatdark', 'dark_bias', 'flat_bias', 'flatdark_bias',
  'single', 'coadd', 'reference',
];

export function reasonColor(reason) {
  return REASON_COLORS[reason] || OTHER_COLOR;
}

/** Known reasons first, in the fixed order, then any the server adds. */
export function orderReasons(reasons) {
  const known = REASONS.filter((r) => reasons.includes(r));
  const extra = reasons.filter((r) => !REASONS.includes(r)).sort();
  return [...known, ...extra];
}

export function formatCount(n) {
  return n == null ? '' : Number(n).toLocaleString('en-US');
}

const trimZero = (text) => text.replace(/\.0$/, '');

/** 940, 5,747 -> "5.7K", 20,000 -> "20K": one format for every label of a chart. */
export function formatCompact(n) {
  if (n < 1000) return formatCount(n);
  if (n < 1e6) return `${trimZero((n / 1000).toFixed(n < 1e5 ? 1 : 0))}K`;
  return `${trimZero((n / 1e6).toFixed(1))}M`;
}

// An empty set of sources is a fact (nothing above was re-made), not an unknown: the chart, the chip and the table say so alike.
export const NO_SOURCE = 'no re-made source';

/** "dark,flat" -> "dark, flat"; an empty set is NO_SOURCE. */
export function formatSources(sources) {
  const list = Array.isArray(sources) ? sources : (sources || '').split(',').filter(Boolean);
  return list.length ? list.join(', ') : NO_SOURCE;
}

/** ISO 8601 with offset -> "2026-12-10 16:26 UTC". */
export function formatUtc(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** ISO 8601 with offset -> "12-10 04:00" (UTC; the caller says so once). */
export function formatShortUtc(iso) {
  const full = formatUtc(iso);
  return full.endsWith(' UTC') ? full.slice(5, -4) : full;
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return 'less than a minute';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

/** A wait, rounded up to the minute: the button is not enabled earlier than it says. */
export function formatWait(seconds) {
  return formatDuration(Math.ceil((Number(seconds) || 0) / 60) * 60);
}

export function secondsSince(iso, now = Date.now()) {
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? null : (now - t) / 1000;
}
