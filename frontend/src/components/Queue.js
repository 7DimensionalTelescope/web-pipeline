import React, { useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import { useReactTable, getCoreRowModel, flexRender } from "@tanstack/react-table";
import axios from "axios";
import { baseurl, REFRESH_INTERVALS } from '../config';
import { usePolling } from '../hooks/usePolling';
import Popup from './Popup';
import { compareStatus, getStatusColor } from './statusColors';
import "../styles/PipelineTable.css";
import "../styles/Queue.css";
import CircularProgress from '@mui/material/CircularProgress';
import DescriptionIcon from '@mui/icons-material/Description';
import SettingsIcon from '@mui/icons-material/Settings';
import BugReportIcon from '@mui/icons-material/BugReport';
import ImageIcon from '@mui/icons-material/Image';
import ArchiveIcon from '@mui/icons-material/Archive';
import DeleteIcon from '@mui/icons-material/Delete';
import RefreshIcon from '@mui/icons-material/Refresh';
import PasswordForm from './PasswordForm';

/* ---------------------------------------------------------------------------
 * Scale
 *
 * /api/scheduler is not a small table: it returns the whole scheduler DB.
 * Measured against the live server on 2026-08-02: 162,034 rows, ~51 MB of
 * JSON, re-fetched every 20 s. Everything below is written for that size -
 * one pass over the data wherever a pass is needed, and never more than one
 * page of rows handed to react-table.
 * ------------------------------------------------------------------------ */

const ROWS_PER_PAGE = 100;

// Statuses that start unticked. Both are terminal and neither represents work
// the pipeline still intends to do: "stashed" was set aside deliberately and
// "rejected" never ran. Between them they account for 7,622 of the live 162k
// rows, so leaving them out by default keeps the first view about work that is
// actually pending or has just finished. Both remain one click away, and their
// full counts still show next to the checkbox.
const STATUSES_OFF_BY_DEFAULT = new Set(['rejected', 'stashed']);

// Every filter group keys its state by the lower-cased value, because the table
// stores them capitalised ("Processing", "User-input") and the server matches
// case-insensitively. One helper for all three groups, so a key can never be
// spelled one way in state and another in the checkbox that writes it.
const normalizeStatusKey = (s) => (s == null || s === "" ? "unknown" : String(s)).toLowerCase();

/**
 * Turn a server count map into the checkbox list for one filter group.
 *
 * The options MUST come from the data. Run and Group used to be hardcoded -
 * `['daily','too','reprocess','user-input']` and `['preprocess','science']` -
 * alongside a matching hardcoded initial state. No `preprocess` config_type
 * exists in the database, so it rendered as a ticked box for something real,
 * and unticking the only genuine option ("science") sent
 * `config_type=preprocess`, which matches zero rows: the queue went blank with
 * no way to tell why.
 */
function optionsFromCounts(counts) {
  const labels = new Map(); // normalised key -> label as the API spells it
  const totals = new Map();
  Object.entries(counts || {}).forEach(([raw, n]) => {
    const key = normalizeStatusKey(raw);
    if (!labels.has(key)) labels.set(key, raw || 'Unknown');
    totals.set(key, (totals.get(key) || 0) + n);
  });
  const keys = Array.from(labels.keys()).sort((a, b) =>
    labels.get(a).localeCompare(labels.get(b))
  );
  return { keys, labels, totals };
}

/**
 * Keep the previous array when its contents have not changed.
 *
 * The option lists are rebuilt from `serverStats`, and every poll replaces that
 * object - so the arrays get a fresh identity every 20 s even though the set of
 * statuses never moves. They feed `queryParams`, which feeds the fetch
 * callback, which feeds the effect that fetches: a new identity there is an
 * infinite request loop, not just a wasted render.
 */
function useStableList(list) {
  const ref = React.useRef(list);
  const prev = ref.current;
  const same =
    prev.length === list.length && prev.every((value, i) => value === list[i]);
  if (!same) ref.current = list;
  return ref.current;
}

/**
 * Which values of one group to send to the server.
 *
 * `options` is the full list of choices, not `Object.keys(state)`: state only
 * holds the boxes that have been seeded or clicked, so comparing against it
 * treated "all the ones I have touched" as "all of them" and silently dropped
 * the filter.
 *
 *   null  -> every box ticked, so send no constraint at all (the cheap query)
 *   []    -> no box ticked, so match nothing
 *   [...] -> that subset
 */
function selectedOf(state, options) {
  if (!options || options.length === 0) return null;
  // `!== false` matches how the checkboxes render, so an option that has not
  // been seeded yet counts as ticked in both places.
  const on = options.filter((key) => (state || {})[key] !== false);
  if (on.length === options.length) return null;
  return on;
}

/* --- stable row identity ------------------------------------------------- */

/**
 * The scheduler `index` column is the queue's primary key: verified unique
 * across all 162,034 live rows (and `config` is too, as a second choice).
 * Rows used to be keyed by their position in the array, so any re-sort or
 * filter change made React throw away every <tr> and build it again instead
 * of moving the existing ones.
 */
function rowIdentity(item) {
  if (item == null) return null;
  if (item.index !== null && item.index !== undefined) return `i${item.index}`;
  if (item.config) return `c${item.config}`;
  return null;
}

/**
 * Keys for one rendered page. Identity collisions cannot happen with the
 * current data, but if the DB ever did serve a duplicate index we must still
 * hand React unique keys, so collisions get a positional suffix rather than
 * silently duplicating.
 */
function buildRowKeys(rows) {
  const keys = new Array(rows.length);
  const seen = new Set();
  for (let i = 0; i < rows.length; i += 1) {
    const base = rowIdentity(rows[i]) || `p${i}`;
    let key = base;
    let dup = 1;
    while (seen.has(key)) {
      key = `${base}~${dup}`;
      dup += 1;
    }
    seen.add(key);
    keys[i] = key;
  }
  return keys;
}

/* --- poll merging -------------------------------------------------------- */

/**
 * True when the "Elapsed" cell is computed from the clock rather than from the
 * payload (no duration yet, but the task has started). Such a row must never
 * keep its previous object identity, or its running timer would freeze.
 */
function hasLiveElapsed(row) {
  return (row.duration === null || row.duration === undefined) && Boolean(row.process_start);
}

/**
 * Compares every own field, so no change can slip through - it makes no
 * assumption about which fields the endpoint sends. for-in rather than
 * Object.keys because this runs 162k times per poll and building a key array
 * per row costs more than the comparison itself (measured in node against the
 * live payload: 30 ms vs 52 ms over the full set).
 */
function shallowEqualRow(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  let countA = 0;
  for (const key in a) {
    countA += 1;
    if (!Object.is(a[key], b[key])) return false;
  }
  // Only reached when every field of `a` matched, so this allocation is on the
  // "row unchanged" path and guards against `b` carrying an extra field.
  return countA === Object.keys(b).length;
}

/** Same queue entry? Allocation-free version of comparing rowIdentity(). */
function sameIdentity(a, b) {
  if (a == null || b == null) return false;
  if (a.index !== null && a.index !== undefined) return a.index === b.index;
  return Boolean(a.config) && a.config === b.config;
}

function indexRowsByIdentity(rows) {
  const map = new Map();
  for (let i = 0; i < rows.length; i += 1) {
    const key = rowIdentity(rows[i]);
    if (key !== null) map.set(key, rows[i]);
  }
  return map;
}

/**
 * Reuse the previous object for every row the poll did not actually change,
 * and reuse the previous *array* when nothing changed at all.
 *
 * A poll used to replace all 162k row objects wholesale, so every downstream
 * memo (filter, sort, page) and every rendered row was invalidated even on the
 * polls where the queue did not move. Preserved identity lets React.memo skip
 * untouched rows, and an unchanged array makes setState a no-op.
 */
function mergeQueueRows(prev, next) {
  if (!prev || prev.length === 0) return next;

  const merged = new Array(next.length);
  let identical = prev.length === next.length;
  // The endpoint returns rows ordered by scheduler index, so the two arrays
  // normally line up and the previous row can be found by position. Only when
  // that breaks (an entry was added or removed) do we pay for a key index.
  let previousByKey = null;
  for (let i = 0; i < next.length; i += 1) {
    const row = next[i];
    let old = prev[i];
    if (!sameIdentity(old, row)) {
      if (previousByKey === null) previousByKey = indexRowsByIdentity(prev);
      const key = rowIdentity(row);
      old = key === null ? undefined : previousByKey.get(key);
    }
    if (old !== undefined && !hasLiveElapsed(row) && shallowEqualRow(old, row)) {
      merged[i] = old;
      if (identical && prev[i] !== old) identical = false;
    } else {
      merged[i] = row;
      identical = false;
    }
  }
  return identical ? prev : merged;
}

/* --- sorting ------------------------------------------------------------- */

const compareText = (a, b) => {
  const aNil = a === null || a === undefined;
  const bNil = b === null || b === undefined;
  if (aNil || bNil) return aNil && bNil ? 0 : aNil ? 1 : -1; // missing values last
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
};

const compareNumber = (a, b) => {
  const na = a === null || a === undefined || a === "" ? null : Number(a);
  const nb = b === null || b === undefined || b === "" ? null : Number(b);
  const aNil = na === null || Number.isNaN(na);
  const bNil = nb === null || Number.isNaN(nb);
  if (aNil || bNil) return aNil && bNil ? 0 : aNil ? 1 : -1; // missing values last
  return na - nb;
};

/**
 * Sorting is done here, over the plain data, instead of by react-table's
 * sorted row model. The row model would first wrap all 162k rows in Row
 * objects with per-row accessor caches and then sort those - for a page of
 * 100. Column ids match the column defs below; `status` uses the shared rank
 * from statusColors.js.
 */
const COLUMN_SORTERS = {
  input_type: { value: (r) => r.input_type, compare: compareText },
  config_type: { value: (r) => r.config_type, compare: compareText },
  priority: { value: (r) => r.priority, compare: compareNumber },
  status: { value: (r) => r.status, compare: compareStatus },
  // Empty dispatch is the local host; match what the Host cell displays.
  host: { value: (r) => r.dispatch || "proton", compare: compareText },
  pid_state_thread_vmrss: { value: (r) => r.pid, compare: compareNumber },
};

function sortQueueRows(rows, sorting) {
  const specs = [];
  (sorting || []).forEach((s) => {
    const sorter = COLUMN_SORTERS[s.id];
    if (sorter) specs.push({ ...sorter, desc: Boolean(s.desc) });
  });
  if (specs.length === 0) return rows;

  const sorted = rows.slice();
  sorted.sort((a, b) => {
    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i];
      const result = spec.compare(spec.value(a), spec.value(b));
      if (result !== 0) return spec.desc ? -result : result;
    }
    // Deterministic tiebreak: scheduler index ascending, which is both the
    // order the API returns rows in and the order a stable sort used to leave
    // ties in. Without it, ties could shuffle between polls.
    return (a.index ?? 0) - (b.index ?? 0);
  });
  return sorted;
}

/* --- one memoised row ---------------------------------------------------- */

const QueueTableRow = React.memo(
  function QueueTableRow({ row }) {
    return (
      <tr className="pipeline-row">
        {row.getVisibleCells().map((cell) => (
          <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
        ))}
      </tr>
    );
  },
  /*
   * A row's output is a pure function of (row.original, the column defs).
   *  - row.original identity changes whenever any field of that row changed,
   *    because mergeQueueRows only reuses an object when every field is
   *    Object.is-equal to the freshly fetched one.
   *  - the one cell that is *not* a pure function of the payload (Elapsed,
   *    which counts up from process_start using the current clock) belongs to
   *    rows hasLiveElapsed() refuses to reuse, so those re-render every poll.
   *  - `columns` is compared by identity, so if a handler (and therefore the
   *    column defs) ever changes, every row re-renders rather than keeping a
   *    stale closure.
   * A skipped render therefore cannot show stale content.
   */
  (prev, next) =>
    prev.columns === next.columns &&
    prev.row.id === next.row.id &&
    prev.row.original === next.row.original
);

const Queue = () => {
  const [queueData, setQueueData] = useState([]);
  const [error, setError] = useState(null);
  const [sorting, setSorting] = useState([
    { id: "status", desc: true },
    { id: "priority", desc: true }
  ]);
  const [showLoading, setShowLoading] = useState(true);
  const [popupContent, setPopupContent] = useState(null);
  const [isPasswordFormOpen, setIsPasswordFormOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState(null);
  const [page, setPage] = useState(0);
  // Whole-table aggregates from the API envelope; null against a pre-pagination backend.
  const [serverStats, setServerStats] = useState(null);
  // Mirrors "we hold a server session". The cookie is HttpOnly so we cannot
  // read it; a 401 from any action resets this.
  const [isUnlocked, setIsUnlocked] = useState(false);
  const [configNameFilter, setConfigNameFilter] = useState("");
  // The input stays controlled and instant; re-filtering 162k rows happens at
  // the lower priority React gives a deferred value, so typing never waits for
  // it (React 19 keeps the previous list on screen until the new one is ready).
  const deferredConfigFilter = useDeferredValue(configNameFilter);

  // Filter state. All three groups start empty and are seeded from the server's
  // whole-table counts once they arrive; an unseeded option reads as ticked.
  // Hardcoding the keys here is what produced the "no list" bug - see
  // optionsFromCounts.
  const [filters, setFilters] = useState({ run: {}, group: {}, status: {}, host: {} });

  /**
   * Everything the summary box and the filter panel need, in a single pass.
   * This used to be three reduces plus a fourth pass for the status list -
   * and, worst of all, one `queueData.filter(...)` per status checkbox
   * *inside JSX*, which re-counted 162k rows once per status on every single
   * render (~1M comparisons per keystroke).
   */
  const queueStats = useMemo(() => {
    const byStatus = new Map(); // label as the API spells it -> count
    const byRun = new Map();
    const byGroup = new Map();
    const byHost = new Map();
    const countsByStatusKey = new Map(); // normalised key -> count

    if (serverStats?.counts) {
      // Server aggregates cover the whole table, so the summary boxes stay
      // truthful even though only a window of rows was downloaded.
      Object.entries(serverStats.counts).forEach(([status, n]) => {
        byStatus.set(status || 'Unknown', n);
        countsByStatusKey.set(normalizeStatusKey(status), n);
      });
      Object.entries(serverStats.byInputType || {}).forEach(([run, n]) =>
        byRun.set(run || 'Unknown', n)
      );
      Object.entries(serverStats.byConfigType || {}).forEach(([group, n]) =>
        byGroup.set(group || 'Unknown', n)
      );
      Object.entries(serverStats.byDispatch || {}).forEach(([host, n]) =>
        byHost.set(host || 'proton', n)
      );
    } else {
      for (let i = 0; i < queueData.length; i += 1) {
        const item = queueData[i];
        const status = item.status || 'Unknown';
        byStatus.set(status, (byStatus.get(status) || 0) + 1);
        const run = item.input_type || 'Unknown';
        byRun.set(run, (byRun.get(run) || 0) + 1);
        const group = item.config_type || 'Unknown';
        byGroup.set(group, (byGroup.get(group) || 0) + 1);
        const host = item.dispatch || 'proton';
        byHost.set(host, (byHost.get(host) || 0) + 1);
        const key = normalizeStatusKey(item.status);
        countsByStatusKey.set(key, (countsByStatusKey.get(key) || 0) + 1);
      }
    }

    // Most active status first; anything the rank does not know about is
    // listed after the known ones, alphabetically.
    const statusOptions = Array.from(countsByStatusKey.keys()).sort((a, b) => {
      const byRank = compareStatus(b, a);
      return byRank !== 0 ? byRank : a.localeCompare(b);
    });

    // Run, Group and Host checkboxes come from the same aggregates, so the
    // panel can only ever offer values that exist.
    const run = optionsFromCounts(Object.fromEntries(byRun));
    const group = optionsFromCounts(Object.fromEntries(byGroup));
    const host = optionsFromCounts(Object.fromEntries(byHost));

    return {
      total: serverStats?.total ?? queueData.length,
      loaded: queueData.length,
      isWindowed: (serverStats?.total ?? queueData.length) > queueData.length,
      byStatus: Array.from(byStatus.entries()),
      byRun: Array.from(byRun.entries()),
      byGroup: Array.from(byGroup.entries()),
      byHost: Array.from(byHost.entries()),
      countsByStatusKey,
      statusOptions,
      runOptions: run.keys,
      runLabels: run.labels,
      groupOptions: group.keys,
      groupLabels: group.labels,
      hostOptions: host.keys,
      hostLabels: host.labels,
    };
  }, [queueData, serverStats]);

  const statusOptionsInData = useStableList(queueStats.statusOptions);
  const runOptions = useStableList(queueStats.runOptions);
  const groupOptions = useStableList(queueStats.groupOptions);
  const hostOptions = useStableList(queueStats.hostOptions);

  // Seed every group from the options the server reported. Only statuses have a
  // non-default: everything else starts ticked.
  useEffect(() => {
    setFilters((prev) => {
      let changed = false;
      const next = { ...prev };
      const seed = (name, options, isOn) => {
        const group = { ...prev[name] };
        options.forEach((key) => {
          if (group[key] === undefined) {
            group[key] = isOn(key);
            changed = true;
          }
        });
        next[name] = group;
      };
      seed('status', statusOptionsInData, (k) => !STATUSES_OFF_BY_DEFAULT.has(k));
      seed('run', runOptions, () => true);
      seed('group', groupOptions, () => true);
      seed('host', hostOptions, () => true);
      return changed ? next : prev;
    });
  }, [statusOptionsInData, runOptions, groupOptions, hostOptions]);

  const queryParams = useMemo(() => {
    const p = { limit: ROWS_PER_PAGE, offset: page * ROWS_PER_PAGE, order: 'active' };
    // `null` means "every box ticked" and is left off the query entirely. An
    // empty array is sent as an empty value, which the server reads as "match
    // nothing" - unticking everything must show nothing, not everything.
    const st = selectedOf(filters.status, statusOptionsInData);
    if (st) p.status = st.join(',');
    const run = selectedOf(filters.run, runOptions);
    if (run) p.input_type = run.join(',');
    const grp = selectedOf(filters.group, groupOptions);
    if (grp) p.config_type = grp.join(',');
    const host = selectedOf(filters.host, hostOptions);
    if (host) p.dispatch = host.join(',');
    const q = deferredConfigFilter.trim();
    if (q) p.search = q;
    return p;
  }, [filters, page, deferredConfigFilter, statusOptionsInData, runOptions, groupOptions, hostOptions]);

  // Fetch one page of the queue.
  //
  // The unpaginated endpoint returned all 162k rows - 49 MB of JSON, every
  // poll - to render a hundred. Filtering and paging now happen in SQL, so
  // every status is reachable: a client-side filter could only ever narrow
  // whatever window had been downloaded, which left Failed, Stashed, Completed
  // and Rejected showing zero rows against a non-zero count.
  //
  // Replies are applied in issue order, never arrival order. A poll, a filter
  // change and a page change can all be in flight at once; without this a slow
  // reply for a query nobody is looking at any more overwrites the rows for the
  // one they are.
  const requestSeqRef = React.useRef(0);

  const fetchQueueData = useCallback(async (showSpinner = false) => {
    if (showSpinner) setShowLoading(true);
    const seq = (requestSeqRef.current += 1);
    try {
      const response = await axios.get(baseurl + '/scheduler', {
        params: queryParams,
      });
      if (seq !== requestSeqRef.current) return; // superseded while in flight
      const payload = response.data;
      // Tolerate the pre-pagination shape (a bare array) so a stale backend
      // degrades to "no totals" instead of a blank page.
      const data = Array.isArray(payload) ? payload : (payload.data || []);

      // No id/key is stamped onto the rows here any more: that copied every
      // one of 162k objects on every poll purely to invent a key that was the
      // array position anyway. Keys come from the scheduler index instead.
      setQueueData((prev) => mergeQueueRows(prev, data));
      setServerStats(
        Array.isArray(payload)
          ? null
          : {
              // Rows matching the current filters - drives the pager.
              matching: payload.total ?? data.length,
              // Whole-table counts, so a filter group still shows what each
              // option would yield rather than collapsing to zero.
              total: payload.total_all ?? payload.total ?? data.length,
              counts: payload.counts_all || payload.counts || null,
              byInputType:
                payload.counts_all_by_input_type || payload.counts_by_input_type || null,
              byConfigType:
                payload.counts_all_by_config_type || payload.counts_by_config_type || null,
              byDispatch:
                payload.counts_all_by_dispatch || payload.counts_by_dispatch || null,
            }
      );
      setError(null);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      console.error("Error fetching queue data:", err);
      setError("Failed to load queue data");
    } finally {
      if (showSpinner) setShowLoading(false);
    }
  }, [queryParams]);

  // Background poll, suspended while the tab is hidden (see usePolling).
  const pollQueue = useCallback(() => fetchQueueData(false), [fetchQueueData]);
  usePolling(pollQueue, REFRESH_INTERVALS.scheduler, { immediate: false });

  // Refetch whenever the query changes (a filter, the search, the page), but
  // show the full-panel spinner only on the very first load.
  //
  // This effect re-runs on every query change, and it used to pass `true` every
  // time. The spinner replaces the entire view - filter panel included - so
  // each click on a checkbox tore the queue and the checkboxes off the screen
  // until the request came back. Ticking four statuses in a row meant four
  // blank flashes, and on a slow query it just looked like the list was gone.
  const hasLoadedOnceRef = React.useRef(false);
  useEffect(() => {
    fetchQueueData(!hasLoadedOnceRef.current);
    hasLoadedOnceRef.current = true;
  }, [fetchQueueData]);

  const closePopup = useCallback(() => setPopupContent(null), []);

  const handleContentClick = useCallback((row, dtype) => {
    let filePath = '';

    if (dtype === 'config') {
      filePath = row.config || row.config_file || 'Config file not available';
    } else if (dtype === 'log') {
      filePath = row.log_file;
      if (!filePath && row.config) {
        // Construct log file path from config path
        filePath = row.config.replace(/\.yml$/, '.log');
      }
      if (!filePath) {
        setPopupContent('Log file not available');
        return;
      }
    } else if (dtype === 'debug') {
      filePath = row.debug_file;
      if (!filePath && row.config) {
        // Construct debug file path from config path: .yml -> _debug.log
        filePath = row.config.replace(/\.yml$/, '_debug.log');
      }
      if (!filePath) {
        setPopupContent('Debug file not available');
        return;
      }
    }

    if (filePath === 'Config file not available' || !filePath) {
      setPopupContent(filePath || 'File not available');
      return;
    }

    // Fetch file content from backend
    fetch(baseurl + `/text?file_path=${encodeURIComponent(filePath)}`)
      .then(response => {
        if (!response.ok) throw new Error('Network response was not ok');
        return response.json();
      })
      .then(data => {
        if (data.error) {
          console.error('Error:', data.error);
          setPopupContent(data.error);
        } else {
          const content = data.type === 'config' ? JSON.stringify(data.content, null, 2) : data.content;
          setPopupContent(content || 'No content available');
        }
      })
      .catch(error => {
        console.error(`Error fetching ${dtype} file:`, error);
        setPopupContent(`Error loading ${dtype} file`);
      });
  }, []);

  // Note: images are looked up by config path here, so the nightdate/obj/unit
  // query-string builder PipelineTable uses is not needed in this component.

  const handleImageClick = useCallback(async (row) => {
    try {
      const response = await axios.get(baseurl+`/images?config=${encodeURIComponent(row.config)}`);
      if (!response.data.success) {
        console.error('Error fetching images:', response.data.error);
        setPopupContent(response.data.error || 'Error loading images');
        return;
      }
      setPopupContent({
        type: 'images',
        rowData: row,
        content: response.data.images || [],
        names: response.data.names
      });
    } catch (err) {
      console.error('Error fetching images:', err);
      setPopupContent({ type: 'error', content: 'Failed to load images' });
    }
  }, []);

  const handleSingleImageClick = useCallback(async (filename) => {
    try {
      const response = await axios.get(baseurl+`/image?filename=${encodeURIComponent(filename)}`, {
        responseType: 'blob'  // Set the responseType to 'blob' to handle image data
      });
      const imageBlob = response.data;
      const imageUrl = URL.createObjectURL(imageBlob);  // Create an object URL for the image
      window.open(imageUrl, '_blank');
    } catch (err) {
      console.error('Error fetching image:', err);
    }
  }, []);

  // These three endpoints now require a server-side session (the password
  // check used to be client-side only, so anyone could curl them). The session
  // cookie is HttpOnly, so the UI cannot inspect it - it learns the session has
  // expired from a 401 and re-prompts.
  const runTaskAction = useCallback(async (verb, path, index) => {
    try {
      await axios.post(`${baseurl}${path}?index=${encodeURIComponent(index)}`, null, {
        withCredentials: true,
      });
      fetchQueueData(true);
      return true;
    } catch (err) {
      console.error(`Error calling ${path}:`, err);
      if (err.response?.status === 401) {
        setIsUnlocked(false); // session gone - make the next action re-prompt
        alert(`Your session has expired. Please enter the password again to ${verb} this task.`);
      } else {
        alert(`Failed to ${verb} task: ${err.response?.data?.error || err.message}`);
      }
      return false;
    }
  }, [fetchQueueData]);

  const handleStashClick = useCallback(
    (index) => runTaskAction('stash', '/stash-task', index), [runTaskAction]);

  const handleRemoveClick = useCallback(
    (index) => runTaskAction('remove', '/remove-task', index), [runTaskAction]);

  const handleRerunClick = useCallback(
    (index) => runTaskAction('rerun', '/rerun-task', index), [runTaskAction]);

  const requestPasswordForAction = useCallback((action) => {
    // Already holding a valid session: go straight through. If it has expired
    // server-side, runTaskAction's 401 branch clears isUnlocked and the next
    // attempt prompts again.
    if (isUnlocked) {
      action();
      return;
    }
    setPendingAction(() => action);
    setIsPasswordFormOpen(true);
  }, [isUnlocked]);

  const handlePasswordSubmit = useCallback(async () => {
    setIsPasswordFormOpen(false);
    setIsUnlocked(true); // PasswordForm only calls this after a 200 from the server

    if (!pendingAction) {
      return;
    }

    const actionToRun = pendingAction;
    setPendingAction(null);
    await actionToRun();
  }, [pendingAction]);

  const handlePasswordCancel = useCallback(() => {
    setIsPasswordFormOpen(false);
    setPendingAction(null);
  }, []);

  // Columns definition
  const columns = useMemo(
    () => [
      {
        header: "Config",
        accessorKey: "config",
        enableSorting: false,
        cell: ({ getValue }) => {
          const value = getValue();
          if (!value) return "N/A";
          // Extract basename from path
          let basename = value.split('/').pop() || value;
          // Remove .yml extension if present
          if (basename.endsWith('.yml')) {
            basename = basename.slice(0, -4);
          }
          return (
            <div className="config-cell">
              {basename}
            </div>
          );
        },
      },
      {
        header: "Run",
        accessorKey: "input_type",
        enableSorting: true,
        cell: ({ getValue }) => {
          const value = getValue();
          if (!value) return "N/A";
          // Capitalize first letter
          return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
        },
      },
      {
        header: "Group",
        accessorKey: "config_type",
        enableSorting: true,
        cell: ({ getValue }) => {
          const value = getValue();
          if (!value) return "N/A";
          // Capitalize first letter
          return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
        },
      },
      {
        header: "Priority",
        accessorKey: "priority",
        enableSorting: true,
      },
      {
        header: "Status",
        accessorKey: "status",
        enableSorting: true,
        cell: ({ getValue }) => {
          const value = getValue();
          return (
            <div
              className="status-badge"
              style={{ '--status-color': getStatusColor(value) }}
            >
              {value || "N/A"}
            </div>
          );
        },
      },
      {
        header: "Elapsed",
        id: "processing_time",
        enableSorting: false,
        cell: ({ row }) => {
          const duration = row.original.duration;
          const processStart = row.original.process_start;

          let displayDuration = null;

          if (duration !== null && duration !== undefined) {
            displayDuration = duration;
          } else if (processStart) {
            try {
              const startTime = new Date(processStart);
              const now = new Date();
              const diffSeconds = (now - startTime) / 1000;
              if (diffSeconds >= 0) {
                displayDuration = diffSeconds;
              }
            } catch (e) {
              // Invalid date, leave as null
            }
          }

          if (displayDuration === null || displayDuration === undefined) {
            return "";
          }

          // Format duration nicely
          const seconds = Math.floor(displayDuration);
          const hours = Math.floor(seconds / 3600);
          const minutes = Math.floor((seconds % 3600) / 60);
          const secs = seconds % 60;

          if (hours > 0) {
            return `${hours}h ${minutes}m ${secs}s`;
          } else if (minutes > 0) {
            return `${minutes}m ${secs}s`;
          } else {
            return `${displayDuration.toFixed(1)}s`;
          }
        },
      },
      {
        // Scheduler column was renamed external → dispatch; empty = local host.
        header: "Host",
        id: "host",
        accessorKey: "dispatch",
        enableSorting: true,
        cell: ({ getValue }) => getValue() || "proton",
      },
      {
        header: "PID",
        id: "pid_state_thread_vmrss",
        accessorKey: "pid",
        enableSorting: true,
        cell: ({ row }) => {
          const pid = row.original.pid;
          const state = row.original.state;
          const threads = row.original.threads;
          const vmrssKb = row.original.vmrss_kb;

          let stateStr = state || "";
          let threadsStr = threads !== null && threads !== undefined ? threads.toString() : "";
          let vmrssStr = "";

          if (vmrssKb !== null && vmrssKb !== undefined) {
            const mb = vmrssKb / 1024;
            if (mb >= 1024) {
              const gb = mb / 1024;
              vmrssStr = gb.toLocaleString(undefined, { maximumFractionDigits: 2 }) + " GB";
            } else {
              vmrssStr = mb.toLocaleString(undefined, { maximumFractionDigits: 0 }) + " MB";
            }
          }

          const parts = [];
          if (stateStr) parts.push(stateStr);
          if (threadsStr) parts.push(threadsStr);
          if (vmrssStr) parts.push(vmrssStr);

          const secondLine = parts.length > 0 ? `(${parts.join(" / ")})` : "";

          return (
            <div className="pid-cell">
              <div>{pid || ""}</div>
              {secondLine && <div className="pid-second-line">{secondLine}</div>}
            </div>
          );
        },
      },
      {
        header: "Actions",
        id: "actions",
        enableSorting: false,
        cell: ({ row }) => {

          return (
            <div className="action-buttons">
              <button
                className="icon-btn"
                title="Image"
                onClick={() => handleImageClick(row.original)}
              >
                <ImageIcon fontSize="small" />
              </button>
              <button
                className="icon-btn"
                title="Config"
                onClick={() => handleContentClick(row.original, 'config')}
              >
                <SettingsIcon fontSize="small" />
              </button>
              <button
                className="icon-btn"
                title="Log"
                onClick={() => handleContentClick(row.original, 'log')}
              >
                <DescriptionIcon fontSize="small" />
              </button>
              <button
                className="icon-btn"
                title="Debug"
                onClick={() => handleContentClick(row.original, 'debug')}
              >
                <BugReportIcon fontSize="small" />
              </button>
              <button
                className="icon-btn"
                title="Stash"
                onClick={() => requestPasswordForAction(() => handleStashClick(row.original.index))}
              >
                <ArchiveIcon fontSize="small" />
              </button>
              <button
                className="icon-btn"
                title="Remove"
                onClick={() => requestPasswordForAction(() => handleRemoveClick(row.original.index))}
              >
                <DeleteIcon fontSize="small" />
              </button>
              <button
                className="icon-btn"
                title="Rerun"
                onClick={() => requestPasswordForAction(() => handleRerunClick(row.original.index))}
              >
                <RefreshIcon fontSize="small" />
              </button>
            </div>
          );
        },
      },
    ],
    [handleContentClick, handleImageClick, handleStashClick, handleRemoveClick, handleRerunClick, requestPasswordForAction]
  );


  // Filtering and ordering are done by SQL now, so `queueData` IS the page:
  // it already matches the selected statuses/run/group/search and arrives in
  // active-first order. Sorting the page locally still works for the column
  // headers, and only ever touches ROWS_PER_PAGE rows.
  const pageRows = useMemo(
    () => sortQueueRows(queueData, sorting),
    [queueData, sorting]
  );
  const pageKeys = useMemo(() => buildRowKeys(pageRows), [pageRows]);

  const table = useReactTable({
    data: pageRows,
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualSorting: true, // sortQueueRows above owns the ordering
    onSortingChange: setSorting,
    state: { sorting },
    getRowId: (row, index) => pageKeys[index] || `p${index}`,
  });

  const handleFilterChange = useCallback((category, value) => {
    setFilters(prev => ({
      ...prev,
      [category]: {
        ...prev[category],
        // `!== false`, not `!value`: an option that has not been seeded yet
        // renders as ticked, so the first click on it must untick it. `!value`
        // turned undefined into true and the box appeared to ignore the click.
        [value]: prev[category][value] === false
      }
    }));
    // Reset here rather than in an effect on `filters`. An effect runs *after*
    // the render that already rebuilt queryParams with the old page, so the
    // component fired a request for (new filter, old offset) and then a second
    // one for (new filter, offset 0). Whichever landed last won, and the first
    // was frequently an empty page past the end of the new result set.
    setPage(0);
  }, []);

  // The search box is deferred, so its committed value arrives a render later
  // and cannot be reset alongside the keystroke.
  useEffect(() => {
    setPage(0);
  }, [deferredConfigFilter]);

  const tableRows = table.getRowModel().rows;
  const matchingRows = serverStats?.matching ?? pageRows.length;
  const pageCount = Math.max(1, Math.ceil(matchingRows / ROWS_PER_PAGE));
  const firstRowOnPage = matchingRows === 0 ? 0 : page * ROWS_PER_PAGE + 1;
  const lastRowOnPage = Math.min((page + 1) * ROWS_PER_PAGE, matchingRows);

  return (
    <div className="pipeline-container">

      {showLoading ? (
        <div className="loading-box">
          <CircularProgress />
          <p>Loading queue data...</p>
        </div>
      ) : error ? (
        <div className="error-box">
          <p>{error}</p>
        </div>
      ) : (
        <>
          {/* Summary Box */}
          <div className="summary-box">
            <div className="summary-item">
              <div className="summary-label">Total Items</div>
              <div className="summary-value">{queueStats.total}</div>
            </div>
            <div className="summary-item">
              <div className="summary-label">By Run</div>
              <div className="summary-list">
                {queueStats.byRun.length > 0 ? (
                  queueStats.byRun.map(([run, count]) => (
                    <div key={run} className="summary-entry">
                      <span className="summary-entry-label">
                        {run.charAt(0).toUpperCase() + run.slice(1).toLowerCase()}:
                      </span>
                      <span className="summary-entry-value">{count}</span>
                    </div>
                  ))
                ) : (
                  <span className="summary-no-data">No data</span>
                )}
              </div>
            </div>
            <div className="summary-item">
              <div className="summary-label">By Group</div>
              <div className="summary-list">
                {queueStats.byGroup.length > 0 ? (
                  queueStats.byGroup.map(([group, count]) => (
                    <div key={group} className="summary-entry">
                      <span className="summary-entry-label">
                        {group.charAt(0).toUpperCase() + group.slice(1).toLowerCase()}:
                      </span>
                      <span className="summary-entry-value">{count}</span>
                    </div>
                  ))
                ) : (
                  <span className="summary-no-data">No data</span>
                )}
              </div>
            </div>
            <div className="summary-item">
              <div className="summary-label">By Status</div>
              <div className="summary-list">
                {queueStats.byStatus.length > 0 ? (
                  queueStats.byStatus.map(([status, count]) => (
                    <div key={status} className="summary-entry">
                      <div
                        className="summary-status-badge"
                        style={{ '--status-color': getStatusColor(status) }}
                      >
                        {status}
                      </div>
                      <span className="summary-entry-value">{count}</span>
                    </div>
                  ))
                ) : (
                  <span className="summary-no-data">No data</span>
                )}
              </div>
            </div>
          </div>

          {/* Filter Checkboxes */}
          <div className="filter-section">
            {/* Run Filter */}
            <div className="filter-group">
              <div className="filter-group-title">Run</div>
              <div className="filter-options">
                {runOptions.length === 0 ? (
                  <span className="summary-no-data">No runs in queue</span>
                ) : (
                  runOptions.map(run => (
                    <label key={run} className="filter-label">
                      <input
                        type="checkbox"
                        checked={filters.run[run] !== false}
                        onChange={() => handleFilterChange('run', run)}
                        className="filter-checkbox"
                      />
                      <span className="filter-label-text">
                        {queueStats.runLabels.get(run) || run}
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>

            {/* Group Filter */}
            <div className="filter-group">
              <div className="filter-group-title">Group</div>
              <div className="filter-options">
                {groupOptions.length === 0 ? (
                  <span className="summary-no-data">No groups in queue</span>
                ) : (
                  groupOptions.map(group => (
                    <label key={group} className="filter-label">
                      <input
                        type="checkbox"
                        checked={filters.group[group] !== false}
                        onChange={() => handleFilterChange('group', group)}
                        className="filter-checkbox"
                      />
                      <span className="filter-label-text">
                        {queueStats.groupLabels.get(group) || group}
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>

            {/* Host filter: dispatch column; empty DB value shows as proton */}
            <div className="filter-group">
              <div className="filter-group-title">Host</div>
              <div className="filter-options">
                {hostOptions.length === 0 ? (
                  <span className="summary-no-data">No hosts in queue</span>
                ) : (
                  hostOptions.map(host => (
                    <label key={host} className="filter-label">
                      <input
                        type="checkbox"
                        checked={filters.host[host] !== false}
                        onChange={() => handleFilterChange('host', host)}
                        className="filter-checkbox"
                      />
                      <span className="filter-label-text">
                        {queueStats.hostLabels.get(host) || host}
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>

            {/* Status filter: one checkbox per status present in current queue data */}
            <div className="filter-group filter-group--status">
              <div className="filter-group-title">Status</div>
              <div className="filter-options">
                {statusOptionsInData.length === 0 ? (
                  <span className="summary-no-data">No statuses in queue</span>
                ) : (
                  statusOptionsInData.map((status) => (
                    <label key={status} className="filter-label">
                      <input
                        type="checkbox"
                        checked={filters.status[status] !== false}
                        onChange={() => handleFilterChange("status", status)}
                        className="filter-checkbox"
                      />
                      <span className="filter-label-text">
                        {status.charAt(0).toUpperCase() + status.slice(1)}
                        <span className="filter-status-count"> ({queueStats.countsByStatusKey.get(status) || 0})</span>
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>

            {/* Config name / path substring filter */}
            <div className="filter-group filter-group--config">
              <div className="filter-group-title">Config</div>
              <input
                type="text"
                className="filter-config-input"
                placeholder="Filter by config path or name…"
                value={configNameFilter}
                onChange={(e) => setConfigNameFilter(e.target.value)}
                aria-label="Filter by config name or path"
              />
            </div>
          </div>

          {/* Table */}
          {matchingRows === 0 ? (
            <div className="loading-box">
              <p>No items match the selected filters.</p>
            </div>
          ) : (
            <div className="table-wrapper">
              <table className="pipeline-table">
                <thead>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <th
                          key={header.id}
                          onClick={header.column.getCanSort() ? header.column.getToggleSortingHandler() : undefined}
                          className={header.column.getCanSort() ? "sortable-header" : ""}
                        >
                          {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                          {header.column.getCanSort() && (
                            <span className="sort-icon">
                              {header.column.getIsSorted()
                                ? header.column.getIsSorted() === "desc"
                                  ? " ↓"
                                  : " ↑"
                                : " ↕"}
                            </span>
                          )}
                        </th>
                      ))}
                    </tr>
                  ))}
                </thead>
                <tbody>
                  {tableRows.map((row) => (
                    <QueueTableRow key={row.id} row={row} columns={columns} />
                  ))}
                  </tbody>
              </table>
              {/* Server-side pager. "Load more" only ever grew a window of
                  already-downloaded rows, so statuses outside that window were
                  unreachable no matter how often you clicked it. */}
              <nav className="queue-pager" aria-label="Queue pages">
                <button
                  type="button"
                  className="queue-pager-btn"
                  onClick={() => setPage(0)}
                  disabled={page === 0}
                  aria-label="First page"
                >
                  &laquo; First
                </button>
                <button
                  type="button"
                  className="queue-pager-btn"
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  disabled={page === 0}
                  aria-label="Previous page"
                >
                  &lsaquo; Prev
                </button>

                <span className="queue-pager-status" aria-live="polite">
                  {firstRowOnPage.toLocaleString()}&ndash;{lastRowOnPage.toLocaleString()}
                  {' of '}
                  <strong>{matchingRows.toLocaleString()}</strong>
                  {' \u00b7 page '}{(page + 1).toLocaleString()}{' / '}{pageCount.toLocaleString()}
                </span>

                <button
                  type="button"
                  className="queue-pager-btn"
                  onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                  disabled={page >= pageCount - 1}
                  aria-label="Next page"
                >
                  Next &rsaquo;
                </button>
                <button
                  type="button"
                  className="queue-pager-btn"
                  onClick={() => setPage(pageCount - 1)}
                  disabled={page >= pageCount - 1}
                  aria-label="Last page"
                >
                  Last &raquo;
                </button>
              </nav>
            </div>
          )}
        </>
      )}
      <Popup
        content={popupContent}
        onClose={closePopup}
        onImageClick={handleSingleImageClick}
      />
      <PasswordForm
        open={isPasswordFormOpen}
        onPasswordSubmit={handlePasswordSubmit}
        onCancel={handlePasswordCancel}
        title="Action Confirmation"
        description="Please enter the password to continue this action."
      />
    </div>
  );
};

export default Queue;
