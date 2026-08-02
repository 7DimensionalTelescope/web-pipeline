import React, { useCallback, useEffect, useMemo, useState } from 'react';
import '../styles/Overview.css';
import { baseurl, REFRESH_INTERVALS } from '../config';
import { usePolling } from '../hooks/usePolling';
import axios from 'axios';
import { Chart as ChartJS, LineElement, PointElement, CategoryScale, LinearScale, Tooltip, Legend } from 'chart.js';
import { Line } from 'react-chartjs-2';
import { LineWithErrorBarsChart, LineWithErrorBarsController, PointWithErrorBar } from 'chartjs-chart-error-bars';
import { ScatterController } from 'chart.js';
import { TimeScale } from 'chart.js';
import 'chartjs-adapter-date-fns';
import annotationPlugin from 'chartjs-plugin-annotation';
import { TABLEAU_20 } from '../utils/Plotting';
// Single source of truth for status colours. The copy that used to live in this
// file was missing the "ready" and "stashed" cases, so those two statuses
// rendered gray here while the Queue tab showed them teal and purple.
import { getStatusColor } from './statusColors';

ChartJS.register(
  LineElement,
  PointElement,
  CategoryScale,
  LinearScale,
  TimeScale,
  Tooltip,
  Legend,
  LineWithErrorBarsChart,
  LineWithErrorBarsController,
  PointWithErrorBar,
  ScatterController,
  annotationPlugin
);

// ---------------------------------------------------------------------------
// Shared Chart.js configuration for the Bias / Dark / Flat trend plots.
// These three charts differ only in title, y-axis, annotations and tooltip
// text, so everything else lives here once, at module scope, where the object
// identities stay stable across renders.
// ---------------------------------------------------------------------------

const CHART_LEGEND = {
  position: 'top',
  labels: {
    sort: (a, b) => a.text.localeCompare(b.text)
  }
};

// The x axis deliberately leaves `unit` unset: with years of nightly data the
// time scale picks day/month/year to suit the width it actually gets, and
// autoSkip + maxTicksLimit keep the labels readable on a narrow viewport.
const CHART_X_SCALE = {
  type: 'time',
  time: {
    displayFormats: { day: 'MM-dd', month: 'yyyy-MM', year: 'yyyy' }
  },
  title: { display: true, text: 'Observation Date (UTC)' },
  ticks: {
    autoSkip: true,
    autoSkipPadding: 12,
    maxTicksLimit: 12,
    maxRotation: 45,
    minRotation: 0,
  },
};

const EMPTY_SUMMARY = { total: 0, byRun: {}, byGroup: {}, byStatus: {} };

// Fallback for a backend that predates the /api/scheduler aggregates: count the
// rows we were given. Note `config_type`, not `type` - the older code read
// `item.type`, a field this API has never returned, so the "Group" box showed
// everything as "Unknown".
function summariseRows(rows) {
  const tally = (get) =>
    rows.reduce((acc, item) => {
      const k = get(item) || 'Unknown';
      acc[k] = (acc[k] || 0) + 1;
      return acc;
    }, {});
  return {
    total: rows.length,
    byRun: tally((i) => i.input_type),
    byGroup: tally((i) => i.config_type),
    byStatus: tally((i) => i.status),
  };
}

function formatYTick(value) {
  if (value % 1 === 0) {
    return value;
  }
  return parseFloat(value.toFixed(10)).toString();
}

// Tooltip callbacks for all plots copied exactly from _overview.js
function tooltipTitleCallback(context) {
  let date = context[0].parsed.x;
  if (typeof date === 'number') {
    date = new Date(date);
  }
  if (date instanceof Date && !isNaN(date)) {
    return date.toISOString().slice(0, 10);
  }
  if (typeof date === 'string') {
    return date.slice(0, 10);
  }
  return date;
}

function biasTooltipLabel(context) {
  const y = context.parsed.y;
  const std = context.raw.std;
  const label = context.dataset.label || '';
  if (std !== undefined) {
    return `${label}: ${y.toFixed(1)} ± ${std.toFixed(1)}`;
  }
  return `${label}: ${y.toFixed(1)}`;
}

function darkTooltipLabel(context) {
  const y = context.parsed.y;
  const label = context.dataset.label || '';
  return `${label}: ${y.toFixed(2)}`;
}

function flatTooltipLabel(context) {
  const y = context.parsed.y;
  const filter = context.raw.filter;
  const label = context.dataset.label || '';
  return `${label} (${filter}): ${y.toFixed(2)}`;
}

// Dark highlights its 2.15 cutoff on the axis itself as well as via annotation.
const DARK_Y_GRID = {
  color: function(context) {
    if (context.tick.value === 2.15) {
      return 'red';
    }
    return 'rgba(0, 0, 0, 0.1)';
  }
};

function darkYTick(value) {
  if (value === 2.15) {
    return 'Cutoff: 2.15';
  }
  return formatYTick(value);
}

const MS_PER_DAY = 86400000;

// ---------------------------------------------------------------------------
// Data transforms. Module scope, so their identity is stable and the useMemos
// below can list honest dependencies instead of suppressing exhaustive-deps.
//
// Scale note: the flat query alone returns ~32k rows (7.5 MB) and bias ~7.4k.
// Each row's `nightdate` is now parsed exactly once, up front. The old version
// allocated two Date objects per sort comparison (~O(n log n) Dates) and then
// called toISOString() once per row purely to build a de-duplication key.
// ---------------------------------------------------------------------------
function getPlotChartData(plotData, plotType, selectedUnits) {
  if (!plotData || !Array.isArray(plotData)) return null;

  // Group the selected units' rows, parsing each date once. Rows for
  // deselected units are skipped here rather than grouped and then dropped.
  const unitData = {};
  for (let i = 0; i < plotData.length; i++) {
    const entry = plotData[i];
    const unit = entry.unit || '';
    if (!unit || !selectedUnits[unit] || !entry.nightdate) continue;
    const ts = Date.parse(entry.nightdate);
    if (Number.isNaN(ts)) continue;
    let bucket = unitData[unit];
    if (!bucket) bucket = unitData[unit] = [];
    bucket.push({ entry, ts });
  }

  // Colour index follows the sorted list of *selected* units, as before.
  const selectedUnitsList = Object.keys(unitData).sort();

  const datasets = selectedUnitsList.map((unit, idx) => {
    const color = TABLEAU_20[idx % TABLEAU_20.length];
    // These are freshly built wrapper arrays, so sorting them cannot disturb
    // the rows held in state.
    const rows = unitData[unit];
    rows.sort((a, b) => a.ts - b.ts);

    // Deduplicate by date (and by filter for flat), then build the points and
    // their marker styles in the same pass. The day key is the UTC day index,
    // which is what toISOString().slice(0, 10) was being used for.
    const seenKeys = new Set();
    const data = [];
    const pointStyle = [];

    for (let i = 0; i < rows.length; i++) {
      const { entry, ts } = rows[i];
      const dayIndex = Math.floor(ts / MS_PER_DAY);
      const key = plotType === 'flat' ? `${dayIndex}|${entry.filter || ''}` : dayIndex;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      let y, std;
      if (plotType === 'dark') {
        y = entry.uniform || 0;
        std = 0; // uniform has no error bars
      } else if (plotType === 'flat') {
        y = entry.sigmean || 0;
        std = 0; // sigmean has no error bars
      } else { // bias
        y = entry.clipmed || 0;
        std = entry.clipstd || 0;
      }

      data.push({
        x: ts, // Use timestamp for time scale
        y,
        yMin: y - std,
        yMax: y + std,
        std,
        filter: entry.filter || '',
        sanity: entry.sanity,
      });
      pointStyle.push(entry.sanity === false ? 'crossRot' : 'circle');
    }

    return {
      label: unit,
      data,
      borderColor: color,
      backgroundColor: color,
      errorBarColor: color,
      errorBarWhiskerColor: color,
      errorBarWhiskerSize: 3,
      type: plotType === 'dark' || plotType === 'flat' ? 'scatter' : 'lineWithErrorBars',
      showLine: false,
      pointRadius: 3,
      pointHoverRadius: 6,
      pointBackgroundColor: color,
      pointBorderColor: color,
      pointStyle,
    };
  });
  return { datasets };
}

// Year change annotations function copied exactly from _overview.js
function getYearChangeAnnotations(plotData, plotType = null) {
  if (!plotData || !Array.isArray(plotData)) return {};

  // Collect the distinct UTC years directly. This used to build a full array of
  // date strings first, one toISOString() call per row.
  const yearSet = new Set();
  for (let i = 0; i < plotData.length; i++) {
    const nightdate = plotData[i].nightdate;
    if (!nightdate) continue;
    const ts = Date.parse(nightdate);
    if (Number.isNaN(ts)) continue;
    yearSet.add(String(new Date(ts).getUTCFullYear()));
  }

  // Get unique years, sorted
  const years = Array.from(yearSet).sort();
  // For each year after the first, add a vertical line at Jan 1
  const annotations = {};
  for (let i = 1; i < years.length; i++) {
    const year = years[i];
    annotations[`yearline${year}`] = {
      type: 'line',
      xMin: `${year}-01-01`,
      xMax: `${year}-01-01`,
      borderColor: 'rgba(0, 0, 0, 0.5)',
      borderWidth: 2,
      borderDash: [6, 6],
      label: {
        display: true,
        content: year,
        position: 'start',
        color: 'white',
        font: { weight: 'bold' }
      }
    };
  }

  // Add cutoff lines based on plot type
  if (plotType === 'dark') {
    // Dark: uniform cutoff at 2.15
    annotations.uniformCutoff = {
      type: 'line',
      yMin: 2.15,
      yMax: 2.15,
      borderColor: 'red',
      borderWidth: 2,
      borderDash: [5, 5],
    };
  } else if (plotType === 'bias') {
    // Bias: two cutoff lines at 512 and 514
    annotations.biasCutoff512 = {
      type: 'line',
      yMin: 512,
      yMax: 512,
      borderColor: 'red',
      borderWidth: 2,
      borderDash: [5, 5],
    };
    annotations.biasCutoff514 = {
      type: 'line',
      yMin: 514,
      yMax: 514,
      borderColor: 'red',
      borderWidth: 2,
      borderDash: [5, 5],
    };
  } else if (plotType === 'flat') {
    // Flat: sigmean cutoff at 0.05
    annotations.sigmeanCutoff = {
      type: 'line',
      yMin: 0.05,
      yMax: 0.05,
      borderColor: 'red',
      borderWidth: 2,
      borderDash: [5, 5],
    };
  }

  return { annotations };
}

function Overview({ onPlotClick }) {
  const [serviceStatus, setServiceStatus] = useState('Loading...');
  const [lastUpdated, setLastUpdated] = useState(new Date().toLocaleString());
  const [logPopup, setLogPopup] = useState(false);
  const [serviceLog, setServiceLog] = useState('');
  const [pipelineLog, setPipelineLog] = useState('');
  const [logType, setLogType] = useState('service'); // 'service' or 'pipeline'
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState(null);
  const [biasPlotData, setBiasPlotData] = useState(null);
  const [darkPlotData, setDarkPlotData] = useState(null);
  const [flatPlotData, setFlatPlotData] = useState(null);
  const [selectedUnits, setSelectedUnits] = useState({});
  const [schedulerSummary, setSchedulerSummary] = useState(EMPTY_SUMMARY);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch(baseurl + '/service-status');
      const status = await res.text();
      setServiceStatus(status.charAt(0).toUpperCase() + status.slice(1));
      setLastUpdated(new Date().toLocaleString());
    } catch {
      setServiceStatus('Unknown');
    }
  }, []);

  usePolling(fetchStatus, REFRESH_INTERVALS.serviceStatus);

  // Masterframe trend plots cover the full history and are expensive to
  // build, so they are fetched once on mount rather than on the poll timer.
  useEffect(() => {
    const plots = [
      ['/plot?type=bias&param=clipmed,clipstd', setBiasPlotData],
      ['/plot?type=dark&param=uniform', setDarkPlotData],
      ['/plot?type=flat&param=sigmean', setFlatPlotData],
    ];
    let cancelled = false;
    plots.forEach(([path, setter]) => {
      fetch(baseurl + path)
        .then(res => res.json())
        .then(data => {
          if (cancelled) return;
          // The API now answers [] for "no rows" rather than a 404 body, so
          // an empty result renders an empty chart instead of being dropped.
          if (!data.error) setter(data);
        })
        .catch(err => console.error(`Error fetching ${path}:`, err));
    });
    return () => { cancelled = true; };
  }, []);

  // This panel only ever shows totals, but it used to download all 162k
  // scheduler rows (49 MB) every poll to count them client-side. limit=0 asks
  // for the GROUP BY aggregates and no rows at all - a ~320 byte response.
  const fetchScheduler = useCallback(async () => {
    try {
      const response = await axios.get(baseurl + '/scheduler', { params: { limit: 0 } });
      const payload = response.data;
      if (Array.isArray(payload)) {
        // Pre-pagination backend: fall back to counting rows ourselves.
        setSchedulerSummary(summariseRows(payload));
      } else if (payload.counts) {
        setSchedulerSummary({
          total: payload.total ?? 0,
          byRun: payload.counts_by_input_type || {},
          byGroup: payload.counts_by_config_type || {},
          byStatus: payload.counts || {},
        });
      } else {
        setSchedulerSummary(summariseRows(payload.data || []));
      }
    } catch (err) {
      console.error('Error fetching scheduler data:', err);
    }
  }, []);

  usePolling(fetchScheduler, REFRESH_INTERVALS.scheduler);

  // After all plot data is loaded, initialize selectedUnits if not set.
  // `selectedUnits` is deliberately not a dependency: it used to be, so every
  // click on a unit checkbox re-scanned all ~45k fetched rows to rebuild a set
  // that was then thrown away. The functional update keeps the "only if empty"
  // check correct without reading the value here.
  useEffect(() => {
    const allUnits = new Set();
    [biasPlotData, darkPlotData, flatPlotData].forEach(plotData => {
      if (plotData && Array.isArray(plotData)) {
        plotData.forEach(entry => {
          const unit = entry.unit || '';
          if (unit) {
            allUnits.add(unit);
          }
        });
      }
    });
    if (allUnits.size === 0) return;
    setSelectedUnits(prev => {
      if (Object.keys(prev).length > 0) return prev;
      const initial = {};
      allUnits.forEach(u => { initial[u] = true; });
      return initial;
    });
  }, [biasPlotData, darkPlotData, flatPlotData]);

  const handleShowLog = () => {
    // Fetch service log from API
    setLogLoading(true);
    setLogError(null);
    setLogType('service');
    
    fetch(baseurl + '/service-log')
      .then(res => res.json())
      .then(data => {
        if (data.error) {
          setLogError(data.error);
        } else {
          setServiceLog(data.content || 'No log found');
        }
        setLogLoading(false);
        setLogPopup(true);
      })
      .catch(err => {
        setLogError('Failed to load log');
        setLogLoading(false);
        setLogPopup(true);
      });
  };

  const handleShowPipelineLog = () => {
    // Fetch pipeline log from API
    setLogLoading(true);
    setLogError(null);
    setLogType('pipeline');
    
    fetch(baseurl + '/pipeline-log')
      .then(res => res.json())
      .then(data => {
        if (data.error) {
          setLogError(data.error);
        } else {
          setPipelineLog(data.content || 'No log found');
        }
        setLogLoading(false);
        setLogPopup(true);
      })
      .catch(err => {
        setLogError('Failed to load pipeline log');
        setLogLoading(false);
        setLogPopup(true);
      });
  };

  // These were called inline in JSX, so every scheduler poll re-grouped,
  // re-sorted and re-deduplicated years of masterframe records and handed
  // Chart.js brand-new dataset objects to diff. They only depend on the
  // fetched data and the unit checkboxes.
  const biasChartData = useMemo(
    () => getPlotChartData(biasPlotData, 'bias', selectedUnits),
    [biasPlotData, selectedUnits]
  );
  const darkChartData = useMemo(
    () => getPlotChartData(darkPlotData, 'dark', selectedUnits),
    [darkPlotData, selectedUnits]
  );
  const flatChartData = useMemo(
    () => getPlotChartData(flatPlotData, 'flat', selectedUnits),
    [flatPlotData, selectedUnits]
  );

  const biasAnnotations = useMemo(
    () => getYearChangeAnnotations(biasPlotData, 'bias'),
    [biasPlotData]
  );
  const darkAnnotations = useMemo(
    () => getYearChangeAnnotations(darkPlotData, 'dark'),
    [darkPlotData]
  );
  const flatAnnotations = useMemo(
    () => getYearChangeAnnotations(flatPlotData, 'flat'),
    [flatPlotData]
  );

  // Clicking a point jumps to the Pipeline tab for that observation date.
  const handlePlotPointClick = useCallback((event, elements) => {
    if (elements.length > 0) {
      const element = elements[0];
      let date = element.element.$context.raw.x;
      // Convert timestamp to date string if needed
      if (typeof date === 'number') {
        date = new Date(date).toISOString().slice(0, 10);
      }
      if (date !== null) {
        onPlotClick(date);
      }
    }
  }, [onPlotClick]);

  const handlePlotHover = useCallback((event, elements) => {
    event.native.target.style.cursor = elements.length ? 'pointer' : 'default';
  }, []);

  // One options factory for all three plots: the charts are responsive and
  // sized by their CSS container, so no width/height props are needed.
  const buildPlotOptions = useCallback(
    ({ title, yTitle, annotations, tooltipLabel, yTicks = formatYTick, yGrid }) => ({
      responsive: true,
      maintainAspectRatio: false,
      // These plots hold the full masterframe history - measured today: 7,357
      // bias rows, 5,434 dark, 32,458 flat. Chart.js animates every element for
      // 1000ms by default, and runs a further 400ms transition on every hover,
      // repainting the whole canvas on each frame. Off, an update is one paint.
      animation: false,
      onClick: handlePlotPointClick,
      onHover: handlePlotHover,
      plugins: {
        legend: CHART_LEGEND,
        title: { display: true, text: title },
        annotation: annotations,
        tooltip: {
          // The tooltip declares `_fallback: false` for its animation, so it
          // does not inherit the setting above and would otherwise re-draw the
          // entire chart for 400ms every time the pointer moves onto a point.
          animation: false,
          callbacks: {
            title: tooltipTitleCallback,
            label: tooltipLabel,
          }
        }
      },
      scales: {
        x: CHART_X_SCALE,
        y: {
          title: { display: true, text: yTitle },
          ...(yGrid ? { grid: yGrid } : {}),
          ticks: { callback: yTicks },
        },
      },
    }),
    [handlePlotPointClick, handlePlotHover]
  );

  const biasOptions = useMemo(
    () => buildPlotOptions({
      title: 'Bias CLIPMED vs DATE-OBS',
      yTitle: 'CLIPMED (ADU)',
      annotations: biasAnnotations,
      tooltipLabel: biasTooltipLabel,
    }),
    [buildPlotOptions, biasAnnotations]
  );

  const darkOptions = useMemo(
    () => buildPlotOptions({
      title: 'Dark UNIFORM vs DATE-OBS',
      yTitle: 'UNIFORM',
      annotations: darkAnnotations,
      tooltipLabel: darkTooltipLabel,
      yTicks: darkYTick,
      yGrid: DARK_Y_GRID,
    }),
    [buildPlotOptions, darkAnnotations]
  );

  const flatOptions = useMemo(
    () => buildPlotOptions({
      title: 'Flat SIGMEAN vs DATE-OBS',
      yTitle: 'SIGMEAN',
      annotations: flatAnnotations,
      tooltipLabel: flatTooltipLabel,
    }),
    [buildPlotOptions, flatAnnotations]
  );

  return (
    <div className="overview-container">
      <div className="status-card">
        <div className="status-card-header">
          <h2 className="overview-title">Pipeline Service</h2>
          <div className="status-card-actions">
            <button className="icon-btn" onClick={handleShowLog}>Show Service Log</button>
            <button className="icon-btn" onClick={handleShowPipelineLog}>Latest Processing Log</button>
          </div>
        </div>
        <div className="status">
          <strong>Status:</strong> <span className={serviceStatus === 'Active' ? 'status-active' : 'status-inactive'}>{serviceStatus}</span>
        </div>
        <div className="last-updated">
          <strong>Last Updated:</strong> {lastUpdated}
        </div>
        
        {/* Queue Summary Box */}
        {schedulerSummary.total > 0 && (
          <div className="scheduler-summary-box">
            <div className="scheduler-summary-item">
              <div className="scheduler-summary-label">Total Items</div>
              <div className="scheduler-summary-value">{schedulerSummary.total}</div>
            </div>
            <div className="scheduler-summary-item">
              <div className="scheduler-summary-label">By Run</div>
              <div className="scheduler-summary-list">
                {Object.entries(schedulerSummary.byRun).map(([run, count]) => (
                  <div key={run} className="scheduler-summary-entry">
                    <span className="scheduler-summary-entry-label">
                      {run.charAt(0).toUpperCase() + run.slice(1).toLowerCase()}:
                    </span>
                    <span className="scheduler-summary-entry-value">{count}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="scheduler-summary-item">
              <div className="scheduler-summary-label">By Group</div>
              <div className="scheduler-summary-list">
                {Object.entries(schedulerSummary.byGroup).map(([group, count]) => (
                  <div key={group} className="scheduler-summary-entry">
                    <span className="scheduler-summary-entry-label">
                      {group.charAt(0).toUpperCase() + group.slice(1).toLowerCase()}:
                    </span>
                    <span className="scheduler-summary-entry-value">{count}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="scheduler-summary-item">
              <div className="scheduler-summary-label">By Status</div>
              <div className="scheduler-summary-list">
                {Object.entries(schedulerSummary.byStatus).map(([status, count]) => (
                  <div key={status} className="scheduler-summary-entry">
                    <div
                      className="scheduler-status-badge"
                      style={{ '--status-color': getStatusColor(status) }}
                    >
                      {status}
                    </div>
                    <span className="scheduler-summary-entry-value">{count}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="plots-section">
        <h2 className="overview-title">Status</h2>

        {/* Unit selection checkboxes */}
        <div className="unit-checkboxes">
          {Object.keys(selectedUnits).sort().map(unit => (
            <label key={unit}>
              <input
                type="checkbox"
                checked={selectedUnits[unit]}
                onChange={() => setSelectedUnits(s => ({ ...s, [unit]: !s[unit] }))}
              />
              {unit}
            </label>
          ))}
        </div>

        <h3 className="overview-subtitle">Bias</h3>
        <div className="plot-placeholder">
          <div className="plot-container">
            {biasPlotData ? (
              <Line data={biasChartData} options={biasOptions} />
            ) : (
              "Loading plot..."
            )}
          </div>
        </div>

        <h3 className="overview-subtitle">Dark</h3>
        <div className="plot-placeholder">
          <div className="plot-container">
            {darkPlotData ? (
              <Line data={darkChartData} options={darkOptions} />
            ) : (
              "Loading plot..."
            )}
          </div>
        </div>

        <h3 className="overview-subtitle">Flat</h3>
        <div className="plot-placeholder">
          <div className="plot-container">
            {flatPlotData ? (
              <Line data={flatChartData} options={flatOptions} />
            ) : (
              "Loading plot..."
            )}
          </div>
        </div>

      </div>
      {logPopup && (
        <div className="popup-overlay">
          <div className="popup log-popup">
            <div className="popup-header">
              <button className="close-popup" onClick={() => setLogPopup(false)}>
                ✕
              </button>
            </div>
            <div className="popup-content">
              <h3>{logType === 'service' ? 'Service Log' : 'Latest Processing'}</h3>
              {logLoading ? <div>Loading...</div> : logError ? <div className="log-error">{logError}</div> : (
                <pre className="log-content log-content-container">
                  {logType === 'service' ? serviceLog : pipelineLog}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default Overview;
