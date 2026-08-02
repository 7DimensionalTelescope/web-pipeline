import React, { useEffect, useState,useRef, useMemo, useCallback } from "react";
import { useReactTable, getCoreRowModel, getSortedRowModel, flexRender } from "@tanstack/react-table";
import { format } from "date-fns";
import axios from "axios";
import { baseurl } from '../config';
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

const PipelineTable = ({ initialDate }) => {
  const popupRef = useRef(null);
  const [pipelineData, setPipelineData] = useState([]); // Science images data
  const [masterframeData, setMasterframeData] = useState([]); // Masterframe images data
  const [error, setError] = useState(null);
  const [masterframeSorting, setMasterframeSorting] = useState([{ id: "unit", desc: false }]);
  const [popupContent, setPopupContent] = useState(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [selectedDate, setSelectedDate] = useState(format(new Date(), "yyyy-MM-dd"));
  const [newComment, setNewComment] = useState("");
  const [commentAuthor, setCommentAuthor] = useState("");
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

  // Normalise whatever the API returns into a row array. /pipeline-status
  // answers `null` for a night with no data, and the old code called .map() on
  // it, threw, and left the previous date's rows on screen - which read as the
  // page quietly showing you the nearest date that did have data.
  const toRows = (raw, prefix) => {
    const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
    return list.map((item, index) => ({
      ...item,
      id: item.id || `${prefix}-row-${index}`,
    }));
  };

  // Fetch science images data
  const fetchPipelineData = useCallback(async (date, showSpinner = false) => {
    if (showSpinner) setShowLoading(true);
    try {
      const response = await axios.get(baseurl + `/pipeline-status?date=${encodeURIComponent(date)}`);
      if (activeDateRef.current !== date) return; // superseded by a newer date
      setPipelineData(toRows(response.data, "science"));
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
      setMasterframeData(toRows(response.data, "masterframe"));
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

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (popupRef.current && !popupRef.current.contains(e.target)) {
        setPopupContent(null);
      }
    };

    if (popupContent) {
      document.addEventListener("mousedown", handleClickOutside);
    }

    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [popupContent]);

  useEffect(() => {
    const handleEscKey = (event) => {
      if (event.key === 'Escape' && popupContent) setPopupContent(null);
    };
    document.addEventListener('keydown', handleEscKey);
    return () => document.removeEventListener('keydown', handleEscKey);
  }, [popupContent]);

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
    let filtered = pipelineData;
    if (searchTerm) {
      filtered = filtered.filter(item => item.object?.toLowerCase().includes(searchTerm.toLowerCase()));
    }
    return filtered;
  }, [pipelineData, searchTerm]);

  const filteredMasterframeData = useMemo(() => {
    let filtered = masterframeData;
    if (searchTerm) {
      filtered = filtered.filter(item => item.object?.toLowerCase().includes(searchTerm.toLowerCase()));
    }
    return filtered;
  }, [masterframeData, searchTerm]);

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
      filePath = row.config_file || 'Config file not available';
    } else if (dtype === 'log') {
      filePath = row.log_file || 'Log file not available';
    } else if (dtype === 'debug') {
      filePath = row.debug_log_file || 'Debug file not available';
    } else if (dtype === 'comments') {
      filePath = row.comments_file || 'Comments file not available';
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

  const handleImageClick = useCallback(async (row, masterframe = false) => {
    try {
      const response = await axios.get(baseurl+`/images?${buildQueryString(row, { masterframe })}`);
      if (!response.data.success) {
        console.error('Error fetching images:', response.data.error);
        setPopupContent(<pre>{response.data.error}</pre>);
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
  }, [buildQueryString]);

  const handleMasterframeButtonClick = useCallback(async (row, dtype, target, masterframe = true) => {
    try {
      const queryString = buildQueryString(row, { dtype, target, masterframe });
      const response = await axios.get(baseurl+`/image?${queryString}`, {
        responseType: 'blob'  // Set the responseType to 'blob' to handle image data
      });
      const imageBlob = response.data;
      const imageUrl = URL.createObjectURL(imageBlob);  // Create an object URL for the image
      window.open(imageUrl, '_blank');
    } catch (err) {
      console.error('Error fetching image:', err);
    }
  }, [buildQueryString]);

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
      setPopupContent({
        type: 'comments',
        rowData: row,
        content: response.data.comments || []
      });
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
        console.error("Error adding comment:", err);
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
        header: <WarningIcon fontSize="small" />,
        accessorKey: "warnings",
        cell: ({ getValue, row }) => {
          const warningsInfo = formatWarnings(getValue());
          return warningsInfo.count > 0 ? (
            <span className="warning-indicator"
              onClick={() => handleContentClick(row.original, "log", true)}
            >
              <WarningIcon fontSize="small" className="warning-icon" />
              <span className="warning-text">{warningsInfo.display}</span>
            </span>
          ) : null;
        },
        enableSorting: true,
      },
      {
        header: <ErrorIcon fontSize="small" />,
        accessorKey: "errors",
        cell: ({ getValue, row }) => {
          const errorsInfo = formatErrors(getValue());
          return errorsInfo.count > 0 ? (
            <span className="error-indicator"
              onClick={() => handleContentClick(row.original, "log", true)}
            >
              <ErrorIcon fontSize="small" className="error-icon" />
              <span className="error-text">{errorsInfo.display}</span>
            </span>
          ) : null;
        },
        enableSorting: true,
      },
      {
        header: <CommentIcon fontSize="small" />,
        accessorKey: "comments",
        cell: ({ getValue, row }) => {
          const value = getValue() || 0;
          return value > 0 ? (
            <span className="comment-indicator"
              onClick={() => handleCommentClick(row.original, true)}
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

  // Utility to parse errors and format display text
  function formatErrors(errorsField) {
    if (!errorsField) return { count: 0, display: null };
    
    let errorsArray = [];
    try {
      // Parse the errors string (which is a JSON array string)
      if (typeof errorsField === 'string') {
        errorsArray = JSON.parse(errorsField);
      } else if (Array.isArray(errorsField)) {
        errorsArray = errorsField;
      } else {
        // If it's a number, treat it as count
        const count = Number(errorsField) || 0;
        return { count, display: count > 0 ? String(count) : null };
      }
    } catch (e) {
      // If parsing fails, try to treat as number
      const count = Number(errorsField) || 0;
      return { count, display: count > 0 ? String(count) : null };
    }

    const count = errorsArray.length;
    if (count === 0) {
      return { count: 0, display: null };
    } else {
      // Always show the first code
      const error = errorsArray[0];
      const code = error?.code || error?.error_code || error?.message || 'Error';
      return { count, display: code };
    }
  }

  // Utility to parse warnings and get count
  function formatWarnings(warningsField) {
    if (!warningsField) return { count: 0, display: null };
    
    let warningsArray = [];
    try {
      // Parse the warnings string (which is a JSON array string)
      if (typeof warningsField === 'string') {
        warningsArray = JSON.parse(warningsField);
      } else if (Array.isArray(warningsField)) {
        warningsArray = warningsField;
      } else {
        // If it's a number, treat it as count
        const count = Number(warningsField) || 0;
        return { count, display: count > 0 ? String(count) : null };
      }
    } catch (e) {
      // If parsing fails, try to treat as number
      const count = Number(warningsField) || 0;
      return { count, display: count > 0 ? String(count) : null };
    }

    const count = warningsArray.length;
    return { count, display: count > 0 ? String(count) : null };
  }

  // Utility for progress color
  function getProgressColor(progress, errors) {
    if (errors && errors > 0) return "#FF0000"; // red for error
    if (progress === 0) return "#fffbe6"; // very pale yellow for 0
    if (progress > 0 && progress < 100) return "#FFA500"; // orange for in progress
    if (progress === 100) return "#28A745"; // green for complete
    return "#fffbe6";
  }

  // Prepare grouped data for rendering, with sums
  const scienceGroupRows = useMemo(() => {
    return Object.entries(groupedPipelineData).map(([object, rows]) => {
      const filters = sortFilters(rows.map((r) => r.filter), filterLayout.orderIndex);
      const warnings = rows.reduce((sum, r) => {
        const warningsInfo = formatWarnings(r.warnings);
        return sum + warningsInfo.count;
      }, 0);
      // Count the number of rows that have errors, not the sum of error counts
      const errors = rows.filter(r => {
        const errorsInfo = formatErrors(r.errors);
        return errorsInfo.count > 0;
      }).length;
      const comments = rows.reduce((sum, r) => sum + (r.comments || 0), 0);
      return {
        object,
        filters,
        warnings,
        errors,
        comments,
        rows,
      };
    });
  }, [groupedPipelineData, filterLayout.orderIndex]);

  const masterframeTable = useReactTable({
    data: filteredMasterframeData,
    columns: masterframeColumns,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    onSortingChange: setMasterframeSorting,
    state: { sorting: masterframeSorting },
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
                  <React.Fragment key={group.object}>
                    <tr className={`pipeline-row group-row${expandedObject === group.object ? ' expanded' : ''}`}
                        onClick={() => setExpandedObject(expandedObject === group.object ? null : group.object)}>
                      <td className="group-col">{group.rows[0]?.nightdate ? format(new Date(group.rows[0].nightdate), "yyyy-MM-dd") : "N/A"}</td>
                      <td className="group-col">{group.object}</td>
                      <td className="group-col">
                        <table className="filter-mini-table">
                          <colgroup>
                            {Array.from({ length: 10 }, (_, i) => (
                              <col key={i} className="filter-mini-col" />
                            ))}
                          </colgroup>
                          <tbody>
                            {filterLayout.miniGrid.map((row, rowIdx) => {
                              const isBroadRow = rowIdx === filterLayout.miniGrid.length - 1;
                              return (
                                <tr key={rowIdx}>
                                  {row.map((filter, cellIdx) => {
                                    if (filter == null) {
                                      return (
                                        <td
                                          key={`pad-${rowIdx}-${cellIdx}`}
                                          className="filter-absent filter-mini-table-pad"
                                        />
                                      );
                                    }
                                    const key = normFilterKey(filter);
                                    const hasFilter = group.filters.some((f) => normFilterKey(f) === key);
                                    const dataRow = group.rows.find((r) => normFilterKey(r.filter) === key);
                                    const progress = hasFilter ? (dataRow?.progress ?? 0) : 0;
                                    const errorsInfo = hasFilter ? formatErrors(dataRow?.errors) : { count: 0 };
                                    const errors = errorsInfo.count;
                                    return (
                                      <td
                                        key={filter}
                                        colSpan={isBroadRow ? 2 : 1}
                                        className={hasFilter ? "filter-present" : "filter-absent"}
                                        style={{
                                          "--filter-bg-color": hasFilter ? getProgressColor(progress, errors) : undefined,
                                        }}
                                      >
                                        <div className="filter-cell-content">{filter}</div>
                                      </td>
                                    );
                                  })}
                                </tr>
                              );
                            })}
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
                        {expandedObject === group.object ? null : (
                          <button className="expand-btn" onClick={e => { e.stopPropagation(); setExpandedObject(expandedObject === group.object ? null : group.object); }}>
                            <KeyboardArrowDownIcon />
                          </button>
                        )}
                        {expandedObject === group.object && (
                          <button className="expand-btn" onClick={e => { e.stopPropagation(); setExpandedObject(null); }}>
                            <KeyboardArrowUpIcon />
                          </button>
                        )}
                      </td>
                    </tr>
                    {expandedObject === group.object && [...group.rows].sort((a, b) => compareFiltersByObservationOrder(a.filter, b.filter, filterLayout.orderIndex)).map(row => {
                      // Get progress and status from pipelineData row
                      const progress = row.progress || 0;
                      const status = row.status || 'Unknown';
                      const errorsInfo = formatErrors(row.errors);
                      const errors = errorsInfo.count;
                      
                      return (
                      <tr key={row.id} className="pipeline-row expanded-row compact-row">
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
                          {(() => {
                            const warningsInfo = formatWarnings(row.warnings);
                            return warningsInfo.count > 0 ? (
                              <span className="warning-indicator"
                                onClick={() => handleContentClick(row, "log", false)}>
                                <WarningIcon fontSize="small" className="warning-icon" />
                                <span className="warning-text">{warningsInfo.display}</span>
                              </span>
                            ) : null;
                          })()}
                        </td>
                        <td className="group-col">
                          {errors > 0 ? (
                            <span className="error-indicator"
                              onClick={() => handleContentClick(row, "log", false)}>
                              <ErrorIcon fontSize="small" className="error-icon" />
                              <span className="error-text">{errorsInfo.display}</span>
                            </span>
                          ) : null}
                        </td>
                        <td className="group-col">
                          {row.comments > 0 ? (
                            <span className="comment-indicator"
                              onClick={() => handleCommentClick(row, false)}>
                              <CommentIcon fontSize="small" className="comment-icon-blue" />
                              <span className="comment-text-bold">{row.comments}</span>
                            </span>
                          ) : null}
                        </td>
                        <td className="group-col">
                          <div className="action-buttons">
                            <button className="icon-btn" title="Config" onClick={() => handleContentClick(row, "config", false)}>
                              <SettingsIcon fontSize="small" />
                            </button>
                            <button className="icon-btn" title="Log" onClick={() => handleContentClick(row, "log", false)}>
                              <DescriptionIcon fontSize="small" />
                            </button>
                            <button className="icon-btn" title="Debug" onClick={() => handleContentClick(row, "debug", false)}>
                              <BugReportIcon fontSize="small" />
                            </button>
                            <button className="icon-btn" title="Images" onClick={() => handleImageClick(row, false)}>
                              <ImageIcon fontSize="small" />
                            </button>
                            <button className="icon-btn" title="Comments" onClick={() => handleCommentClick(row, false)}>
                              <CommentIcon fontSize="small" />
                            </button>
                            <button className="icon-btn" title="Rerun" onClick={() => handleRerun(row, false)}>
                              <RefreshIcon fontSize="small" />
                            </button>
                          </div>
                        </td>
                      </tr>
                      );
                    })}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {popupContent && (
        <div className="popup-overlay">
          <div className="popup" ref={popupRef}>
            <div className="popup-header">
              <button className="close-popup" onClick={() => setPopupContent(null)}>
                ✕
              </button>
            </div>
            <div className="popup-content">
              {popupContent.type === 'images' ? (
                <div>
                  <h3>Images</h3>
                  <div className="image-gallery">
                    {Array.isArray(popupContent.content) && popupContent.content.length > 0 ? (
                      popupContent.content.map((imageName, index) => (
                        <div key={index} className="image-item">
                          <h4>{popupContent.names[index]}</h4>
                          <img
                            src={baseurl+`/image?filename=${encodeURIComponent(imageName)}`}
                            alt={popupContent.names[index]}
                            width="200"
                            height="200"
                            onClick={() => handleSingleImageClick(imageName)}
                          />
                        </div>
                      ))
                    ) : (
                      <p className="no-images">No image found</p>
                    )}
                  </div>
                </div>
              ) : popupContent.type === 'comments' ? (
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
                                {format(new Date(comment.datetime), "yyyy-MM-dd HH:mm:ss")}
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
              ) : typeof popupContent === 'string' ? (
                <pre className="log-content">
                  {popupContent.split('\n').map((line, index) => {
                    if (line.includes('[ERROR]')){
                      return (
                        <span key={index} className="error-line">
                          {line}
                          {index < popupContent.split('\n').length - 1 && '\n'}
                        </span>
                      );
                    } else if (line.includes('[WARNING]')) {
                      return (
                        <span key={index} className="warning-line">
                          {line}
                          {index < popupContent.split('\n').length - 1 && '\n'}
                        </span>
                      );
                    }
                    else {
                      return (
                        <span key={index}>
                          {line}
                          {index < popupContent.split('\n').length - 1 && '\n'}
                        </span>
                      );
                    }
                  })}
                </pre>
              ) : popupContent.type === 'error' ? (
                <pre className="log-content">{popupContent.content || 'Error loading content'}</pre>
              ) : (
                <pre className="log-content">{popupContent}</pre>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default PipelineTable;