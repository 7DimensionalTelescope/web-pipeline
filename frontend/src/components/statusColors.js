/**
 * Colours and ordering shared by the queue/status badges and the pipeline
 * progress bars. Kept in one place so Queue and PipelineTable cannot drift
 * apart.
 * (Overview.js still has its own older copy of getStatusColor - missing the
 * "ready", "stashed" and "rejected" cases - and should import from here too.)
 *
 * The status vocabulary below was taken from the live scheduler payload
 * (/api/scheduler, 162,034 rows) rather than guessed. Every value the API
 * currently emits is listed:
 *
 *   Ready 109,526 | Failed 40,596 | Stashed 6,937 | Completed 4,280 |
 *   Rejected 674  | Processing 21
 *
 * "Rejected" was missing here and fell through to the same grey as "pending",
 * and it was missing from the sort ranking too - see STATUS_RANK.
 */

const STATUS_COLORS = {
  processing: "#FFA500", // orange
  pending: "#6c757d", // gray
  ready: "#17a2b8", // teal
  completed: "#28A745", // green
  failed: "#FF0000", // red
  rejected: "#8B0000", // dark red - terminal, but distinct from a run failure
  stashed: "#6f42c1", // purple
};

const DEFAULT_STATUS_COLOR = "#6c757d";

export function getStatusColor(status) {
  if (status == null) return DEFAULT_STATUS_COLOR;
  return STATUS_COLORS[String(status).toLowerCase()] || DEFAULT_STATUS_COLOR;
}

/**
 * Rank used when sorting the queue by status. Higher = more interesting, so
 * the default "status descending" view puts what is running now on top.
 *
 * An unranked status used to score 999, which meant anything the map did not
 * know about sorted *first* in descending order: the 674 live "Rejected" rows
 * pushed the 21 "Processing" rows off the first page. Unknown statuses now
 * rank below everything known instead.
 */
const STATUS_RANK = {
  processing: 6,
  ready: 5,
  pending: 4,
  completed: 3,
  failed: 2,
  stashed: 1,
  rejected: 0,
};

const UNKNOWN_STATUS_RANK = -1;

export function getStatusRank(status) {
  if (status == null) return UNKNOWN_STATUS_RANK;
  const rank = STATUS_RANK[String(status).toLowerCase()];
  return rank === undefined ? UNKNOWN_STATUS_RANK : rank;
}

/** Ascending comparator on status rank; the table negates it for descending. */
export function compareStatus(a, b) {
  return getStatusRank(a) - getStatusRank(b);
}

export function getProgressColor(progress, errors) {
  if (errors && errors > 0) return "#FF0000"; // red for error
  if (progress === 0) return "#fffbe6"; // very pale yellow for 0
  if (progress > 0 && progress < 100) return "#FFA500"; // orange for in progress
  if (progress === 100) return "#28A745"; // green for complete
  return "#fffbe6";
}
