import React, { useEffect, useState, useRef, useMemo, useCallback, useDeferredValue } from "react";
import { useReactTable, getCoreRowModel, getSortedRowModel, flexRender } from "@tanstack/react-table";
import { format, isValid } from "date-fns";
import axios from "axios";
import { baseurl } from '../config';
import Popup, { imagesPayload } from './Popup';
import PasswordForm from './PasswordForm';
import { getProgressColor } from './statusColors';
import "../styles/PipelineTable.css";
import SettingsIcon from '@mui/icons-material/Settings';
import DescriptionIcon from '@mui/icons-material/Description';
import BugReportIcon from '@mui/icons-material/BugReport';
import ImageIcon from '@mui/icons-material/Image';
import CommentIcon from '@mui/icons-material/Comment';
import RefreshIcon from '@mui/icons-material/Refresh';
import WarningIcon from '@mui/icons-material/Warning'; // For Warnings
import ErrorIcon from '@mui/icons-material/Error'; // For Errors
import KeyboardArrowDownIcon from '@mui/icons-material/KeyboardArrowDown';
import KeyboardArrowUpIcon from '@mui/icons-material/KeyboardArrowUp';
import SubdirectoryArrowRightIcon from '@mui/icons-material/SubdirectoryArrowRight';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';

/**
 * Props that make a non-button element behave like one.
 *
 * The warning/error/comment indicators and the masterframe badges are <span>s
 * and <div>s with an onClick, so they had no role, were not in the tab order,
 * and could not be activated from the keyboard at all. The stylesheet already
 * defines :focus-visible rings for them.
 */
function asButton(onActivate, label) {
  return {
    role: 'button',
    tabIndex: 0,
    'aria-label': label,
    onClick: onActivate,
    onKeyDown: (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onActivate();
      }
    },
  };
}

/** Normalized filter key for matching API / grid / row data. */
function normFilterKey(f) {
  return f == null || f === "" ? "" : String(f).trim().toLowerCase();
}

function buildFilterOrderIndex(allFilters) {
  return Object.fromEntries((allFilters || []).map((f, i) => [normFilterKey(f), i]));
}

/** Mini-table: rows of 10 narrow/wide slots (padded), then one broad row with colSpan 2 per cell. */
function buildFilterMiniTableGrid(narrowAndWide, broadFilters) {
  const rows = [];
  const narrow = narrowAndWide || [];
  for (let i = 0; i < narrow.length; i += 10) {
    rows.push([...narrow.slice(i, i + 10)]);
  }
  if (rows.length > 0) {
    const last = rows[rows.length - 1];
    while (last.length < 10) {
      last.push(null);
    }
  }
  const broad = broadFilters?.length ? [...broadFilters] : ["u", "g", "r", "i", "z"];
  rows.push(broad);
  return rows;
}

function sortFilters(filters, orderIndex) {
  const idx = orderIndex || {};
  const unique = [...new Set((filters || []).map((x) => String(x).trim()).filter(Boolean))];
  return unique.sort((a, b) => {
    const ka = normFilterKey(a);
    const kb = normFilterKey(b);
    const ia = idx[ka];
    const ib = idx[kb];
    if (ia !== undefined && ib !== undefined && ia !== ib) return ia - ib;
    if (ia !== undefined && ib === undefined) return -1;
    if (ia === undefined && ib !== undefined) return 1;
    return String(a).localeCompare(String(b), undefined, { numeric: true });
  });
}

function compareFiltersByObservationOrder(a, b, orderIndex) {
  const idx = orderIndex || {};
  const ka = normFilterKey(a);
  const kb = normFilterKey(b);
  const ia = idx[ka];
  const ib = idx[kb];
  if (ia !== undefined && ib !== undefined && ia !== ib) return ia - ib;
  if (ia !== undefined && ib === undefined) return -1;
  if (ia === undefined && ib !== undefined) return 1;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

/** Used when /api/filter-definitions is unavailable; mirrors observation.py composition. */
const FALLBACK_FILTER_DEFS = (() => {
  const WIDE = ["m375w", "m425w", "m466w", "m692w", "m710w", "m769w", "m832w"];
  const SECOND = ["m386", "m438", "m483", "m512", "m534", "m561", "m586", "m615", "m640", "m661"];
  const FIRST = [];
  for (let wav = 400; wav < 900; wav += 25) {
    FIRST.push(`m${wav}`);
  }
  const MEDIUM = [...new Set([...FIRST, ...SECOND])].sort();
  const BROAD = ["u", "g", "r", "i", "z"];
  const narrow = [...new Set([...MEDIUM, ...WIDE])].sort();
  return {
    all_filters: [...narrow, ...BROAD],
    broad_filters: BROAD,
    narrow_and_wide: narrow,
  };
})();

function computeFilterLayout(defs) {
  const allFilters = defs?.all_filters ?? [];
  const broadFilters =
    defs?.broad_filters?.length > 0 ? defs.broad_filters : ["u", "g", "r", "i", "z"];
  let narrow = defs?.narrow_and_wide;
  if (!Array.isArray(narrow) || narrow.length === 0) {
    const broadKeys = new Set(broadFilters.map(normFilterKey));
    narrow = allFilters.filter((f) => !broadKeys.has(normFilterKey(f)));
  }
  const orderSource =
    allFilters.length > 0 ? allFilters : [...narrow, ...broadFilters];
  return {
    allFilters: orderSource,
    broadFilters,
    narrowAndWide: narrow,
    orderIndex: buildFilterOrderIndex(orderSource),
    miniGrid: buildFilterMiniTableGrid(narrow, broadFilters),
  };
}

/**
 * Parse an errors/warnings field - a JSON array string, an array, or a plain
 * count - into { count, display }.
 * With showFirstCode the label is the first entry's code (errors); otherwise it
 * is just the count (warnings).
 */
function formatIssues(field, { showFirstCode = false } = {}) {
  if (!field) return { count: 0, display: null };

  let list = [];
  try {
    if (typeof field === 'string') {
      list = JSON.parse(field);
    } else if (Array.isArray(field)) {
      list = field;
    } else {
      // If it's a number, treat it as count
      const count = Number(field) || 0;
      return { count, display: count > 0 ? String(count) : null };
    }
  } catch (e) {
    // If parsing fails, try to treat as number
    const count = Number(field) || 0;
    return { count, display: count > 0 ? String(count) : null };
  }

  const count = list.length;
  if (count === 0) return { count: 0, display: null };
  if (!showFirstCode) return { count, display: count > 0 ? String(count) : null };

  // Always show the first code
  const first = list[0];
  return { count, display: first?.code || first?.error_code || first?.message || 'Error' };
}

const formatErrors = (errorsField) => formatIssues(errorsField, { showFirstCode: true });
const formatWarnings = (warningsField) => formatIssues(warningsField);

/** Comment time for display; a stored value that is not a date is shown as written instead of throwing. */
export function formatCommentDatetime(value) {
  const d = new Date(value);
  return isValid(d) ? format(d, "yyyy-MM-dd HH:mm:ss") : String(value);
}

/**
 * A key derived from the row's own data, not from its position in the array.
 * /pipeline-status and /masterframe-status both carry the database `id`
 * (verified unique: 958/958 science rows and 12/12 masterframe rows for
 * 2025-10-15); the object/unit/filter/night tuple is the fallback and is
 * unique over the same sample. Position-based keys made React discard and
 * rebuild every row whenever the order changed.
 */
function rowIdentity(item) {
  if (item == null) return null;
  if (item.id !== null && item.id !== undefined && item.id !== "") return `id${item.id}`;
  const composite = [item.object, item.unit, item.filter, item.nightdate]
    .filter((v) => v !== null && v !== undefined && v !== "")
    .join("|");
  return composite || null;
}

/**
 * Normalise whatever the API returns into a row array, and do the per-row
 * string work once per fetch instead of once per cell per render.
 *
 * /pipeline-status answers `null` for a night with no data, and the old code
 * called .map() on it, threw, and left the previous date's rows on screen -
 * which read as the page quietly showing you the nearest date that did have
 * data. That normalisation is preserved here.
 *
 * `warnings`/`errors` arrive as JSON *strings*; parsing them per render (in
 * the group summary, in the mini grid and again in every cell) was pure
 * repeat work, so the counts and labels are computed here.
 */
function normaliseRows(raw, prefix) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
  const seen = new Set();
  return list.map((item, index) => {
    const base = rowIdentity(item) || `${prefix}-row-${index}`;
    let key = `${prefix}:${base}`;
    let dup = 1;
    while (seen.has(key)) {
      key = `${prefix}:${base}~${dup}`; // never hand React a duplicate key
      dup += 1;
    }
    seen.add(key);

    const warnings = formatWarnings(item.warnings);
    const errors = formatErrors(item.errors);
    return {
      ...item,
      __key: key,
      __warnCount: warnings.count,
      __warnLabel: warnings.display,
      __errCount: errors.count,
      __errLabel: errors.display,
    };
  });
}

/** Ten fixed columns; the element is immutable, so one instance serves every group. */
const MINI_TABLE_COLGROUP = (
  <colgroup>
    {Array.from({ length: 10 }, (_, i) => (
      <col key={i} className="filter-mini-col" />
    ))}
  </colgroup>
);

/**
 * One expanded (per-filter) row.
 *
 * Memoised on the row object plus the handlers, all of which are stable
 * useCallbacks, so re-rendering the table for an unrelated reason (a search
 * keystroke, opening a popup, expanding another object) does not touch it.
 * The row objects themselves only change when a fetch replaces the data, so a
 * skipped render cannot be showing stale values.
 */
const ScienceDetailRow = React.memo(function ScienceDetailRow({
  row,
  onContentClick,
  onCommentClick,
  onImageClick,
  onRerun,
}) {
  const progress = row.progress || 0;
  const status = row.status || 'Unknown';
  const errors = row.__errCount;

  return (
    <tr className="pipeline-row expanded-row compact-row">
      <td className="group-col"></td>
      <td className="group-col"><SubdirectoryArrowRightIcon/></td>
      <td className="group-col">
        <div className="filter-cell-row">
          <span>{row.filter}</span>
          <div className="progress-bar-container">
            <div
              className="progress-bar-fill"
              style={{
                '--progress-width': `${progress}%`,
                '--progress-color': getProgressColor(progress, errors)
              }}
            />
            <span className="progress-bar-label">
              {status.replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase())}
            </span>
          </div>
          <span></span>
        </div>
      </td>
      <td className="group-col">
        {row.__warnCount > 0 ? (
          <span className="warning-indicator"
            {...asButton(() => onContentClick(row, "log", false), "View warnings log")}>
            <WarningIcon fontSize="small" className="warning-icon" />
            <span className="warning-text">{row.__warnLabel}</span>
          </span>
        ) : null}
      </td>
      <td className="group-col">
        {errors > 0 ? (
          <span className="error-indicator"
            {...asButton(() => onContentClick(row, "log", false), "View errors log")}>
            <ErrorIcon fontSize="small" className="error-icon" />
            <span className="error-text">{row.__errLabel}</span>
          </span>
        ) : null}
      </td>
      <td className="group-col">
        {row.comments > 0 ? (
          <span className="comment-indicator"
            {...asButton(() => onCommentClick(row, false), "View comments")}>
            <CommentIcon fontSize="small" className="comment-icon-blue" />
            <span className="comment-text-bold">{row.comments}</span>
          </span>
        ) : null}
      </td>
      <td className="group-col">
        <div className="action-buttons">
          <button className="icon-btn" title="Config" onClick={() => onContentClick(row, "config", false)}>
            <SettingsIcon fontSize="small" />
          </button>
          <button className="icon-btn" title="Log" onClick={() => onContentClick(row, "log", false)}>
            <DescriptionIcon fontSize="small" />
          </button>
          <button className="icon-btn" title="Debug" onClick={() => onContentClick(row, "debug", false)}>
            <BugReportIcon fontSize="small" />
          </button>
          <button className="icon-btn" title="Images" onClick={() => onImageClick(row, false)}>
            <ImageIcon fontSize="small" />
          </button>
          <button className="icon-btn" title="Comments" onClick={() => onCommentClick(row, false)}>
            <CommentIcon fontSize="small" />
          </button>
          <button className="icon-btn" title="Rerun" onClick={() => onRerun(row, false)}>
            <RefreshIcon fontSize="small" />
          </button>
        </div>
      </td>
    </tr>
  );
});

/**
 * One object: its summary row and, when open, its per-filter rows.
 *
 * Expanding an object used to re-render every group and every one of the ~45
 * cells of every group's filter grid. `group` is a memoised, fully
 * precomputed descriptor, so a click now re-renders exactly the group that
 * opened and the one that closed.
 */
const ScienceGroupRow = React.memo(function ScienceGroupRow({
  group,
  isExpanded,
  onToggle,
  onContentClick,
  onCommentClick,
  onImageClick,
  onRerun,
}) {
  return (
    <>
      <tr className={`pipeline-row group-row${isExpanded ? ' expanded' : ''}`}
          onClick={() => onToggle(group.object)}>
        <td className="group-col">{group.dateLabel}</td>
        <td className="group-col">{group.object}</td>
        <td className="group-col">
          <table className="filter-mini-table">
            {MINI_TABLE_COLGROUP}
            <tbody>
              {group.grid.map((gridRow, rowIdx) => (
                <tr key={rowIdx}>
                  {gridRow.map((cell) =>
                    cell.pad ? (
                      <td key={cell.key} className="filter-absent filter-mini-table-pad" />
                    ) : (
                      <td
                        key={cell.key}
                        colSpan={cell.colSpan}
                        className={cell.present ? "filter-present" : "filter-absent"}
                        style={{ "--filter-bg-color": cell.color }}
                      >
                        <div className="filter-cell-content">{cell.filter}</div>
                      </td>
                    )
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </td>
        <td className="group-col">
          {group.warnings > 0 && (
            <span className="warning-indicator">
              <WarningIcon fontSize="small" className="warning-icon" />
              <span className="warning-text">{group.warnings}</span>
            </span>
          )}
        </td>
        <td className="group-col">
          {group.errors > 0 && (
            <span className="error-indicator">
              <ErrorIcon fontSize="small" className="error-icon" />
              <span className="error-text">{group.errors}</span>
            </span>
          )}
        </td>
        <td className="group-col">
          {group.comments > 0 && (
            <span className="comment-indicator">
              <CommentIcon fontSize="small" className="comment-icon-blue" />
              <span className="comment-text-bold">{group.comments}</span>
            </span>
          )}
        </td>
        <td></td>
        <td className="group-col">
          <button
            className="expand-btn"
            onClick={e => { e.stopPropagation(); onToggle(group.object); }}
          >
            {isExpanded ? <KeyboardArrowUpIcon /> : <KeyboardArrowDownIcon />}
          </button>
        </td>
      </tr>
      {isExpanded && group.rows.map(row => (
        <ScienceDetailRow
          key={row.__key}
          row={row}
          onContentClick={onContentClick}
          onCommentClick={onCommentClick}
          onImageClick={onImageClick}
          onRerun={onRerun}
        />
      ))}
    </>
  );
});

const PipelineTable = ({ initialDate }) => {
  const [pipelineData, setPipelineData] = useState([]); // Science images data
  const [masterframeData, setMasterframeData] = useState([]); // Masterframe images data
  const [error, setError] = useState(null);
  const [masterframeSorting, setMasterframeSorting] = useState([{ id: "unit", desc: false }]);
  const [popupContent, setPopupContent] = useState(null);
  const [searchTerm, setSearchTerm] = useState("");
  // The box itself updates on every keystroke; re-filtering, regrouping and
  // rebuilding the tables happens at React's deferred priority so typing is
  // never blocked by it.
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const [selectedDate, setSelectedDate] = useState(format(new Date(), "yyyy-MM-dd"));
  const [newComment, setNewComment] = useState("");
  const [commentAuthor, setCommentAuthor] = useState("");
  const [commentLoginRow, setCommentLoginRow] = useState(null);
  // Removed selectedUnits, units, unitLabels, and related handlers
  const [showLoading, setShowLoading] = useState(true);
  const [filterDefs, setFilterDefs] = useState(null);

  useEffect(() => {
    let cancelled = false;
    axios
      .get(baseurl + "/filter-definitions")
      .then((res) => {
        if (cancelled) return;
        const { all_filters, broad_filters, narrow_and_wide } = res.data || {};
        if (Array.isArray(all_filters) && all_filters.length > 0) {
          setFilterDefs({
            all_filters,
            broad_filters: Array.isArray(broad_filters) ? broad_filters : undefined,
            narrow_and_wide: Array.isArray(narrow_and_wide) ? narrow_and_wide : undefined,
          });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          console.warn("PipelineTable: filter-definitions unavailable, using fallback", err?.message || err);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const filterLayout = useMemo(
    () => computeFilterLayout(filterDefs || FALLBACK_FILTER_DEFS),
    [filterDefs]
  );

  // Update selectedDate when initialDate prop changes
  useEffect(() => {
    if (initialDate) {
      setSelectedDate(initialDate);
    }
  }, [initialDate]);

  // Which date the newest in-flight request belongs to. Responses for any
  // other date are dropped: switching dates quickly used to let a slow earlier
  // response land last and overwrite the date you actually asked for.
  const activeDateRef = useRef(selectedDate);

  // Fetch science images data
  const fetchPipelineData = useCallback(async (date, showSpinner = false) => {
    if (showSpinner) setShowLoading(true);
    try {
      const response = await axios.get(baseurl + `/pipeline-status?date=${encodeURIComponent(date)}`);
      if (activeDateRef.current !== date) return; // superseded by a newer date
      setPipelineData(normaliseRows(response.data, "science"));
      setError(null);
    } catch (err) {
      console.error("Error fetching pipeline data:", err);
      if (activeDateRef.current !== date) return;
      setPipelineData([]); // never keep another date's rows visible
      setError("Failed to load pipeline data");
    } finally {
      if (showSpinner) setShowLoading(false);
    }
  }, []);

  // Fetch masterframe images data
  const fetchMasterframeData = useCallback(async (date, showSpinner = false) => {
    if (showSpinner) setShowLoading(true);
    try {
      const response = await axios.get(baseurl + `/masterframe-status?date=${encodeURIComponent(date)}`);
      if (activeDateRef.current !== date) return;
      setMasterframeData(normaliseRows(response.data, "masterframe"));
      setError(null);
    } catch (err) {
      console.error("Error fetching masterframe data:", err);
      if (activeDateRef.current !== date) return;
      setMasterframeData([]);
      setError("Failed to load masterframe data");
    } finally {
      if (showSpinner) setShowLoading(false);
    }
  }, []);

  const closePopup = useCallback(() => setPopupContent(null), []);

  const refreshData = useCallback(() => {
    activeDateRef.current = selectedDate;
    setShowLoading(true);
    return Promise.all([
      fetchPipelineData(selectedDate, true),
      fetchMasterframeData(selectedDate, true),
    ]).then(() => setShowLoading(false));
  }, [selectedDate, fetchPipelineData, fetchMasterframeData]);

  // On date change clear immediately, then fetch. Clearing first means an
  // empty night shows "no data for this date" instead of the last date's rows.
  useEffect(() => {
    activeDateRef.current = selectedDate;
    setPipelineData([]);
    setMasterframeData([]);
    setError(null);
    refreshData();
  }, [selectedDate, refreshData]);

  // Wrap buildQueryString in useCallback
  const buildQueryString = useCallback((row, extraParams = {}) => {
    // Convert nightdate from GMT format to YYYY-MM-DD format
    const dateStr = row.nightdate ? new Date(row.nightdate).toISOString().slice(0, 10) : '';
    
    const baseParams = {
      nightdate: dateStr,
      obj: row.object,
      unit: row.unit,
      filt: row.filter,
      ...extraParams
    };
    return new URLSearchParams(baseParams).toString();
  }, []);

  const filteredPipelineData = useMemo(() => {
    if (!deferredSearchTerm) return pipelineData;
    const needle = deferredSearchTerm.toLowerCase();
    return pipelineData.filter(item => item.object?.toLowerCase().includes(needle));
  }, [pipelineData, deferredSearchTerm]);

  const filteredMasterframeData = useMemo(() => {
    if (!deferredSearchTerm) return masterframeData;
    const needle = deferredSearchTerm.toLowerCase();
    return masterframeData.filter(item => item.object?.toLowerCase().includes(needle));
  }, [masterframeData, deferredSearchTerm]);

  // Group pipeline data by object
  const groupedPipelineData = useMemo(() => {
    const groups = {};
    filteredPipelineData.forEach(row => {
      if (!groups[row.object]) groups[row.object] = [];
      groups[row.object].push(row);
    });
    return groups;
  }, [filteredPipelineData]);

  // Removed handleUnitChange, handleSelectAllUnits, handleDeselectAllUnits

  const handleContentClick = useCallback((row, dtype, masterframe = false) => {
    // Get file path directly from the data
    let filePath = '';
    
    if (dtype === 'config') {
      filePath = row.config_file;
    } else if (dtype === 'log') {
      filePath = row.log_file;
    } else if (dtype === 'debug') {
      filePath = row.debug_log_file;
    } else if (dtype === 'comments') {
      filePath = row.comments_file;
    }
    if (!filePath) {
      setPopupContent(`No ${dtype} file is recorded for this row`);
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
        console.error('Error fetching file:', error);
        setPopupContent('Error loading content');
      });
  }, []);

  const handleImageClick = useCallback(async (row) => {
    if (!row.image_config) {
      setPopupContent(imagesPayload(row, { reason: "no config file is recorded for this row" }));
      return;
    }
    try {
      const response = await axios.get(baseurl + `/images?config=${encodeURIComponent(row.image_config)}`);
      setPopupContent(imagesPayload(row, response.data));
    } catch (err) {
      console.error('Error fetching images:', err);
      const data = err.response?.data;
      setPopupContent(data?.reason || data?.error
        ? imagesPayload(row, data)
        : { type: 'error', content: 'Failed to load images' });
    }
  }, []);

  const handleMasterframeButtonClick = useCallback(async (row, dtype, target) => {
    try {
      const queryString = new URLSearchParams({ config: row.image_config, dtype, target }).toString();
      const response = await axios.get(baseurl+`/image?${queryString}`, {
        responseType: 'blob'  // Set the responseType to 'blob' to handle image data
      });
      const imageBlob = response.data;
      const imageUrl = URL.createObjectURL(imageBlob);  // Create an object URL for the image
      window.open(imageUrl, '_blank');
    } catch (err) {
      console.error('Error fetching image:', err);
      let data = null;
      try {
        data = JSON.parse(await err.response.data.text());
      } catch (parseErr) {
        // no JSON body: a network error or a proxy page
      }
      setPopupContent(imagesPayload(row, data || { error: 'Failed to load the image' }));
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

  const handleCommentClick = useCallback(async (row, masterframe = false) => {
    try {
      // Get comments file path directly from the data
      let commentsFilePath = row.comments_file || '';
      
      const response = await axios.get(baseurl + `/comments?file_path=${encodeURIComponent(commentsFilePath)}`);
      const comments = response.data.comments || [];
      setPopupContent({
        type: 'comments',
        rowData: row,
        content: comments
      });
      if ((row.comments || 0) !== comments.length) {
        const recount = (rows) =>
          rows.map((r) => (r.__key === row.__key ? { ...r, comments: comments.length } : r));
        setPipelineData(recount);
        setMasterframeData(recount);
      }
    } catch (err) {
      console.error("Error fetching comments:", err);
      setPopupContent({ type: 'comments', rowData: row, content: [] });
    }
  }, []);

  const handleAddComment = useCallback(
    async (row) => {
      if (!newComment.trim() || !commentAuthor.trim()) return;
  
      try {
        const commentData = {
          comment: newComment,
          author: commentAuthor,
          datetime: new Date().toISOString(),
        };
  
        // Get comments file path directly from the data
        let commentsFilePath = row.comments_file || '';
        
        await axios.post(
          baseurl + `/comments?file_path=${encodeURIComponent(commentsFilePath)}`, 
          commentData
        );
  
        setNewComment("");
        setCommentAuthor("");
  
        handleCommentClick(row, row.masterframe);
      } catch (err) {
        if (err.response?.status === 401) {
          setCommentLoginRow(row); // no session yet: ask for the password, then retry
        } else {
          console.error("Error adding comment:", err);
          alert(err.response?.data?.error || "Could not add the comment");
        }
      }
    },
    [newComment, commentAuthor, handleCommentClick]   
  );


  const handleRerun = useCallback(async (row, masterframe = false) => {
    const confirmed = window.confirm("Are you sure to re-run the image(s)?");
    if (confirmed) {
      try {
        await axios.post(baseurl+`/rerun?${buildQueryString(row, { masterframe })}`);
        alert("Rerun request sent successfully!");
        fetchPipelineData(selectedDate);
        fetchMasterframeData(selectedDate);
      } catch (err) {
        console.error("Error sending rerun request:", err);
        // Surface what the server actually said. /api/rerun is not implemented
        // and now says so (501) instead of reporting a success that never
        // happened.
        const detail = err.response?.data?.error || err.message;
        alert("Rerun was not started: " + detail);
      }
    }
  }, [selectedDate, fetchPipelineData, fetchMasterframeData, buildQueryString]);

  // Columns definition (shared for both tables)
  const masterframeColumns = useMemo(
    () => [
      {
        header: "Date",
        accessorKey: "nightdate",
        cell: ({ getValue }) => {
          const value = getValue();
          return value ? format(new Date(value), "yyyy-MM-dd") : "N/A";
        },
        enableSorting: true,
      },
      { header: "Unit", accessorKey: "unit", enableSorting: true },
      {
        header: "Bias",
        accessorKey: "bias",
        enableSorting: false,
        cell: ({ getValue, row }) => {
          const value = getValue();
          if (value === true) {
            return (
              <div
                className="masterframe-status-badge"
                onClick={() => handleMasterframeButtonClick(row.original, "bias", "")}
              >
                Available
              </div>
            );
          }
          return null;
        },
      },
      {
        header: "Dark",
        accessorKey: "dark",
        enableSorting: false,
        cell: ({ getValue, row }) => {
          const value = getValue();
          let exposures = [];

          if (Array.isArray(value)) {
            exposures = value;
          } else if (typeof value === "string") {
            // Handle legacy string format (comma-separated)
            exposures = value.split(",");
          }

          if (!exposures || exposures.length === 0) {
            return null;
          }
          return (
            <div className="exposure-buttons">
              {exposures.map((exposure, index) => (
                <div
                  key={index}
                  className="masterframe-status-badge-exposure"
                  onClick={() => handleMasterframeButtonClick(row.original, "dark", String(exposure))}
                >
                  {typeof exposure === 'number' ? exposure.toFixed(1) : String(exposure).trim()}
                </div>
              ))}
            </div>
          );
        },
      },
      {
        header: "Flat",
        accessorKey: "flat",
        enableSorting: false,
        cell: ({ getValue, row }) => {
          const value = getValue();
          let filters = [];

          if (Array.isArray(value)) {
            filters = value;
          } else if (typeof value === "string") {
            // Handle legacy string format (comma-separated)
            filters = value.split(",");
          }
          filters = sortFilters(filters, filterLayout.orderIndex);

          if (!filters || filters.length === 0) {
            return null;
          }
          return (
            <div className="exposure-buttons">
              {filters.map((filter, index) => (
                <div
                  key={index}
                  className="masterframe-status-badge-exposure"
                  onClick={() => handleMasterframeButtonClick(row.original, "flat", String(filter).trim())}
                >
                  {String(filter).trim()}
                </div>
              ))}
            </div>
          );
        },
      },
      {
        // Counts are parsed once per fetch (see normaliseRows) rather than
        // re-parsing the JSON string in every cell on every render; sorting
        // now compares the counts instead of the raw JSON text.
        header: <WarningIcon fontSize="small" />,
        id: "warnings",
        accessorFn: (row) => row.__warnCount,
        cell: ({ row }) =>
          row.original.__warnCount > 0 ? (
            <span className="warning-indicator"
              {...asButton(() => handleContentClick(row.original, "log", true), "View warnings log")}
            >
              <WarningIcon fontSize="small" className="warning-icon" />
              <span className="warning-text">{row.original.__warnLabel}</span>
            </span>
          ) : null,
        enableSorting: true,
      },
      {
        header: <ErrorIcon fontSize="small" />,
        id: "errors",
        accessorFn: (row) => row.__errCount,
        cell: ({ row }) =>
          row.original.__errCount > 0 ? (
            <span className="error-indicator"
              {...asButton(() => handleContentClick(row.original, "log", true), "View errors log")}
            >
              <ErrorIcon fontSize="small" className="error-icon" />
              <span className="error-text">{row.original.__errLabel}</span>
            </span>
          ) : null,
        enableSorting: true,
      },
      {
        header: <CommentIcon fontSize="small" />,
        accessorKey: "comments",
        cell: ({ getValue, row }) => {
          const value = getValue() || 0;
          return value > 0 ? (
            <span className="comment-indicator"
              {...asButton(() => handleCommentClick(row.original, true), "View comments")}
            >
              <CommentIcon fontSize="small" className="comment-icon-blue" />
              <span className="comment-text-bold">{value}</span>
            </span>
          ) : null;
        },
        enableSorting: true,
      },
      {
        header: "Actions",
        id: "actions",
        enableSorting: false,
        cell: ({ row }) => (
          <div className="action-buttons">
            <button className="icon-btn" title="Config" onClick={() => handleContentClick(row.original, "config", true)}>
              <SettingsIcon fontSize="small" />
            </button>
            <button className="icon-btn" title="Log" onClick={() => handleContentClick(row.original, "log", true)}>
              <DescriptionIcon fontSize="small" />
            </button>
            <button className="icon-btn" title="Debug" onClick={() => handleContentClick(row.original, "debug", true)}>
              <BugReportIcon fontSize="small" />
            </button>
            <button className="icon-btn" title="Images" onClick={() => handleImageClick(row.original, true)}>
              <ImageIcon fontSize="small" />
            </button>
            <button className="icon-btn" title="Comments" onClick={() => handleCommentClick(row.original, true)}>
              <CommentIcon fontSize="small" />
            </button>
            <button className="icon-btn" title="Rerun" onClick={() => handleRerun(row.original, true)}>
              <RefreshIcon fontSize="small" />
            </button>
          </div>
        ),
      },
    ],
    [handleContentClick, handleImageClick, handleCommentClick, handleRerun, handleMasterframeButtonClick, filterLayout.orderIndex]
  );

  // Only one expanded object at a time (accordion)
  const [expandedObject, setExpandedObject] = useState(null);

  /**
   * Everything each object's row needs, precomputed.
   *
   * The mini filter grid used to do `group.filters.some(...)` and
   * `group.rows.find(...)` for each of its ~45 cells, on every render - i.e.
   * cells x rows-in-group string comparisons per object, repeated whenever
   * anything on the page changed. It is now a Map lookup, done once here, and
   * the expanded rows are sorted here too instead of inside JSX.
   */
  const scienceGroupRows = useMemo(() => {
    const { miniGrid, orderIndex } = filterLayout;
    const lastGridRow = miniGrid.length - 1;

    return Object.entries(groupedPipelineData).map(([object, rows]) => {
      const byFilterKey = new Map();
      let warnings = 0;
      let errors = 0; // number of rows carrying errors, not the sum of counts
      let comments = 0;
      rows.forEach((r) => {
        const key = normFilterKey(r.filter);
        if (!byFilterKey.has(key)) byFilterKey.set(key, r);
        warnings += r.__warnCount;
        if (r.__errCount > 0) errors += 1;
        comments += r.comments || 0;
      });

      const grid = miniGrid.map((gridRow, rowIdx) => {
        const colSpan = rowIdx === lastGridRow ? 2 : 1;
        return gridRow.map((filter, cellIdx) => {
          if (filter == null) {
            return { key: `pad-${rowIdx}-${cellIdx}`, pad: true };
          }
          const dataRow = byFilterKey.get(normFilterKey(filter));
          const present = dataRow !== undefined;
          return {
            key: filter,
            filter,
            present,
            colSpan,
            color: present
              ? getProgressColor(dataRow.progress ?? 0, dataRow.__errCount)
              : undefined,
          };
        });
      });

      const firstRow = rows[0];
      return {
        object,
        dateLabel: firstRow?.nightdate ? format(new Date(firstRow.nightdate), "yyyy-MM-dd") : "N/A",
        warnings,
        errors,
        comments,
        grid,
        rows: [...rows].sort((a, b) =>
          compareFiltersByObservationOrder(a.filter, b.filter, orderIndex)
        ),
      };
    });
  }, [groupedPipelineData, filterLayout]);

  const toggleExpandedObject = useCallback((object) => {
    setExpandedObject((prev) => (prev === object ? null : object));
  }, []);

  const masterframeTable = useReactTable({
    data: filteredMasterframeData,
    columns: masterframeColumns,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    onSortingChange: setMasterframeSorting,
    state: { sorting: masterframeSorting },
    // Without this react-table keys rows by their position, so sorting the
    // table tore down and rebuilt every row instead of reordering them.
    getRowId: (row, index) => row.__key || `masterframe-row-${index}`,
  });

  return (
    <div className="pipeline-container">
      <div className="header-section">
        <div className="controls-toolbar">
          <div className="controls-filters">
            <div>
              <h4>Date:</h4>
              <input
                type="date"
                className="date-input"
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value)}
              />
            </div>
            <div>
              <h4>Search:</h4>
              <input
                type="text"
                className="search-input"
                placeholder="Search by object name..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
              />
            </div>
          </div>
          <IconButton
            color="primary"
            aria-label="Refresh data"
            title="Refresh data"
            className="header-refresh-icon-btn"
            disabled={showLoading}
            onClick={() => refreshData()}
            size="medium"
          >
            {showLoading ? (
              <CircularProgress color="inherit" size={22} thickness={5} />
            ) : (
              <RefreshIcon />
            )}
          </IconButton>
        </div>
      </div>
      {showLoading ? (
        <div className="loading-box">
          <CircularProgress />
          <p>Loading data for {selectedDate}…</p>
        </div>
      ) : error ? (
        <div className="error-box">
          <p>{error}</p>
        </div>
      ) : (pipelineData.length === 0 && masterframeData.length === 0) ? (
        /* Name the date explicitly. The table is now always cleared before a
           new fetch, so an empty night can no longer be mistaken for the
           previously viewed date's results. */
        <div className="loading-box">
          <p><strong>No data for {selectedDate}.</strong></p>
          <p>The observation may not have been made on this night, or the data has not been processed yet.</p>
        </div>
      ) : (
        <>
          {/* Masterframe Images Table */}
          <div className="table-wrapper">
            <h2 className="pipeline-title">Masterframe Images</h2>
            <table className="pipeline-table">
              <thead>
                {masterframeTable.getHeaderGroups().map((headerGroup) => (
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
                {masterframeTable.getRowModel().rows.map((row) => (
                  <tr key={row.id} className="pipeline-row">
                    {row.getVisibleCells().map((cell) => (
                      <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Science Images Table */}
          <div className="table-wrapper">
            <h2 className="pipeline-title">Science Images</h2>
            <table className="pipeline-table science-table">
              <thead>
                <tr className="universal-header">
                  <th className="group-col">Date</th>
                  <th className="group-col">Object</th>
                  <th className="group-col">Filters / Progress</th>
                  <th className="group-col"><WarningIcon fontSize="small" /></th>
                  <th className="group-col"><ErrorIcon fontSize="small" /></th>
                  <th className="group-col">Comments</th>
                  <th className="group-col">Actions</th>
                  <th className="group-col"></th>
                </tr>
              </thead>
              <tbody>
                {scienceGroupRows.map(group => (
                  <ScienceGroupRow
                    key={group.object}
                    group={group}
                    isExpanded={expandedObject === group.object}
                    onToggle={toggleExpandedObject}
                    onContentClick={handleContentClick}
                    onCommentClick={handleCommentClick}
                    onImageClick={handleImageClick}
                    onRerun={handleRerun}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <Popup
        content={popupContent}
        onClose={closePopup}
        onImageClick={handleSingleImageClick}
      >
        {/* Comments are specific to this table (they carry their own form
            state), so they are passed as children instead of being folded
            into the shared payload renderer. */}
        {popupContent?.type === 'comments' ? (
          <>
            <h3 className="comments-title">Comments</h3>
            <div className="comments-container">
              {popupContent.content.length > 0 ? (
                <div className="comments-list">
                  {popupContent.content.map((comment, index) => (
                    <div key={index} className="comment-card">
                      <div className="comment-header">
                        <span className="comment-author">{comment.author}</span>
                        <span className="comment-datetime">
                          {formatCommentDatetime(comment.datetime)}
                        </span>
                      </div>
                      <p className="comment-text">{comment.text}</p>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="no-comments">No comments yet</p>
              )}
              <div className="add-comment-section">
                <input
                  type="text"
                  value={commentAuthor}
                  onChange={(e) => setCommentAuthor(e.target.value)}
                  placeholder="Your name"
                  className="author-input"
                />
                <textarea
                  value={newComment}
                  onChange={(e) => setNewComment(e.target.value)}
                  placeholder="Add a comment..."
                  className="comment-input"
                />
                <button
                  onClick={() => handleAddComment(popupContent.rowData)}
                  className="add-comment-btn"
                  disabled={!commentAuthor.trim() || !newComment.trim()}
                >
                  Post Comment
                </button>
              </div>
            </div>
          </>
        ) : null}
      </Popup>
      <PasswordForm
        open={commentLoginRow !== null}
        onPasswordSubmit={() => {
          const row = commentLoginRow;
          setCommentLoginRow(null);
          handleAddComment(row);
        }}
        onCancel={() => setCommentLoginRow(null)}
        description="Please enter the password to post a comment."
      />
    </div>
  );
};

export default PipelineTable;