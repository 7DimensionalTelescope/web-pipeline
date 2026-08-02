import { TABLEAU_20 } from './Plotting';

// ============================================================================
// Date utilities
// ============================================================================
export const toChileLocalTime = (date) => {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString('en-US', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
};

export const toChileLocalDate = (date) => {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Santiago' });
};

export const convertInstLogDate = (dateStr) => {
  if (!dateStr || dateStr.length !== 6) return null;
  const year = '20' + dateStr.substring(0, 2);
  const month = dateStr.substring(2, 4);
  const day = dateStr.substring(4, 6);
  return `${year}-${month}-${day}`;
};

// Unit utilities
export const extractUnitNumber = (unitStr) => {
  if (!unitStr) return null;
  const str = String(unitStr);
  const match = str.match(/(\d+)$/);
  if (match) return String(Number(match[1]));
  const numMatch = str.match(/\d+/);
  return numMatch ? String(Number(numMatch[0])) : null;
};

// Built once at module scope: this used to allocate a fresh object on every
// call, and it is called once per instrument-log part per render.
const PART_COLORS = {
  'cam': '#d62728',
  'fw': '#ff7f0e',
  'mount': '#2ca02c',
  'mirror': '#9467bd',
  'motor': '#8c564b',
  'focuser': '#e377c2',
  'filt_config': '#7f7f7f'
};

export const getPartColor = (part) => PART_COLORS[part] || '#17becf';

// Data types that carry a filter / an object column
const HAS_FILTER = new Set(['flat', 'single', 'coadd', 'diff']);
const HAS_OBJECT = new Set(['single', 'coadd', 'diff']);

// The cache key for one fetched plot series. Defined here so QA.js and
// Plotting.js cannot drift apart on the format again - they previously built
// this string independently and one of them omitted the date range.
export const makeDataKey = (dataType, parameter, dateMin, dateMax, version) =>
  `${dataType}_${parameter}_${dateMin || ''}_${dateMax || ''}_${version}`;

// Data filtering utilities.
// One pass with Set lookups instead of up to three passes with
// Array.includes(): a 32k-row flat query against ~20 selected units was
// 32k x 20 string comparisons per chart rebuild.
export const filterDataBySelections = (data, dataType, units, filters, objects) => {
  if (!Array.isArray(data) || data.length === 0) return data || [];

  const unitSet = units && units.length > 0 ? new Set(units) : null;
  const filterSet = filters && filters.length > 0 && HAS_FILTER.has(dataType)
    ? new Set(filters)
    : null;
  const objectSet = objects && objects.length > 0 && HAS_OBJECT.has(dataType)
    ? new Set(objects)
    : null;

  // Nothing selected: hand back the same array, as before.
  if (!unitSet && !filterSet && !objectSet) return data;

  return data.filter(entry =>
    (!unitSet || unitSet.has(entry.unit)) &&
    (!filterSet || filterSet.has(entry.filter)) &&
    (!objectSet || objectSet.has(entry.object))
  );
};

// Get date field based on data type
export const getDateField = (entry, dataType) => {
  // Priority: use date_obs if available, otherwise use nightdate
  if (entry.date_obs) {
    return entry.date_obs;
  }
  if (entry.nightdate) {
    return entry.nightdate;
  }
  return null;
};

// Sort key for a row. Date.parse avoids allocating two Date objects per
// comparison inside sort(); NaN is normalised to 0 so the ordering of
// unparseable dates is at least deterministic.
export const getEntryTimestamp = (entry, dataType) => {
  const dateField = getDateField(entry, dataType);
  if (!dateField) return 0;
  const t = Date.parse(dateField);
  return Number.isNaN(t) ? 0 : t;
};

// Format date for chart.
// The datetime branch returns a numeric epoch timestamp rather than an ISO
// string: the Chart.js time scale feeds every string x through date-fns
// parseISO on each parse, which for a 30k-point series is 30k full date
// parses. A number is the same instant (`new Date(s).toISOString()` and
// `.getTime()` describe the same moment) and skips the parser entirely.
// The date-only branch deliberately keeps returning a 'YYYY-MM-DD' string:
// parseISO reads a bare date as *local* midnight while Date.parse reads it as
// UTC midnight, so converting it would silently shift those points by the
// browser's UTC offset.
export const formatChartDate = (dateField, dataType) => {
  if (!dateField) return new Date().toISOString().slice(0, 10);
  // New structure uses nightdate which is a date, not datetime
  // For single/coadd/diff, check if it's datetime or date
  if (dataType === 'single' || dataType === 'coadd' || dataType === 'diff') {
    // If dateField contains time (has 'T' or space with time), use the exact instant
    const dateStr = String(dateField);
    if (dateStr.includes('T') || (dateStr.includes(' ') && dateStr.length > 10)) {
      return new Date(dateField).getTime();
    }
  }
  return new Date(dateField).toISOString().slice(0, 10);
};

// Get parameter value and std (each DB column is its own metric; do not substitute across parameters)
export const getParameterValue = (entry, parameter) => {
  // New structure: if entry has median (box plot data), use it
  if (entry.median !== null && entry.median !== undefined && !isNaN(entry.median)) {
    // For box plot data, use median as y value
    // Calculate std from min-max range for error bars
    const std = entry.min !== null && entry.max !== null ? (entry.max - entry.min) / 2 : 0;
    return { y: entry.median, std };
  }
  const raw = entry[parameter];
  const y =
    raw !== null && raw !== undefined && raw !== '' && !Number.isNaN(Number(raw))
      ? Number(raw)
      : NaN;
  const hasStd = ['clipmed', 'clipmax', 'clipmin'].includes(parameter);
  const std =
    hasStd && entry.clipstd !== null && entry.clipstd !== undefined && !Number.isNaN(Number(entry.clipstd))
      ? Number(entry.clipstd)
      : 0;
  return { y, std };
};

// ============================================================================
// Data transformation utilities
// ============================================================================

// Sort rows in place, oldest first. Decorate-sort-undecorate so each row's
// date is parsed exactly once instead of twice per comparison.
const sortRowsByDate = (entries, dataType) => {
  const n = entries.length;
  if (n < 2) return entries;
  const decorated = new Array(n);
  for (let i = 0; i < n; i++) {
    decorated[i] = { t: getEntryTimestamp(entries[i], dataType), row: entries[i] };
  }
  decorated.sort((a, b) => a.t - b.t);
  for (let i = 0; i < n; i++) {
    entries[i] = decorated[i].row;
  }
  return entries;
};

// Build the label -> colour map shared by the line and box-plot transforms.
// `scopeRows` are the rows the series were built from; `allRows` is the full
// unfiltered response, used so a unit keeps its colour when the user
// deselects some of the others.
const buildColorMap = (scopeRows, allRows, useUnitFilterColors) => {
  const colorMap = {};
  const keys = new Set();
  if (useUnitFilterColors) {
    for (const entry of scopeRows) {
      keys.add(`${entry.unit || 'Unknown'}|${entry.filter || ''}`);
    }
  } else {
    for (const entry of allRows) {
      if (entry.unit) keys.add(entry.unit);
    }
  }
  const sorted = Array.from(keys).sort();
  for (let i = 0; i < sorted.length; i++) {
    colorMap[sorted[i]] = TABLEAU_20[i % TABLEAU_20.length];
  }
  return colorMap;
};

// Helper function to group data by series (shared by line charts and box plots)
const groupDataBySeries = (filteredData, dataType) => {
  const groupedData = {};
  if (dataType === 'single' || dataType === 'coadd' || dataType === 'diff') {
    // First pass: group by unit/filter to count groups
    const tempGrouped = {};
    filteredData.forEach(entry => {
      const unit = entry.unit || 'Unknown';
      const filter = entry.filter || '';
      const key = `${unit}|${filter}`;
      if (!tempGrouped[key]) tempGrouped[key] = [];
      tempGrouped[key].push(entry);
    });
    
    // Determine if we should show filter based on number of groups
    const numGroups = Object.keys(tempGrouped).length;
    const showFilter = numGroups <= 20;
    
    // Second pass: create final labels
    Object.keys(tempGrouped).forEach(key => {
      const entries = tempGrouped[key];
      const firstEntry = entries[0];
      let label;
      
      if (showFilter) {
        // Show unit/filter if 20 or fewer groups
        if (firstEntry.unit) {
          if (firstEntry.filter) {
            label = `${firstEntry.unit} (${firstEntry.filter})`;
          } else {
            label = firstEntry.unit;
          }
        } else if (firstEntry.filter) {
          label = firstEntry.filter;
        } else {
          label = 'Unknown';
        }
      } else {
        // Show only unit if more than 20 groups
        label = firstEntry.unit || 'Unknown';
      }
      
      // Append one by one: `push(...entries)` spreads the whole group onto the
      // call stack and throws RangeError once a group gets large enough, which
      // is reachable here (a single flat query returns >32k rows).
      let target = groupedData[label];
      if (!target) {
        target = groupedData[label] = [];
      }
      for (let i = 0; i < entries.length; i++) {
        target.push(entries[i]);
      }
    });
  } else {
    filteredData.forEach(entry => {
      const unit = entry.unit || 'Unknown';
      if (!groupedData[unit]) groupedData[unit] = [];
      groupedData[unit].push(entry);
    });
  }
  return groupedData;
};

// Helper function to filter and validate data (shared by line charts and box plots)
const filterAndValidateData = (dataSource, plot) => {
  if (!dataSource || dataSource.length === 0) {
    return null;
  }
  const { dataType, units, filters, objects } = plot;
  const filteredData = filterDataBySelections(dataSource, dataType, units, filters, objects);
  if (filteredData.length === 0) {
    return null;
  }
  return filteredData;
};

// Transform data for line chart
export const transformChartData = (dataSource, plot, getParametersForDataType) => {
  const { dataType, parameter } = plot;
  
  const filteredData = filterAndValidateData(dataSource, plot);
  if (!filteredData) {
    return { datasets: [] };
  }

  // Group data
  const groupedData = groupDataBySeries(filteredData, dataType);

  // Determine color mapping based on number of groups
  const numGroups = Object.keys(groupedData).length;
  const useUnitFilterColors = (dataType === 'single' || dataType === 'coadd' || dataType === 'diff') && numGroups <= 20;

  const colorMap = buildColorMap(filteredData, dataSource, useUnitFilterColors);

  // For non-single/coadd/diff data, sort keys by unit to match Overview.js color assignment
  const sortedKeys = (dataType === 'single' || dataType === 'coadd' || dataType === 'diff')
    ? Object.keys(groupedData)
    : Object.keys(groupedData).sort();

  // Create datasets
  const datasets = sortedKeys.map((label, idx) => {
    // Extract unit and filter from entries (first entry in the group)
    const entries = groupedData[label];
    const firstEntry = entries[0];
    const unit = firstEntry?.unit || null;
    const filter = firstEntry?.filter || '';

    // Determine color based on mapping strategy
    let color;
    if (useUnitFilterColors) {
      const combo = `${unit || 'Unknown'}|${filter}`;
      color = colorMap[combo] || TABLEAU_20[idx % TABLEAU_20.length];
    } else {
      color = unit ? (colorMap[unit] || TABLEAU_20[idx % TABLEAU_20.length]) : TABLEAU_20[idx % TABLEAU_20.length];
    }

    // Sort by date. Decorate with a numeric key first: the old comparator
    // allocated two Date objects per comparison, i.e. ~O(n log n) Dates for a
    // series that can hold tens of thousands of rows.
    sortRowsByDate(entries, dataType);

    // Single pass: build the point, its marker style and the error-bar flag
    // together instead of map -> filter -> some -> map (four passes).
    const data = [];
    const pointStyle = [];
    let hasErrorBars = false;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const { y, std } = getParameterValue(entry, parameter);
      if (y === null || Number.isNaN(y)) continue;
      if (std > 0) hasErrorBars = true;
      data.push({
        x: formatChartDate(getDateField(entry, dataType), dataType),
        y,
        yMin: y - std,
        yMax: y + std,
        std,
        unit: entry.unit || '',
        filter: entry.filter || '',
        object: entry.object || '',
        nightdate: entry.nightdate || '',
        date_obs: entry.date_obs || '',
        image_name: entry.image_name || entry.filename || '',
        sanity: entry.sanity,
      });
      pointStyle.push(entry.sanity === false ? 'crossRot' : 'circle');
    }

    return {
      label,
      data,
      borderColor: color,
      backgroundColor: color,
      errorBarColor: color,
      errorBarWhiskerColor: color,
      errorBarWhiskerSize: 3,
      type: hasErrorBars ? 'lineWithErrorBars' : 'scatter',
      showLine: false,
      pointRadius: 3,
      pointHoverRadius: 6,
      pointBackgroundColor: color,
      pointBorderColor: color,
      pointStyle,
    };
  });

  return { datasets };
};

// Transform data for histogram
export const transformHistogramData = (dataSource, plot, getParametersForDataType) => {
  const { dataType, parameter, units, filters, objects } = plot;
  
  if (!dataSource || dataSource.length === 0) {
    return { datasets: [] };
  }

  const filteredData = filterDataBySelections(dataSource, dataType, units, filters, objects);
  
  if (filteredData.length === 0) {
    return { datasets: [] };
  }

  const values = filteredData
    .map(entry => {
      // Use median if available, otherwise use the parameter value
      if (entry.median !== null && entry.median !== undefined && !isNaN(entry.median)) {
        return entry.median;
      }
      const v = entry[parameter];
      if (v !== null && v !== undefined && v !== '' && !Number.isNaN(Number(v))) {
        return Number(v);
      }
      return null;
    })
    .filter(val => val !== null && val !== undefined && !isNaN(val));

  if (values.length === 0) {
    return { datasets: [] };
  }

  const paramInfo = getParametersForDataType(dataType).find(p => p.value === parameter);
  const isInteger = paramInfo?.type === 'int';

  // Sort once up front: the percentile statistics need it anyway, and taking
  // min/max off the ends avoids `Math.min(...values)`, which spreads every
  // value onto the call stack and throws RangeError on a large series.
  const sortedValues = [...values].sort((a, b) => a - b);
  const min = sortedValues[0];
  const max = sortedValues[sortedValues.length - 1];
  const binCount = Math.min(20, Math.ceil(Math.sqrt(values.length)));
  // A parameter whose values are all identical gives a zero-width bin, which
  // used to produce a NaN bin index and throw while filling the bins.
  const spread = (max - min) / binCount;
  const binWidth = spread > 0 ? spread : 1;


  const bins = Array(binCount).fill(0).map((_, i) => {
    const binMin = min + i * binWidth;
    const binMax = min + (i + 1) * binWidth;
    const label = isInteger 
      ? `${Math.floor(binMin)}-${Math.floor(binMax)}`
      : `${binMin.toFixed(2)}-${binMax.toFixed(2)}`;
    
    return { label, value: binMin + binWidth / 2, count: 0 };
  });

  values.forEach(value => {
    const binIndex = Math.min(Math.floor((value - min) / binWidth), binCount - 1);
    bins[binIndex].count++;
  });

  // Calculate statistics
  const n = sortedValues.length;
  
  // Mean
  const mean = values.reduce((sum, val) => sum + val, 0) / n;
  
  // Standard deviation
  const variance = values.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / n;
  const std = Math.sqrt(variance);
  
  // Median
  const median = n % 2 === 0
    ? (sortedValues[n / 2 - 1] + sortedValues[n / 2]) / 2
    : sortedValues[Math.floor(n / 2)];
  
  // Q1 (25th percentile)
  const q1Index = Math.floor(n * 0.25);
  const q1 = n % 4 === 0
    ? (sortedValues[q1Index - 1] + sortedValues[q1Index]) / 2
    : sortedValues[q1Index];
  
  // Q3 (75th percentile)
  const q3Index = Math.floor(n * 0.75);
  const q3 = n % 4 === 0
    ? (sortedValues[q3Index - 1] + sortedValues[q3Index]) / 2
    : sortedValues[q3Index];

  return {
    datasets: [{
      label: `${paramInfo?.label || parameter} Distribution`,
      data: bins.map(bin => bin.count),
      backgroundColor: bins.map((_, i) => TABLEAU_20[i % TABLEAU_20.length] + '80'),
      borderColor: bins.map((_, i) => TABLEAU_20[i % TABLEAU_20.length]),
      borderWidth: 1,
    }],
    labels: bins.map(bin => bin.label),
    statistics: {
      median,
      mean,
      std,
      q1,
      q3
    }
  };
};

// Check if data has box plot properties
export const hasBoxPlotData = (dataSource) => {
  if (!dataSource || !Array.isArray(dataSource)) return false;
  return dataSource.some(entry => 
    entry.q1 !== null && entry.q1 !== undefined &&
    entry.q3 !== null && entry.q3 !== undefined &&
    entry.min !== null && entry.min !== undefined &&
    entry.max !== null && entry.max !== undefined
  );
};

// Transform data for line chart with floating bars (min-max range) using box plot statistics
export const transformBoxPlotData = (dataSource, plot, getParametersForDataType) => {
  const { dataType } = plot;
  
  if (!dataSource || !Array.isArray(dataSource) || dataSource.length === 0) {
    return { datasets: [] };
  }

  // Filter by user selections (units, filters, objects)
  const filteredData = filterDataBySelections(
    dataSource, 
    dataType, 
    plot.units || [], 
    plot.filters || [], 
    plot.objects || []
  );

  if (filteredData.length === 0) {
    return { datasets: [] };
  }

  // Filter entries that have box plot statistics
  const boxPlotEntries = filteredData.filter(entry => 
    entry.q1 != null &&
    entry.q3 != null &&
    entry.min != null &&
    entry.max != null
  );

  if (boxPlotEntries.length === 0) {
    return { datasets: [] };
  }

  // Group data using the same scheme as line charts
  const groupedData = groupDataBySeries(boxPlotEntries, dataType);

  // Determine color mapping based on number of groups
  const numGroups = Object.keys(groupedData).length;
  const useUnitFilterColors = (dataType === 'single' || dataType === 'coadd' || dataType === 'diff') && numGroups <= 20;

  const colorMap = buildColorMap(boxPlotEntries, dataSource, useUnitFilterColors);

  // For non-single/coadd/diff data, sort keys by unit to match Overview.js color assignment
  const sortedKeys = (dataType === 'single' || dataType === 'coadd' || dataType === 'diff')
    ? Object.keys(groupedData) 
    : Object.keys(groupedData).sort();

  // Create datasets - one per series with median line and min-max error bars
  const datasets = [];
  sortedKeys.forEach((label, idx) => {
    const entries = groupedData[label];
    // Extract unit and filter from entries (first entry in the group)
    const firstEntry = entries[0];
    const unit = firstEntry?.unit || null;
    const filter = firstEntry?.filter || '';
    
    // Determine color based on mapping strategy
    let color;
    if (useUnitFilterColors) {
      const combo = `${unit || 'Unknown'}|${filter}`;
      color = colorMap[combo] || TABLEAU_20[idx % TABLEAU_20.length];
    } else {
      color = unit ? (colorMap[unit] || TABLEAU_20[idx % TABLEAU_20.length]) : TABLEAU_20[idx % TABLEAU_20.length];
    }
    
    // Sort by date (one date parse per row rather than two per comparison)
    sortRowsByDate(entries, dataType);

    // Build the box (q1-q3) and whisker (min-max) point arrays in a single
    // pass. The old code materialised a third, intermediate array of the same
    // full-width point objects and then copied it twice.
    const boxData = [];
    const whiskerData = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      // Get date field and convert to timestamp for time scale
      const dateField = getDateField(entry, dataType);
      if (!dateField) continue;

      const timestamp = new Date(dateField).getTime();
      if (isNaN(timestamp)) continue;

      // Extract box plot statistics
      const min = entry.min;
      const q1 = entry.q1;
      const q3 = entry.q3;
      const max = entry.max;
      const median = entry.median != null ? entry.median : (q1 + q3) / 2;

      const x = formatChartDate(dateField, dataType);
      const entryUnit = entry.unit || '';
      const entryFilter = entry.filter || '';
      const object = entry.object || '';
      const nightdate = entry.nightdate || '';
      const date_obs = entry.date_obs || '';
      const image_name = entry.image_name || entry.filename || '';

      boxData.push({
        x,
        y: median,
        yMin: q1,
        yMax: q3,
        std: (q3 - q1) / 2,
        q1,
        q3,
        min,
        max,
        median,
        unit: entryUnit,
        filter: entryFilter,
        object,
        nightdate,
        date_obs,
        image_name
      });

      whiskerData.push({
        x,
        y: median,
        yMin: min,
        yMax: max,
        std: (max - min) / 2,
        q1,
        q3,
        min,
        max,
        median,
        unit: entryUnit,
        filter: entryFilter,
        object,
        nightdate,
        date_obs,
        image_name
      });
    }

    if (whiskerData.length > 0) {
      // Box (q1-q3) - thicker, more visible, hidden from legend
      datasets.push({
        label: '', // Empty label to avoid creating legend entry
        data: boxData,
        borderColor: 'transparent', // Make line transparent
        backgroundColor: 'transparent',
        errorBarColor: color,
        errorBarWhiskerColor: color,
        errorBarWhiskerSize: 0, // No whiskers on box
        errorBarLineWidth: 4, // Thicker line for box
        type: 'lineWithErrorBars',
        showLine: false,
        pointRadius: 0,
        pointHoverRadius: 0,
        pointBackgroundColor: 'transparent',
        pointBorderColor: 'transparent',
        borderWidth: 0, // No line width
      });

      // Whiskers (min-max) - thinner, with whiskers, visible in legend
      datasets.push({
        label: label, // Show only the original label (not "Min-Max")
        data: whiskerData,
        borderColor: color, // Use color for legend (even though line is transparent)
        backgroundColor: color, // Use color for legend
        errorBarColor: color,
        errorBarWhiskerColor: color,
        errorBarWhiskerSize: 3, // Whiskers on min-max
        errorBarLineWidth: 1, // Thinner line for whiskers
        type: 'lineWithErrorBars',
        showLine: false,
        pointRadius: 0,
        pointHoverRadius: 0,
        pointBackgroundColor: 'transparent',
        pointBorderColor: 'transparent',
        borderWidth: 0, // No line width
      });
    }
  });

  return { datasets };
};

