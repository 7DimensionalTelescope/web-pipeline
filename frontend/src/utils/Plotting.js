// Shared plotting utilities for consistent chart rendering across components
import React, { memo } from 'react';
import { Chart as ChartJS, LineElement, PointElement, CategoryScale, LinearScale, Tooltip, Legend, BarElement } from 'chart.js';
import { LineWithErrorBarsChart, LineWithErrorBarsController, PointWithErrorBar } from 'chartjs-chart-error-bars';
import { ScatterController } from 'chart.js';
import { TimeScale } from 'chart.js';
import 'chartjs-adapter-date-fns';
import annotationPlugin from 'chartjs-plugin-annotation';
import { Line, Bar } from 'react-chartjs-2';
import { hasBoxPlotData, getDateField } from './QAUtils';

// Shared color palette for consistent chart styling
export const TABLEAU_20 = [
    "#1f77b4", "#aec7e8", "#ff7f0e", "#ffbb78", "#2ca02c",
    "#98df8a", "#d62728", "#ff9896", "#9467bd", "#c5b0d5",
    "#8c564b", "#c49c94", "#e377c2", "#f7b6d2", "#7f7f7f",
    "#c7c7c7", "#bcbd22", "#dbdb8d", "#17becf", "#9edae5"
];

// Register Chart.js components exactly like in _overview.js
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

// Register BarElement separately for histograms
ChartJS.register(BarElement);

// Year change annotations function - uses time scale for all charts
export const getYearChangeAnnotations = (plotData, dataType) => {
  if (!plotData || !Array.isArray(plotData)) return {};

  // Collect the distinct years directly. Only the year is ever used, so
  // there is no reason to materialise one date string per row first - this
  // runs over the whole response, which can be 30k+ rows. The per-row
  // derivation is unchanged.
  const yearSet = new Set();
  const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;
  for (let i = 0; i < plotData.length; i++) {
    const entry = plotData[i];
    const dateField = getDateField(entry, dataType);
    if (dateField) {
      // Extract date part before timezone conversion to preserve local date
      // For strings with timezone offsets, extract YYYY-MM-DD from the beginning
      const dateStr = String(dateField);
      if (ISO_PREFIX.test(dateStr)) {
        // Extract date part (YYYY-MM-DD) from the beginning
        yearSet.add(dateStr.substring(0, 4));
      } else {
        // Fallback to Date conversion if format is different
        const d = new Date(dateField);
        if (!isNaN(d.getTime())) {
          yearSet.add(d.toISOString().slice(0, 4));
        }
      }
    } else if (entry.created_at) {
      // Fallback to created_at if primary date field is missing
      const d = new Date(entry.created_at);
      if (!isNaN(d.getTime())) {
        yearSet.add(d.toISOString().slice(0, 4));
      }
    }
  }

  // Get unique years, sorted
  const years = Array.from(yearSet).sort();

  // For each year after the first, add a vertical line at Jan 1
  const annotations = {};
  for (let i = 1; i < years.length; i++) {
    const year = years[i];
    const yearDate = new Date(`${year}-01-01T00:00:00Z`).getTime();

    annotations[`yearline${year}`] = {
      type: 'line',
      xMin: yearDate,
      xMax: yearDate,
      xScaleID: 'x',
      borderColor: 'rgba(0, 0, 0, 0.5)',
      borderWidth: 2,
      borderDash: [6, 6],
      label: {
        display: true,
        content: year,
        position: 'start',
        color: 'white',
        font: { weight: 'bold' },
        backgroundColor: 'rgba(0, 0, 0, 0.5)'
      }
    };
  }

  return { annotations };
};

// Tooltip title callback copied exactly from _overview.js
export const tooltipTitleCallback = function(context) {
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
};

// Helper function to check if date range is less than 30 days
const isDateRangeLessThan30Days = (dateMin, dateMax) => {
  if (!dateMin || !dateMax) return false;
  const minDate = new Date(dateMin);
  const maxDate = new Date(dateMax);
  const diffTime = Math.abs(maxDate - minDate);
  const diffDays = diffTime / (1000 * 60 * 60 * 24);
  return diffDays < 30;
};

// ---------------------------------------------------------------------------
// Shared option fragments
// ---------------------------------------------------------------------------

// Axis tick formatter that keeps integers bare and trims float noise
const numericTickCallback = function(value) {
  if (value % 1 === 0) {
    return value;
  }
  return parseFloat(value.toFixed(10)).toString();
};

// Time-axis tick formatter rendered in Chile local time
const makeTimeTickCallback = (rangeLessThan30Days) => function(value, index, ticks) {
  const date = new Date(value);
  if (!isNaN(date.getTime())) {
    if (rangeLessThan30Days) {
      return date.toLocaleString('en-US', {
        timeZone: 'America/Santiago',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      });
    } else {
      return date.toLocaleDateString('en-US', {
        timeZone: 'America/Santiago',
        month: '2-digit',
        day: '2-digit'
      });
    }
  }
  return value;
};

const legendLabelSort = (a, b) => a.text.localeCompare(b.text);

// Multi-line tooltip body for a box-plot style point
const boxStatsLines = (label, raw) => [
  `${label}:`,
  `min=${raw.min.toFixed(2)}`,
  `q1=${raw.q1.toFixed(2)}`,
  `median=${raw.median.toFixed(2)}`,
  `q3=${raw.q3.toFixed(2)}`,
  `max=${raw.max.toFixed(2)}`
];

// "label: value ± std" tooltip body used by the line charts
const lineTooltipLabel = function(context) {
  const y = context.parsed.y;
  const std = context.raw?.std;
  const label = context.dataset.label || '';
  if (std !== undefined && std > 0) {
    return `${label}: ${y.toFixed(3)} ± ${std.toFixed(3)}`;
  }
  return `${label}: ${y.toFixed(3)}`;
};

// Base Chart.js options shared by the line and box-plot time-series charts.
// Callers supply only what genuinely differs: chart title, the date-field
// selector used for year annotations, the x-axis label suffix and the tooltip
// callbacks.
const buildTimeSeriesOptions = ({
  title,
  titleText = title,
  plotData,
  dataType,
  dateMin,
  dateMax,
  xTitleSuffix = '',
  tooltipCallbacks
}) => {
  const rangeLessThan30Days = isDateRangeLessThan30Days(dateMin, dateMax);

  return {
    responsive: false,
    maintainAspectRatio: false,
    // These series routinely carry thousands of points (a two-year single-frame
    // query returns ~5k rows, a full flat query ~32k). Chart.js animates every
    // element's x/y/radius/borderWidth for 1000ms by default, so each data or
    // option change repainted the whole canvas ~60 times, and each hover ran a
    // further 400ms 'active' transition. Turning animation off makes an update
    // a single repaint.
    animation: false,
    plugins: {
      legend: {
        position: 'top',
        labels: {
          sort: legendLabelSort
        }
      },
      title: { display: true, text: titleText },
      annotation: getYearChangeAnnotations(plotData, dataType),
      tooltip: {
        // The tooltip's own animation does not inherit `animation: false`
        // (its defaults declare `_fallback: false`), and while it runs the
        // animator re-draws the entire chart every frame just to fade a box in.
        animation: false,
        callbacks: tooltipCallbacks
      }
    },
    scales: {
      x: {
        type: 'time',
        time: {
          unit: rangeLessThan30Days ? 'hour' : 'day',
          displayFormats: {
            day: 'MM-dd',
            hour: 'MM-dd HH:mm'
          }
        },
        title: {
          display: true,
          text: (rangeLessThan30Days
            ? 'Observation Date & Time'
            : 'Observation Date') + xTitleSuffix
        },
        ticks: {
          maxRotation: 90,
          minRotation: 45,
          autoSkip: true,
          maxTicksLimit: 50,
          callback: makeTimeTickCallback(rangeLessThan30Days)
        },
      },
      y: {
        title: {
          display: true,
          text: title.split(' vs ')[0]
        },
        ticks: {
          callback: numericTickCallback
        }
      },
    },
  };
};

// Common Chart.js options for line charts
export const getLineChartOptions = (title, plotData, dateMin = null, dateMax = null) =>
  buildTimeSeriesOptions({
    title,
    plotData,
    dateMin,
    dateMax,
    xTitleSuffix: ' (UTC)',
    tooltipCallbacks: {
      title: tooltipTitleCallback,
      label: lineTooltipLabel
    }
  });

// Common Chart.js options for bar charts (histograms)
export const getBarChartOptions = (title) => ({
  responsive: true,
  maintainAspectRatio: false,
  // A histogram is at most 20 bars, so a short animation costs nothing and
  // keeps the bin transition legible.
  animation: { duration: 250 },
  plugins: {
    legend: {
      position: 'top',
      labels: {
        sort: legendLabelSort
      }
    },
    title: {
      display: true,
      text: `${title} Distribution`
    },
    tooltip: {
      callbacks: {
        label: function(context) {
          return `Count: ${context.parsed.y}`;
        }
      }
    }
  },
  scales: {
    x: {
      title: { display: true, text: `${title} Range` },
      ticks: { maxRotation: 45, minRotation: 0 }
    },
    y: {
      title: { display: true, text: 'Count' },
      beginAtZero: true,
      ticks: {
        callback: numericTickCallback
      }
    },
  },
});

// Common Chart.js options for box plots
export const getBoxPlotChartOptions = (title, plotData, dataType, dateMin = null, dateMax = null) =>
  buildTimeSeriesOptions({
    title,
    titleText: `${title} Box Plot`,
    plotData,
    dataType,
    dateMin,
    dateMax,
    tooltipCallbacks: {
      title: function(context) {
        const timestamp = context[0].parsed.x;
        const date = new Date(timestamp);
        if (!isNaN(date.getTime())) {
          return date.toISOString().slice(0, 10);
        }
        return '';
      },
      label: function(context) {
        const datasetLabel = context.dataset.label || '';
        const raw = context.raw;
        if (raw && typeof raw === 'object' && raw.min !== undefined) {
          return boxStatsLines(datasetLabel, raw);
        }
        return `${datasetLabel}`;
      }
    }
  });

// Chart dimensions
export const CHART_DIMENSIONS = {
  LINE_CHART: {
    width: 2000,
    height: 400
  },
  BAR_CHART: {
    height: 400
  }
};

// ---------------------------------------------------------------------------
// Rendered-chart option merging (annotations, click handling, Chile local time)
// ---------------------------------------------------------------------------

// Only datasets carrying a non-empty label take part in the legend
const legendItemFilter = function(legendItem) {
  return legendItem.text && legendItem.text !== '';
};

const legendGenerateLabels = function(chart) {
  const original = ChartJS.defaults.plugins.legend.labels.generateLabels;
  const labels = original.call(this, chart);
  return labels.filter(label => label.text && label.text !== '');
};

// Both rendered chart flavours colour the tooltip swatch the same way: box
// plots keep a transparent borderColor, so errorBarColor wins when present.
const tooltipLabelColor = function(context) {
  const color = context.dataset.errorBarColor || context.dataset.borderColor || context.dataset.backgroundColor;
  return {
    borderColor: color,
    backgroundColor: color
  };
};

// Tooltip title in Chile local time - full timestamp for science data,
// date only for masterframe data.
const makeChileTooltipTitle = (plot, toChileLocalTime, toChileLocalDate) => {
  const format = (dateObj) => plot.dataType === 'science'
    ? toChileLocalTime(dateObj)
    : toChileLocalDate(dateObj);

  return function(context) {
    let date = context[0].parsed.x;
    if (typeof date === 'number') {
      date = new Date(date);
    }
    if (date instanceof Date && !isNaN(date)) {
      return format(date);
    }
    if (typeof date === 'string') {
      const dateObj = new Date(date);
      if (!isNaN(dateObj.getTime())) {
        return format(dateObj);
      }
      return date.slice(0, 10);
    }
    return date;
  };
};

// Layer the interactive concerns (annotations, point clicks, Chile local time
// axis/tooltips) on top of a base options object. Shared by the box-plot and
// line branches of ChartRenderer.
const buildRenderedOptions = ({
  baseOptions,
  plot,
  chartData,
  onPointClick,
  getInstLogAnnotations,
  getCutoffAnnotations,
  tooltipCallbacks
}) => {
  // Put the base (year change) annotations last so they draw on top
  const mergedAnnotations = {
    annotations: {
      ...getInstLogAnnotations(plot),
      ...getCutoffAnnotations(plot),
      ...(baseOptions.plugins.annotation?.annotations || {})
    }
  };

  const rangeLessThan30Days = isDateRangeLessThan30Days(plot.dateMin, plot.dateMax);

  return {
    ...baseOptions,
    onClick: (event, elements) => {
      if (!onPointClick || !elements || elements.length === 0) return;
      const element = elements[0];
      const dataset = chartData.datasets?.[element.datasetIndex];
      const point = dataset?.data?.[element.index];
      if (point) onPointClick(point, plot);
    },
    plugins: {
      ...baseOptions.plugins,
      legend: {
        ...baseOptions.plugins.legend,
        display: true,
        labels: {
          ...baseOptions.plugins.legend.labels,
          filter: legendItemFilter,
          generateLabels: legendGenerateLabels
        }
      },
      tooltip: {
        ...baseOptions.plugins.tooltip,
        callbacks: {
          ...baseOptions.plugins.tooltip.callbacks,
          labelColor: tooltipLabelColor,
          ...tooltipCallbacks
        }
      },
      annotation: {
        ...mergedAnnotations,
        interaction: {
          mode: 'nearest',
          intersect: false
        }
      }
    },
    scales: {
      ...baseOptions.scales,
      x: {
        ...baseOptions.scales.x,
        title: {
          ...baseOptions.scales.x.title,
          text: rangeLessThan30Days
            ? 'Observation Date & Time (Chile Local Time)'
            : 'Observation Date (Chile Local Time)'
        }
      }
    }
  };
};

// Memoized chart renderer component to prevent re-renders when unrelated state changes
// This component only re-renders when chart data or plot properties actually change
export const ChartRenderer = memo(({
  plot,
  chartData,
  // The rows this plot was built from. Previously the whole `plotData` map and
  // the whole `loadingStates` map were passed in and re-derived here; both
  // change identity whenever *any* plot loads, so every chart on the page was
  // pulled through the memo boundary by an unrelated fetch.
  rawData,
  isLoading,
  getParametersForDataType,
  getInstLogAnnotations,
  getCutoffAnnotations,
  toChileLocalTime,
  toChileLocalDate,
  pipelineVersion = 'v1', // was 'v21', a typo that matched no known version
  onPointClick
}) => {
  if (!chartData || isLoading) {
    return (
      <div className="loading-message">
        Loading plot data...
      </div>
    );
  }

  // Show error message if no datasets after filtering
  if (!chartData || !chartData.datasets || chartData.datasets.length === 0) {
    const dataTypeMsg = plot.dataType === 'flat' || plot.dataType === 'science'
      ? ', filter' + (plot.dataType === 'science' ? ', or object' : '')
      : '';
    const unitMsg = plot.dataType === 'science' ? '' : ' unit';
    return (
      <div className="error-message">
        No data available for the selected parameters. Please adjust your{unitMsg}{dataTypeMsg} selections.
      </div>
    );
  }

  // Additional validation for chart data
  const hasValidData = chartData.datasets.some(dataset =>
    dataset.data && Array.isArray(dataset.data) && dataset.data.length > 0
  );

  if (!hasValidData) {
    return (
      <div className="error-message">
        No valid data points found for the selected parameters. Please check your data type and parameter selection.
      </div>
    );
  }

  // Validate that the parameter exists in the current data type
  const version = pipelineVersion || 'v1';
  const currentParams = getParametersForDataType(plot.dataType, version);
  const paramExists = currentParams.some(p => p.value === plot.parameter);

  if (!paramExists) {
    return (
      <div className="error-message">
        Invalid parameter for selected data type. Please select a valid parameter.
      </div>
    );
  }

  // Check if we should render a box plot
  const rows = rawData || [];
  const isBoxPlot = hasBoxPlotData(rows) && plot.chartType !== 'histogram';
  const parameterLabel = currentParams.find(p => p.value === plot.parameter)?.label || plot.parameter;

  // Render the chart
  try {
    // Create a unique key to force chart re-render when data type, parameter, or date range changes
    const chartKey = `${plot.id}-${plot.dataType}-${plot.parameter}-${plot.chartType}-${plot.dateMin || ''}-${plot.dateMax || ''}-${plot.units.join(',')}-${plot.filters.join(',')}-${plot.objects.join(',')}-${plot.instLogParts.join(',')}`;

    if (plot.chartType === 'histogram') {
      const statistics = chartData.statistics || {};
      return (
        <div className="histogram-container">
          <Bar
            key={chartKey}
            data={{
              labels: chartData.labels || [],
              datasets: chartData.datasets
            }}
            options={getBarChartOptions(parameterLabel)}
            height={CHART_DIMENSIONS.BAR_CHART.height}
          />
          {statistics.median !== undefined && (
            <div className="histogram-statistics">
              <div className="histogram-statistics-title">Statistics:</div>
              <div>Median: {statistics.median.toFixed(3)}</div>
              <div>Mean: {statistics.mean.toFixed(3)}</div>
              <div>Std: {statistics.std.toFixed(3)}</div>
              <div>Q1: {statistics.q1.toFixed(3)}</div>
              <div>Q3: {statistics.q3.toFixed(3)}</div>
            </div>
          )}
        </div>
      );
    }

    // Both remaining flavours are time-series Line charts; they differ only in
    // the base options, the tooltip body and how the datasets are handed over.
    const chartTitle = `${parameterLabel} vs DATE-OBS`;
    const chileTooltipTitle = makeChileTooltipTitle(plot, toChileLocalTime, toChileLocalDate);

    const baseOptions = isBoxPlot
      ? getBoxPlotChartOptions(chartTitle, rows, plot.dataType, plot.dateMin, plot.dateMax)
      : getLineChartOptions(chartTitle, rows, plot.dateMin, plot.dateMax);

    const tooltipCallbacks = isBoxPlot
      ? {
          title: chileTooltipTitle,
          label: function(context) {
            // Hide labels for datasets with empty labels (box dataset)
            if (!context.dataset.label || context.dataset.label === '') {
              return null;
            }
            const raw = context.raw;
            if (raw && typeof raw === 'object' && raw.min !== undefined) {
              return boxStatsLines(context.dataset.label, raw);
            }
            return context.dataset.label;
          },
          filter: function(tooltipItem) {
            // Hide tooltip items for datasets with empty labels (box dataset)
            return tooltipItem.dataset.label !== '';
          }
        }
      : {
          title: chileTooltipTitle,
          label: lineTooltipLabel
        };

    const mergedOptions = buildRenderedOptions({
      baseOptions,
      plot,
      chartData,
      onPointClick,
      getInstLogAnnotations,
      getCutoffAnnotations,
      tooltipCallbacks
    });

    return (
      <Line
        key={chartKey}
        data={isBoxPlot ? { datasets: chartData.datasets || [] } : chartData}
        options={mergedOptions}
        width={CHART_DIMENSIONS.LINE_CHART.width}
        height={CHART_DIMENSIONS.LINE_CHART.height}
      />
    );
  } catch (error) {
    console.error('Error rendering chart:', error);
    return (
      <div className="error-message">
        Error rendering chart: {error.message}
      </div>
    );
  }
}, (prevProps, nextProps) => {
  // Custom comparison function - only re-render if chart data or plot properties change.
  // Everything this component reads is compared here, so the callbacks are
  // included too: they are useCallback'd in QA.js, and leaving them out meant a
  // chart could keep drawing instrument-log or cutoff annotations built from a
  // config that had since finished loading.
  const a = prevProps.plot;
  const b = nextProps.plot;
  return (
    prevProps.chartData === nextProps.chartData &&
    prevProps.rawData === nextProps.rawData &&
    prevProps.isLoading === nextProps.isLoading &&
    a.id === b.id &&
    a.dataType === b.dataType &&
    a.parameter === b.parameter &&
    a.chartType === b.chartType &&
    a.dateMin === b.dateMin &&
    a.dateMax === b.dateMax &&
    a.units.join(',') === b.units.join(',') &&
    a.filters.join(',') === b.filters.join(',') &&
    a.objects.join(',') === b.objects.join(',') &&
    a.instLogParts.join(',') === b.instLogParts.join(',') &&
    prevProps.pipelineVersion === nextProps.pipelineVersion &&
    prevProps.getParametersForDataType === nextProps.getParametersForDataType &&
    prevProps.getInstLogAnnotations === nextProps.getInstLogAnnotations &&
    prevProps.getCutoffAnnotations === nextProps.getCutoffAnnotations &&
    prevProps.onPointClick === nextProps.onPointClick
  );
});

ChartRenderer.displayName = 'ChartRenderer';
