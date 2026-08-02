import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import '../styles/QA.css';
import '../styles/PipelineTable.css';
import { baseurl, parametersByDataTypeV1, parametersByDataTypeV2, dataTypeOptions } from '../config';
import Popup from './Popup';
import { ChartRenderer } from '../utils/Plotting';
import { toChileLocalTime, toChileLocalDate, convertInstLogDate, extractUnitNumber, getPartColor, filterDataBySelections, getDateField, getEntryTimestamp, makeDataKey } from '../utils/QAUtils';
import { transformChartData, transformHistogramData, hasBoxPlotData, transformBoxPlotData } from '../utils/QAUtils';
import AddIcon from '@mui/icons-material/Add';
import RemoveIcon from '@mui/icons-material/Remove';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import FileDownloadIcon from '@mui/icons-material/FileDownload';
import PictureAsPdfIcon from '@mui/icons-material/PictureAsPdf';
import Slider from '@mui/material/Slider';
import Autocomplete from '@mui/material/Autocomplete';
import TextField from '@mui/material/TextField';
import jsPDF from 'jspdf';

// ---------------------------------------------------------------------------
// Pure helpers hoisted to module scope. Defined inside the component they got a
// fresh identity on every render, which is why the hooks below needed
// exhaustive-deps suppressions and why memoised children kept re-rendering.
// ---------------------------------------------------------------------------

// Fixed date range for slider: min is 2023-10-23, max is today
const getTodayDate = () => new Date().toISOString().slice(0, 10);
const getDate7DaysAgo = () => {
  const date = new Date();
  date.setDate(date.getDate() - 7);
  return date.toISOString().slice(0, 10);
};

// Function to get parameters for a specific data type based on version
const getParametersForDataType = (dataType, version = 'v1') => {
  const params = version === 'v1' ? parametersByDataTypeV1 : parametersByDataTypeV2;
  return params[dataType] || [];
};

// One stable accessor per pipeline version. ChartRenderer is memoised on its
// props, so handing it a fresh `(dataType) => ...` arrow each render defeated
// the comparison entirely.
const PARAM_GETTERS = {
  v1: (dataType) => getParametersForDataType(dataType, 'v1'),
  v2: (dataType) => getParametersForDataType(dataType, 'v2')
};
const getParamGetter = (version) => PARAM_GETTERS[version] || PARAM_GETTERS.v1;

// Merge freshly seen values into a sorted option list, returning the *same*
// array when nothing is new so React can skip the re-render.
const mergeSortedOptions = (prev, incoming) => {
  let added = false;
  const merged = new Set(prev);
  incoming.forEach(value => {
    if (value && !merged.has(value)) {
      merged.add(value);
      added = true;
    }
  });
  return added ? Array.from(merged).sort() : prev;
};

// Build the Chart.js data for one plot from its already-fetched rows.
// Pure: depends only on its arguments, so it can be cached on those arguments.
const buildChartDataForPlot = (plot, rows) => {
  const paramGetter = getParamGetter(plot.version || 'v1');

  if (plot.chartType === 'histogram') {
    return transformHistogramData(rows, plot, paramGetter);
  }
  // Check if data has box plot properties (q1, q3, min, max)
  if (hasBoxPlotData(rows)) {
    return transformBoxPlotData(rows, plot, paramGetter);
  }
  // No client-side date filtering needed - backend already filtered
  return transformChartData(rows, plot, paramGetter);
};

// Everything a plot's chart data depends on, other than the rows themselves.
const chartDataSignature = (plot, dataKey) => [
  dataKey,
  plot.chartType,
  plot.units.join('|'),
  plot.filters.join('|'),
  plot.objects.join('|')
].join('#');

function QA() {
  const [plotData, setPlotData] = useState({}); // Store per-parameter data
  const [plotErrors, setPlotErrors] = useState({}); // Per-plot fetch errors, keyed like plotData
  const [availableUnits, setAvailableUnits] = useState([]);
  const [availableFilters, setAvailableFilters] = useState([]);
  const [availableObjects, setAvailableObjects] = useState([]);
  const [instLogData, setInstLogData] = useState({ events: [] });
  const [availableInstLogParts, setAvailableInstLogParts] = useState([]);
  const [qaConfig, setQaConfig] = useState({ masterframe: null, science: null });
  const [plots, setPlots] = useState([
    {
      id: 1,
      dataType: 'single', // 'bias', 'dark', 'flat', 'single', 'coadd', 'diff'
      parameter: 'seeingsd', // Default to seeing parameter
      units: [],
      filters: [],
      objects: [],
      chartType: 'line', // 'line' or 'histogram'
      enabled: true,
      dateMin: getDate7DaysAgo(),
      dateMax: getTodayDate(),
      instLogParts: [], // Selected instrument log parts
      expanded: false, // Whether detailed selection is expanded
      version: 'v2' // Pipeline version: 'v1' or 'v2'
    }
  ]);
  const [dateRange] = useState({ 
    min: '2023-10-23', 
    max: getTodayDate() 
  });
  const [loadingStates, setLoadingStates] = useState({}); // Track loading per plot parameter
  const [sliderValues, setSliderValues] = useState({}); // Temporary slider values for visual feedback during dragging
  const [popupContent, setPopupContent] = useState(null);

  // Keys that have already been requested. Kept in a ref rather than read out
  // of `plotData`/`loadingStates` so the fetcher does not close over state it
  // would then hold stale, and so the driving effect can list honest
  // dependencies without re-fetching on every unrelated `plots` change.
  const requestedKeysRef = useRef(new Set());

  // Get cutoff annotations from QA config
  const getCutoffAnnotations = useCallback((plot) => {
    const { dataType, parameter } = plot;
    const annotations = {};

    // Map dataType to config type
    const configType = (dataType === 'single' || dataType === 'coadd' || dataType === 'diff') ? 'science' : 'masterframe';
    const configResponse = qaConfig[configType];
    
    // The stored config might be the full API response with { success, type, data }
    // or just the data object. Handle both cases.
    const config = configResponse?.data || configResponse;
    
    if (!config || typeof config !== 'object' || Object.keys(config).length === 0) {
      return annotations;
    }

    // Map dataType to uppercase for config lookup
    const dataTypeUpper = dataType.toUpperCase();
    const paramUpper = parameter.toUpperCase();

    // Get parameter config from the appropriate data type section
    const dataTypeConfig = config[dataTypeUpper];
    if (!dataTypeConfig) {
      return annotations;
    }

    // Get the parameter config
    const paramConfig = dataTypeConfig[paramUpper];
    if (!paramConfig || paramConfig.value === undefined || paramConfig.value === null) {
      return annotations;
    }

    // Extract cutoff value(s)
    const cutoffValue = paramConfig.value;
    
    // Handle both single value and array of values
    const cutoffValues = Array.isArray(cutoffValue) ? cutoffValue : [cutoffValue];
    
    // Create annotation for each cutoff value
    cutoffValues.forEach((value, index) => {
      // Skip if value is not a number (e.g., boolean false)
      if (typeof value !== 'number') {
        return;
      }

      const annotationKey = `cutoff_${paramUpper}_${index}`;
      annotations[annotationKey] = {
        type: 'line',
        yMin: value,
        yMax: value,
        borderColor: 'red',
        borderWidth: 2,
        borderDash: [5, 5],
      };
    });

    return annotations;
  }, [qaConfig]);

  // Get instrument log annotations for the chart
  const getInstLogAnnotations = useCallback((plot) => {
    const { instLogParts, units } = plot;
    
    if (!instLogParts || instLogParts.length === 0) {
      return {};
    }
    
    if (!instLogData.events || instLogData.events.length === 0) {
      return {};
    }
    
    // If no units are selected, don't show any annotations
    if (!units || units.length === 0) {
      return {};
    }

    const annotations = {};
    
    const filteredEvents = instLogData.events.filter(event => {
      // Filter by selected units - extract numeric part from both formats
      // This is required - if no units match, don't show the annotation
      const eventUnitNum = extractUnitNumber(event.unit);
      const unitMatches = units.some(plotUnit => {
        const plotUnitNum = extractUnitNumber(plotUnit);
        return eventUnitNum && plotUnitNum && eventUnitNum === plotUnitNum;
      });
      if (!unitMatches) {
        return false;
      }
      
      // Filter by selected parts
      const partMatches = instLogParts.includes(event.parts);
      if (!partMatches) {
        return false;
      }
      return true;
    });

    filteredEvents.forEach((event, index) => {
      const dateStr = convertInstLogDate(event.date);
      if (!dateStr) {
        return;
      }

      const annotationKey = `instLog_${event.parts}_${index}`;
      const partColor = getPartColor(event.parts);
      
      // Format label content with unit and description - use array for multi-line
      const labelContent = [
        `Unit: ${event.unit || 'N/A'}`,
        `${event.comment || 'N/A'}`
      ];
      
      annotations[annotationKey] = {
        type: 'line',
        xMin: dateStr,
        xMax: dateStr,
        borderColor: partColor,
        borderWidth: 1,
        label: {
          display: false,
          content: labelContent,
          position: 'start',
          color: '#fff',
          font: { size: 10, family: 'Arial, sans-serif' },
          backgroundColor: partColor,
          padding: { x: 6, y: 4 },
          cornerRadius: 4,
          borderWidth: 0
        },
        enter: function(context) {
          if (context.element && context.element.label) {
            context.element.label.options.display = true;
            context.chart.draw();
          }
        },
        leave: function(context) {
          if (context.element && context.element.label) {
            context.element.label.options.display = false;
            context.chart.draw();
          }
        }
      };
    });

    return annotations;
  }, [instLogData]);

  // Extract metadata from plot data when it's loaded.
  // Functional updates only: the previous version read the current option
  // arrays out of the closure, so two fetches resolving close together each
  // merged into the same snapshot and the second silently dropped the first
  // one's new units/filters. It also has no dependencies now, which keeps
  // fetchPlotParameter below stable.
  const extractMetadata = useCallback((data) => {
    if (!Array.isArray(data) || data.length === 0) return;

    const units = new Set();
    const filters = new Set();
    const objects = new Set();

    for (let i = 0; i < data.length; i++) {
      const entry = data[i];
      if (entry.unit) units.add(entry.unit);
      if (entry.filter) filters.add(entry.filter);
      if (entry.object) objects.add(entry.object);
    }

    setAvailableUnits(prev => mergeSortedOptions(prev, units));
    setAvailableFilters(prev => mergeSortedOptions(prev, filters));
    setAvailableObjects(prev => mergeSortedOptions(prev, objects));
  }, []);

  // Fetch config and inst-log on mount (lightweight)
  useEffect(() => {
    const fetchConfig = async () => {
      try {
        const [instLogRes, masterframeConfigRes, scienceConfigRes] = await Promise.all([
          fetch(baseurl + '/inst-log'),
          fetch(baseurl + '/qa-config?type=masterframe'),
          fetch(baseurl + '/qa-config?type=science')
        ]);

        const [instLogDataResponse, masterframeConfig, scienceConfig] = await Promise.all([
          instLogRes.json(),
          masterframeConfigRes.json(),
          scienceConfigRes.json()
        ]);

        // Process QA config data
        const masterframeConfigData = masterframeConfig.error ? null : masterframeConfig;
        const scienceConfigData = scienceConfig.error ? null : scienceConfig;
        setQaConfig({ masterframe: masterframeConfigData, science: scienceConfigData });

        // Process instrument log data
        const instLog = instLogDataResponse.error ? { events: [] } : instLogDataResponse;
        setInstLogData(instLog);
        
        // Extract unique parts from inst-log
        const parts = new Set();
        if (instLog.events && Array.isArray(instLog.events)) {
          instLog.events.forEach(event => {
            if (event.parts) {
              parts.add(event.parts);
            }
          });
        }
        const sortedParts = Array.from(parts).sort();
        setAvailableInstLogParts(sortedParts);
      } catch (error) {
        console.error('Error fetching config:', error);
      }
    };

    fetchConfig();
  }, []);

  // Fetch plot data for a specific parameter on demand (fetch all data, filter client-side).
  // Idempotent: the ref guard makes a second call for the same key a no-op, so
  // both the driving effect and the Apply button can call it freely.
  const fetchPlotParameter = useCallback(async (dataType, parameter, dateMin = null, dateMax = null, version = 'v1') => {
    // Include date range and version in data key for caching different date ranges and versions
    const dataKey = makeDataKey(dataType, parameter, dateMin, dateMax, version);

    // Check if already loaded or in flight
    if (requestedKeysRef.current.has(dataKey)) {
      return;
    }
    requestedKeysRef.current.add(dataKey);

    // Set loading state
    setLoadingStates(prev => ({ ...prev, [dataKey]: true }));

    try {
      // Build URL with parameter, date filters and version for backend filtering
      let url = `${baseurl}/plot?type=${dataType}&param=${parameter}&version=${version}`;
      if (dateMin) {
        url += `&dateMin=${dateMin}`;
      }
      if (dateMax) {
        url += `&dateMax=${dateMax}`;
      }
      
      const response = await fetch(url);
      const data = await response.json();

      if (data && data.error) {
        // A real server error. Record it so the plot can say so instead of
        // silently continuing to display whatever was loaded last.
        console.error(`Error fetching ${dataType}/${parameter}:`, data.error);
        setPlotErrors(prev => ({ ...prev, [dataKey]: data.error }));
        setPlotData(prev => ({ ...prev, [dataKey]: [] }));
        return;
      }

      // An empty array is a valid answer: this date range simply has no data.
      // Cache it so we render "no data" rather than refetching every render.
      const rows = Array.isArray(data) ? data : [];
      setPlotErrors(prev => (prev[dataKey] ? { ...prev, [dataKey]: null } : prev));
      setPlotData(prev => ({
        ...prev,
        [dataKey]: rows
      }));

      // Extract metadata from the loaded data
      extractMetadata(rows);
    } catch (error) {
      console.error(`Error fetching ${dataType}/${parameter}:`, error);
      setPlotErrors(prev => ({ ...prev, [dataKey]: error.message || 'Request failed' }));
      setPlotData(prev => ({ ...prev, [dataKey]: [] }));
    } finally {
      setLoadingStates(prev => ({ ...prev, [dataKey]: false }));
    }
  }, [extractMetadata]);

  // Drop a cached series so it will be fetched again (used when the pipeline
  // version changes). Both the data and the "already requested" record have to
  // go, otherwise the key would never be re-requested.
  const invalidatePlotData = useCallback((shouldDrop) => {
    requestedKeysRef.current.forEach(key => {
      if (shouldDrop(key)) requestedKeysRef.current.delete(key);
    });
    setPlotData(prev => {
      const next = { ...prev };
      let changed = false;
      Object.keys(next).forEach(key => {
        if (shouldDrop(key)) {
          delete next[key];
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, []);

  // Fetch data for all active plots when dataType, parameter, date range, or
  // version changes. `fetchPlotParameter` de-duplicates, so this can depend
  // honestly on `plots` instead of a stringified key list plus a lint override.
  useEffect(() => {
    plots.forEach(plot => {
      if (plot.enabled && plot.dataType && plot.parameter) {
        fetchPlotParameter(plot.dataType, plot.parameter, plot.dateMin, plot.dateMax, plot.version || 'v1');
      }
    });
  }, [plots, fetchPlotParameter]);

  const closePopup = useCallback(() => setPopupContent(null), []);

  const handleSingleImageClick = useCallback((filename) => {
    if (!filename) return;
    window.open(`${baseurl}/image?filename=${encodeURIComponent(filename)}`, '_blank');
  }, []);

  const handlePlotPointClick = useCallback(async (point, plot) => {
    if (!point || !plot) return;
    const image_name = point.image_name;
    
    try {
      const response = await fetch(`${baseurl}/single_image?image_name=${encodeURIComponent(image_name)}`);
      const data = await response.json();
      if (!response.ok || !data.success) {
        setPopupContent({
          type: 'error',
          content: data.error || 'No images found for this point'
        });
        return;
      }

      setPopupContent({
        type: 'images',
        content: data.images || [],
        names: data.names || []
      });
    } catch (error) {
      
      setPopupContent({
        type: 'error',
        content: 'Failed to load images for the selected point'
      });
    }
  }, []);

  const updatePlot = useCallback((plotId, updates) => {
    setPlots(prevPlots => prevPlots.map(p => p.id === plotId ? { ...p, ...updates } : p));
  }, []);

  // All of the plot-list mutators use functional updates so they never capture
  // a `plots` snapshot, and so their identity stays stable across renders.
  const addPlot = useCallback(() => {
    const singleParams = getParametersForDataType('single', 'v2');
    setPlots(prevPlots => [...prevPlots, {
      id: Math.max(...prevPlots.map(p => p.id), 0) + 1,
      dataType: 'single',
      parameter: singleParams.length > 0 ? singleParams[0].value : 'seeingsd',
      units: [...availableUnits], // Select all units by default
      filters: [...availableFilters], // Select all filters by default
      objects: [], // Start with no objects selected by default
      chartType: 'line',
      enabled: true,
      dateMin: getDate7DaysAgo(),
      dateMax: getTodayDate(),
      instLogParts: [], // Start with no instrument log parts selected
      expanded: false, // Start collapsed
      version: 'v2' // Default to v2
    }]);
  }, [availableUnits, availableFilters]);

  const removePlot = useCallback((plotId) => {
    setPlots(prevPlots => prevPlots.length > 1 ? prevPlots.filter(p => p.id !== plotId) : prevPlots);
  }, []);

  const toggleSelection = useCallback((plotId, type, value) => {
    setPlots(prevPlots => prevPlots.map(p => {
      if (p.id !== plotId) return p;
      const currentArray = p[type];
      return {
        ...p,
        [type]: currentArray.includes(value)
          ? currentArray.filter(item => item !== value)
          : [...currentArray, value]
      };
    }));
  }, []);

  const toggleAllSelection = useCallback((plotId, type, allValues) => {
    setPlots(prevPlots => prevPlots.map(p => {
      if (p.id !== plotId) return p;
      const currentArray = p[type];
      const isAllSelected = allValues.every(val => currentArray.includes(val));
      return { ...p, [type]: isAllSelected ? [] : [...allValues] };
    }));
  }, []);

  // Export plot data to CSV
  const exportToCSV = (plot) => {
    const { dataType, parameter, units, filters, objects, dateMin, dateMax } = plot;
    const version = plot.version || 'v1';
    
    // Get data for this specific parameter (includes date range and version since backend filters by date and version)
    const dataKey = makeDataKey(dataType, parameter, dateMin, dateMax, version);
    const dataSource = plotData[dataKey] || [];

    // Use the same filtering logic as charts
    const selected = filterDataBySelections(dataSource, dataType, units, filters, objects);

    if (selected.length === 0) {
      alert('No data to export');
      return;
    }

    // Sort by date. Copy first: with no unit/filter/object selection
    // filterDataBySelections hands back the cached array itself, so sorting in
    // place reordered the rows held in state.
    const filteredData = [...selected].sort(
      (a, b) => getEntryTimestamp(a, dataType) - getEntryTimestamp(b, dataType)
    );

    // Prepare CSV headers
    const paramInfo = getParametersForDataType(dataType, version).find(p => p.value === parameter);
    const paramLabel = paramInfo?.label || parameter.toUpperCase();
    
    // Check if data has box plot statistics
    const hasBoxPlotStats = filteredData.some(entry => 
      entry.q1 != null && entry.q3 != null && entry.min != null && entry.max != null
    );
    
    const headers = ['DATE-OBS', 'UNIT', paramLabel];
    if (hasBoxPlotStats) {
      headers.push('MIN', 'Q1', 'MEDIAN', 'Q3', 'MAX');
    }
    if (dataType === 'flat' || dataType === 'single' || dataType === 'coadd' || dataType === 'diff') {
      headers.push('FILTER');
    }
    if (dataType === 'single' || dataType === 'coadd' || dataType === 'diff') {
      headers.push('OBJECT');
    }

    // Build CSV rows
    const rows = filteredData.map(entry => {
      const row = [];
      
      // DATE-OBS - show only date (not datetime) for grouped data
      const dateField = getDateField(entry, dataType);
      let date = '';
      if (dateField) {
        const dateObj = new Date(dateField);
        if (!isNaN(dateObj.getTime())) {
          // Always use date only for CSV export
          date = toChileLocalDate(dateObj);
        }
      }
      row.push(date);
      
      // UNIT
      row.push(entry.unit || '');
      
      // Parameter value - use median if available (new structure), otherwise use parameter field
      let value;
      if (entry.median !== null && entry.median !== undefined && !isNaN(entry.median)) {
        value = entry.median;
      } else {
        value = entry[parameter];
      }
      row.push(value !== null && value !== undefined ? value : '');
      
      // Box plot statistics (if available)
      if (hasBoxPlotStats) {
        row.push(
          entry.min != null ? entry.min : '',
          entry.q1 != null ? entry.q1 : '',
          entry.median != null ? entry.median : '',
          entry.q3 != null ? entry.q3 : '',
          entry.max != null ? entry.max : ''
        );
      }
      
      // FILTER (for flat, single, coadd, and diff)
      if (dataType === 'flat' || dataType === 'single' || dataType === 'coadd' || dataType === 'diff') {
        row.push(entry.filter || '');
      }
      
      // OBJECT (for single, coadd, and diff)
      if (dataType === 'single' || dataType === 'coadd' || dataType === 'diff') {
        row.push(entry.object || '');
      }
      
      return row;
    });

    // Escape CSV values and join
    const escapeCSV = (value) => {
      if (value === null || value === undefined) return '';
      const str = String(value);
      if (str.includes(',') || str.includes('"') || str.includes('\n')) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    };

    // Build CSV content
    const csvContent = [
      headers.map(escapeCSV).join(','),
      ...rows.map(row => row.map(escapeCSV).join(','))
    ].join('\n');

    // Create download link
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.setAttribute('href', url);
    
    // Generate filename
    const filename = `${dataType}_${paramLabel}_${new Date().toISOString().slice(0, 10)}.csv`;
    link.setAttribute('download', filename);
    
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // Export plot chart as PDF
  const exportToPDF = (plot) => {
    const { dataType, parameter } = plot;
    
    // Find the chart canvas element for this plot
    const chartKey = `${plot.id}-${plot.dataType}-${plot.parameter}-${plot.chartType}-${plot.instLogParts.join(',')}`;
    const chartContainer = document.querySelector(`[data-chart-key="${chartKey}"]`);
    
    if (!chartContainer) {
      alert('Chart not found. Please wait for the chart to load.');
      return;
    }

    // Find the canvas element - it could be directly in the container or nested
    const canvas = chartContainer.querySelector('canvas');
    if (!canvas) {
      alert('Chart canvas not found.');
      return;
    }

    // Get chart image as base64
    const imageData = canvas.toDataURL('image/png', 1.0);
    
    // Get parameter info for filename and title
    const version = plot.version || 'v1';
    const paramInfo = getParametersForDataType(dataType, version).find(p => p.value === parameter);
    const paramLabel = paramInfo?.label || parameter.toUpperCase();
    
    // Create PDF - use landscape for wide charts
    const pdf = new jsPDF('landscape', 'mm', 'a4');
    
    // Calculate dimensions to fit the chart while maintaining aspect ratio
    const pdfWidth = pdf.internal.pageSize.getWidth();
    const pdfHeight = pdf.internal.pageSize.getHeight();
    const margin = 10;
    const maxWidth = pdfWidth - (2 * margin);
    const maxHeight = pdfHeight - 40; // Leave space for title
    
    // Calculate image dimensions maintaining aspect ratio
    const canvasAspectRatio = canvas.height / canvas.width;
    let imgWidth = maxWidth;
    let imgHeight = imgWidth * canvasAspectRatio;
    
    // If height exceeds max, scale down
    if (imgHeight > maxHeight) {
      imgHeight = maxHeight;
      imgWidth = imgHeight / canvasAspectRatio;
    }
    
    // Center the image horizontally
    const xPos = (pdfWidth - imgWidth) / 2;
    
    // Add title
    pdf.setFontSize(16);
    pdf.text(`${paramLabel} - ${dataType.toUpperCase()}`, pdfWidth / 2, 15, { align: 'center' });
    
    // Add the chart image
    pdf.addImage(imageData, 'PNG', xPos, 25, imgWidth, imgHeight);
    
    // Generate filename
    const filename = `${dataType}_${paramLabel}_${new Date().toISOString().slice(0, 10)}.pdf`;
    
    // Save PDF
    pdf.save(filename);
  };

  // Per-plot chart data, cached on exactly what that plot's data depends on:
  // its rows (by identity) and its own selections. Previously the transform ran
  // for every plot whenever `plots`, `plotData` or `loadingStates` changed - so
  // switching one plot's parameter, or any plot merely finishing its fetch,
  // re-grouped, re-sorted and rebuilt the points for every other chart on the
  // page and handed Chart.js brand-new dataset objects to diff.
  // Reusing the previous result also keeps its object identity, which lets the
  // memoised ChartRenderer skip the chart entirely.
  const chartDataCacheRef = useRef(new Map());

  const memoizedChartData = useMemo(() => {
    const previous = chartDataCacheRef.current;
    const nextCache = new Map();
    const chartDataMap = {};

    plots.forEach(plot => {
      if (!plot.enabled || !plot.dataType || !plot.parameter) return;

      const dataKey = makeDataKey(
        plot.dataType, plot.parameter, plot.dateMin, plot.dateMax, plot.version || 'v1'
      );
      const rows = plotData[dataKey];
      if (!rows || loadingStates[dataKey]) return;

      const signature = chartDataSignature(plot, dataKey);
      const cached = previous.get(plot.id);
      if (cached && cached.signature === signature && cached.rows === rows) {
        nextCache.set(plot.id, cached);
        chartDataMap[plot.id] = cached.value;
        return;
      }

      const value = buildChartDataForPlot(plot, rows);
      nextCache.set(plot.id, { signature, rows, value });
      chartDataMap[plot.id] = value;
    });

    chartDataCacheRef.current = nextCache;
    return chartDataMap;
  }, [plots, plotData, loadingStates]);

  return (
    <div className="qa-container">
      <div className="qa-header">
        <h2 className="qa-title">QA</h2>
        <button className="add-plot-btn" onClick={addPlot}>
          <AddIcon fontSize="small" />
          Add Plot
        </button>
      </div>

      {plots.map((plot) => (
        <div key={plot.id} className="plot-section">
          <div className="plot-controls">
            <div className="plot-header">
              <h3>Plot {plot.id}</h3>
              <div className="plot-header-actions">
                <button 
                  className="export-csv-btn"
                  onClick={() => exportToCSV(plot)}
                >
                  <FileDownloadIcon fontSize="small" />
                  Export CSV
                </button>
                <button 
                  className="export-pdf-btn"
                  onClick={() => exportToPDF(plot)}
                >
                  <PictureAsPdfIcon fontSize="small" />
                  Export PDF
                </button>
                {plots.length > 1 && (
                  <button 
                    className="remove-plot-btn" 
                    onClick={() => removePlot(plot.id)}
                  >
                    <RemoveIcon fontSize="small" />
                  </button>
                )}
              </div>
            </div>

            
            <div className="compact-controls">
              <div className="control-row">
                <div className="control-group">
                  <label>Pipeline Version:</label>
                  <div className="radio-group-container">
                    <label className="radio-label">
                      <input
                        type="radio"
                        name={`pipelineVersion_${plot.id}`}
                        value="v1"
                        checked={(plot.version || 'v1') === 'v1'}
                        onChange={(e) => {
                          const version = e.target.value;
                          const singleParams = getParametersForDataType('single', version);
                          updatePlot(plot.id, {
                            version: version,
                            dataType: 'single',
                            parameter: singleParams.length > 0 ? singleParams[0].value : 'seeingsd'
                          });
                          // Clear plot data cache for this plot when version changes
                          invalidatePlotData(key =>
                            key.startsWith(`${plot.dataType}_${plot.parameter}_`) && !key.endsWith(`_${version}`)
                          );
                        }}
                      />
                      <span>gppy</span>
                    </label>
                    <label className="radio-label">
                      <input
                        type="radio"
                        name={`pipelineVersion_${plot.id}`}
                        value="v2"
                        checked={(plot.version || 'v1') === 'v2'}
                        onChange={(e) => {
                          const version = e.target.value;
                          const availableParams = getParametersForDataType(plot.dataType, version);
                          updatePlot(plot.id, {
                            version: version,
                            parameter: availableParams.length > 0 && availableParams.some(p => p.value === plot.parameter)
                              ? plot.parameter
                              : (availableParams.length > 0 ? availableParams[0].value : '')
                          });
                          // Clear plot data cache for this plot when version changes
                          invalidatePlotData(key =>
                            key.startsWith(`${plot.dataType}_${plot.parameter}_`) && !key.endsWith(`_${version}`)
                          );
                        }}
                      />
                      <span>py7dt</span>
                    </label>
                  </div>
                </div>
              
                <div className="control-group">
                  <label>Data Type:</label>
                  <select 
                    value={plot.dataType}
                    onChange={(e) => {
                      const newDataType = e.target.value;
                      const availableParams = getParametersForDataType(newDataType, plot.version || 'v1');
                      // This used to be wrapped in setTimeout(..., 10) "to prevent
                      // chart rendering issues". What it actually deferred was the
                      // synchronous re-transform of *every* chart on the page that
                      // any change to `plots` used to trigger, which froze the
                      // select while the dropdown was still closing. That work is
                      // now cached per plot, so the update can be applied directly
                      // and the control responds on the same frame.
                      updatePlot(plot.id, {
                        dataType: newDataType,
                        parameter: availableParams.length > 0 ? availableParams[0].value : ''
                      });
                    }}
                  >
                    {dataTypeOptions.map(option => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="control-group">
                  <label>Parameter:</label>
                  <select 
                    value={plot.parameter} 
                    onChange={(e) => updatePlot(plot.id, { parameter: e.target.value })}
                  >
                    {getParametersForDataType(plot.dataType, plot.version || 'v1').map(param => (
                      <option key={param.value} value={param.value}>
                        {param.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="control-group">
                  <label>Chart Type:</label>
                  <select 
                    value={plot.chartType} 
                    onChange={(e) => updatePlot(plot.id, { chartType: e.target.value })}
                  >
                    <option value="line">Line Chart</option>
                    <option value="histogram">Histogram</option>
                  </select>
                </div>

                

                <div className="control-group date-range-group">
                  <label>Date Range:</label>
                  <div className="date-range-controls">
                    {/* TESTING: Slider is interactive but does NOT affect chart/data */}
                    <input
                      type="date"
                      className="date-input date-input-small"
                      value={(() => {
                        const currentSliderValue = sliderValues[plot.id];
                        if (currentSliderValue) {
                          return new Date(currentSliderValue[0]).toISOString().slice(0, 10);
                        }
                        // Use plot dates if available, otherwise dateRange
                        return plot.dateMin || dateRange.min || '';
                      })()}
                      min={dateRange.min || '2023-10-23'}
                      max={dateRange.max || getTodayDate()}
                      onChange={(e) => {
                        // TESTING: Only update sliderValues state, NO chart updates, NO plot.dateMin/dateMax access
                        const newDateMin = e.target.value;
                        if (!newDateMin) return;
                        const newDateMinTime = new Date(newDateMin).getTime();
                        const currentSliderValue = sliderValues[plot.id];
                        if (currentSliderValue) {
                          setSliderValues(prev => ({
                            ...prev,
                            [plot.id]: [newDateMinTime, currentSliderValue[1]]
                          }));
                        } else {
                          // Initialize from plot dates or dateRange
                          const maxTime = plot.dateMax 
                            ? new Date(plot.dateMax).getTime()
                            : (dateRange.max ? new Date(dateRange.max).getTime() : Date.now());
                          setSliderValues(prev => ({
                            ...prev,
                            [plot.id]: [newDateMinTime, maxTime]
                          }));
                        }
                      }}
                      disabled={false}
                    />
                    <div className="slider-container">
                      <Slider
                        getAriaLabel={() => 'Date range'}
                        value={(() => {
                          const currentSliderValue = sliderValues[plot.id];
                          if (currentSliderValue) {
                            return currentSliderValue;
                          }
                          // Use plot dates if available, otherwise use fixed date range
                          if (plot.dateMin && plot.dateMax) {
                            return [
                              new Date(plot.dateMin).getTime(),
                              new Date(plot.dateMax).getTime()
                            ];
                          }
                          // Default to fixed date range: 2023-10-23 to today
                          return [
                            new Date(dateRange.min).getTime(),
                            new Date(dateRange.max).getTime()
                          ];
                        })()}
                        onChange={(e, newValue) => {
                          // TESTING: Only update sliderValues state, NO chart updates, NO plot.dateMin/dateMax access
                          setSliderValues(prev => ({ ...prev, [plot.id]: newValue }));
                        }}
                        valueLabelDisplay="auto"
                        min={new Date(dateRange.min || '2023-10-23').getTime()}
                        max={new Date(dateRange.max || getTodayDate()).getTime()}
                        getAriaValueText={(value) => new Date(value).toISOString().slice(0, 10)}
                        valueLabelFormat={(value) => new Date(value).toISOString().slice(0, 10)}
                        disabled={false}
                      />
                    </div>
                    <input
                      type="date"
                      className="date-input date-input-small"
                      value={(() => {
                        const currentSliderValue = sliderValues[plot.id];
                        if (currentSliderValue) {
                          return new Date(currentSliderValue[1]).toISOString().slice(0, 10);
                        }
                        // Use plot dates if available, otherwise dateRange
                        return plot.dateMax || dateRange.max || '';
                      })()}
                      min={dateRange.min || '2023-10-23'}
                      max={dateRange.max || getTodayDate()}
                      onChange={(e) => {
                        // TESTING: Only update sliderValues state, NO chart updates, NO plot.dateMin/dateMax access
                        const newDateMax = e.target.value;
                        if (!newDateMax) return;
                        const newDateMaxTime = new Date(newDateMax).getTime();
                        const currentSliderValue = sliderValues[plot.id];
                        if (currentSliderValue) {
                          setSliderValues(prev => ({
                            ...prev,
                            [plot.id]: [currentSliderValue[0], newDateMaxTime]
                          }));
                        } else {
                          // Initialize from plot dates or dateRange
                          const minTime = plot.dateMin 
                            ? new Date(plot.dateMin).getTime()
                            : (dateRange.min ? new Date(dateRange.min).getTime() : 0);
                          setSliderValues(prev => ({
                            ...prev,
                            [plot.id]: [minTime, newDateMaxTime]
                          }));
                        }
                      }}
                      disabled={false}
                    />
                    <button
                      className="apply-date-btn"
                      onClick={() => {
                        const currentSliderValue = sliderValues[plot.id];
                        if (!currentSliderValue) return;
                        
                        // Convert slider timestamps to YYYY-MM-DD format
                        const newDateMin = new Date(currentSliderValue[0]).toISOString().slice(0, 10);
                        const newDateMax = new Date(currentSliderValue[1]).toISOString().slice(0, 10);
                        
                        // Validate dates
                        if (newDateMin > newDateMax) {
                          alert('Min date cannot be greater than max date');
                          return;
                        }
                        
                        // Update plot state
                        updatePlot(plot.id, { dateMin: newDateMin, dateMax: newDateMax });
                        
                        // Clear temporary slider value so it shows the applied dates
                        setSliderValues(prev => {
                          const updated = { ...prev };
                          delete updated[plot.id];
                          return updated;
                        });
                        
                        // Trigger data refetch with new date range (use plot from closure, not state)
                        const version = plot.version || 'v1';
                        fetchPlotParameter(plot.dataType, plot.parameter, newDateMin, newDateMax, version);
                      }}
                      disabled={(() => {
                        const currentSliderValue = sliderValues[plot.id];
                        if (!currentSliderValue) return true;
                        const newDateMin = new Date(currentSliderValue[0]).toISOString().slice(0, 10);
                        const newDateMax = new Date(currentSliderValue[1]).toISOString().slice(0, 10);
                        // Enable if dates have changed
                        return newDateMin === (plot.dateMin || dateRange.min) && 
                               newDateMax === (plot.dateMax || dateRange.max);
                      })()}
                    >
                      Apply
                    </button>
                  </div>
                </div>
              </div>

              <div className="detailed-selection-section">
                <button
                  className="detailed-selection-toggle"
                  onClick={() => updatePlot(plot.id, { expanded: !plot.expanded })}
                >
                  {plot.expanded ? <ExpandLessIcon fontSize="small" /> : <ExpandMoreIcon fontSize="small" />}
                  Detailed Selection
                </button>

                {plot.expanded && (
                  <div className="detailed-selection-content">
                    {availableUnits.length > 0 && (
                      <div className="control-group compact">
                  <label>Units ({plot.units.length}/{availableUnits.length}):</label>
                  <div className="selection-controls">
                    <button 
                      className="select-all-btn"
                      onClick={() => toggleAllSelection(plot.id, 'units', availableUnits)}
                    >
                      {availableUnits.every(unit => plot.units.includes(unit)) ? 'Deselect All' : 'Select All'}
                    </button>
                    <div className="checkbox-group compact">
                      {availableUnits.map(unit => (
                        <label key={unit}>
                          <input
                            type="checkbox"
                            checked={plot.units.includes(unit)}
                            onChange={() => toggleSelection(plot.id, 'units', unit)}
                          />
                          {unit}
                        </label>
                      ))}
                    </div>
                  </div>
                </div>
              )}

                    {availableFilters.length > 0 && (plot.dataType === 'flat' || plot.dataType === 'single' || plot.dataType === 'coadd' || plot.dataType === 'diff') && (
                      <div className="control-group compact">
                        <label>Filters ({plot.filters.length}/{availableFilters.length}):</label>
                        <div className="selection-controls">
                          <button 
                            className="select-all-btn"
                            onClick={() => toggleAllSelection(plot.id, 'filters', availableFilters)}
                          >
                            {availableFilters.every(filter => plot.filters.includes(filter)) ? 'Deselect All' : 'Select All'}
                          </button>
                          <div className="checkbox-group compact">
                            {availableFilters.map(filter => (
                              <label key={filter}>
                                <input
                                  type="checkbox"
                                  checked={plot.filters.includes(filter)}
                                  onChange={() => toggleSelection(plot.id, 'filters', filter)}
                                />
                                {filter}
                              </label>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}

                    {availableObjects.length > 0 && (plot.dataType === 'single' || plot.dataType === 'coadd' || plot.dataType === 'diff') && (
                      <div className="control-group compact">
                        <label>Objects ({plot.objects.length}/{availableObjects.length}):</label>
                        <Autocomplete
                          multiple
                          options={availableObjects}
                          value={plot.objects}
                          onChange={(event, newValue) => {
                            updatePlot(plot.id, { objects: newValue });
                          }}
                          renderInput={(params) => (
                            <TextField
                              {...params}
                              placeholder="Type to filter objects..."
                              size="small"
                            />
                          )}
                        />
                      </div>
                    )}

                    {availableInstLogParts.length > 0 && (
                      <div className="control-group compact">
                        <label>Instrument Log ({plot.instLogParts.length}/{availableInstLogParts.length}):</label>
                        <div className="selection-controls">
                          <button 
                            className="select-all-btn"
                            onClick={() => toggleAllSelection(plot.id, 'instLogParts', availableInstLogParts)}
                          >
                            {availableInstLogParts.every(part => plot.instLogParts.includes(part)) ? 'Deselect All' : 'Select All'}
                          </button>
                          <div className="checkbox-group compact">
                            {availableInstLogParts.map(part => (
                              <label key={part} className="inst-log-label">
                                <input
                                  type="checkbox"
                                  checked={plot.instLogParts.includes(part)}
                                  onChange={() => toggleSelection(plot.id, 'instLogParts', part)}
                                />
                                <span 
                                  className="inst-log-color-indicator"
                                  style={{ '--part-color': getPartColor(part) }}
                                ></span>
                                {part}
                              </label>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="plot-container">
            <div className={`plot-placeholder ${plot.chartType === 'histogram' ? 'plot-placeholder-histogram' : ''}`}>
              <div 
                data-chart-key={`${plot.id}-${plot.dataType}-${plot.parameter}-${plot.chartType}-${plot.instLogParts.join(',')}`}
                className={`plot-chart-container ${plot.chartType === 'histogram' ? 'plot-chart-container-histogram' : ''}`}
              >
                {(() => {
                  const dataKey = makeDataKey(
                    plot.dataType, plot.parameter, plot.dateMin, plot.dateMax, plot.version || 'v1'
                  );

                  if (loadingStates[dataKey]) {
                    return (
                      <div className="loading-message">
                        Loading plot data...
                      </div>
                    );
                  }

                  if (plotErrors[dataKey]) {
                    return (
                      <div className="loading-message">
                        Could not load this plot: {plotErrors[dataKey]}
                      </div>
                    );
                  }

                  // Say so explicitly rather than drawing empty axes, which
                  // was easy to misread as the previous selection still
                  // being displayed.
                  const rows = plotData[dataKey];
                  if (Array.isArray(rows) && rows.length === 0) {
                    const range = plot.dateMin || plot.dateMax
                      ? ` between ${plot.dateMin || '...'} and ${plot.dateMax || '...'}`
                      : '';
                    return (
                      <div className="loading-message">
                        No {plot.dataType} data for {plot.parameter}{range}.
                      </div>
                    );
                  }

                  if (rows === undefined) {
                    return (
                      <div className="loading-message">
                        Loading plot data...
                      </div>
                    );
                  }

                  // Use memoized chart data (only recalculates when dependencies change)
                  const chartData = memoizedChartData[plot.id];

                  // Use memoized ChartRenderer component - won't re-render when sliderValues changes.
                  // Every prop here is either a primitive, a stable module-level
                  // function or a useCallback/useMemo value, so the memo
                  // comparison can actually short-circuit.
                  return (
                    <ChartRenderer
                      plot={plot}
                      chartData={chartData}
                      rawData={rows}
                      isLoading={false}
                      getParametersForDataType={getParamGetter(plot.version || 'v1')}
                      getInstLogAnnotations={getInstLogAnnotations}
                      getCutoffAnnotations={getCutoffAnnotations}
                      toChileLocalTime={toChileLocalTime}
                      toChileLocalDate={toChileLocalDate}
                      pipelineVersion={plot.version || 'v1'}
                      onPointClick={handlePlotPointClick}
                    />
                  );
                })()}
              </div>
            </div>
          </div>
        </div>
      ))}
      <Popup
        content={popupContent}
        onClose={closePopup}
        onImageClick={handleSingleImageClick}
      />
    </div>
  );
}

export default QA;
