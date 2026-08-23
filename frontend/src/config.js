// Centralized configuration for the application
export const config = {
  // API Base URL configuration
  // Change this to switch between development and production environments.
  // No trailing slash: every call site writes `baseurl + '/endpoint'`, and the
  // old trailing slash produced '/pipeline/api//endpoint' (which only worked
  // because nginx collapses duplicate slashes by default).
  baseurl: '/pipeline/api',

  // Alternative configurations (uncomment one to use):
  //baseurl: 'http://localhost:1111/api',  // For local development
  // baseurl: 'https://your-production-domain.com/api',  // For production
};

// Export the baseurl for easy access
export const { baseurl } = config;

// How often each panel re-queries the API, in milliseconds.
//
// These were 5s (dashboard) and 10s (overview/queue), which meant a tab left
// open generated ~17k requests an hour and made the tables flicker while you
// were reading them. Polling is also suspended entirely when the tab is
// hidden - see hooks/usePolling.js.
export const REFRESH_INTERVALS = {
  systemStatus: 30000,   // /status  - host metrics, updated by a 1s daemon anyway
  systemHistory: 60000,  // /status-history - a chart of the last hours; one new
                         //   bucket a minute at most, and only polled while the
                         //   dashboard is expanded

  serviceStatus: 60000,  // /service-status - systemd unit state, rarely changes
  scheduler: 20000,      // /scheduler - queue contents
  pipelineTable: 120000, // /pipeline-status - a night's results change slowly
};

// QA Parameters Configuration
// ---------------------------------------------------------------------------
// Available parameters organized by data type with type information.
//
// The science data types (single / coadd / diff) used to be three
// hand-maintained copies of the same list, so adding one QA parameter meant
// editing it in three places - and one copy had already drifted. They are now
// derived from the single source of truth below; add a parameter once and all
// three pick it up.
//
// The label is always the uppercased column name, so it is derived rather than
// spelled out a second time.
const param = (value, type = 'float') => ({
  value,
  label: value.toUpperCase(),
  type,
});

// Sigma-clipped pixel statistics, reported for every master frame type.
const CLIP_STATS_PARAMS = [
  param('clipmed', 'int'),
  param('clipstd'),
  param('clipmin', 'int'),
  param('clipmax', 'int'),
];

// Every parameter reported for a science frame, in display order.
const SCIENCE_PARAMS = [
  param('awincrmn'),
  param('ellipmn'),
  param('ezp_auto'),
  param('pa_align'),
  param('pa_quad'),
  param('peeing'),
  param('ptnof'),
  param('rotang'),
  param('rsep_p95'),
  param('rsep_q2'),
  param('rsep_rms'),
  param('isep_p95'),
  param('isep_q2'),
  param('i_recall'),
  param('seeing'),
  param('seeingsd'),
  param('seeingmn'),
  param('skysig'),
  param('skyval'),
  param('stdnumb', 'int'),
  param('ul5_5'),
  param('unmatch'),
  param('zp_auto'),
  param('bin0fwhm'),
  param('bin1fwhm'),
  param('bin2fwhm'),
  param('bin0mad'),
  param('bin1mad'),
  param('bin2mad'),
];

// Parameters that only exist once frames have been combined: PTNOF counts the
// frames that went into the stack, which is meaningless for a single exposure.
const STACKED_ONLY_PARAMS = ['ptnof'];

const SINGLE_FRAME_PARAMS = SCIENCE_PARAMS.filter(
  (p) => !STACKED_ONLY_PARAMS.includes(p.value)
);

export const parametersByDataTypeV2 = {
  bias: CLIP_STATS_PARAMS,
  dark: [...CLIP_STATS_PARAMS, param('uniform'), param('nhotpix', 'int')],
  flat: [...CLIP_STATS_PARAMS, param('edgevar'), param('sigmean')],
  single: SINGLE_FRAME_PARAMS,
  coadd: SCIENCE_PARAMS,
  diff: SCIENCE_PARAMS,
};

// The legacy (v1) pipeline reported the same short list for all three science
// data types.
const SCIENCE_PARAMS_V1 = [
  param('seeing'),
  param('zp'),
  param('ul5'),
  param('astro_rms'),
  param('ellip'),
  param('elon'),
  param('skysig'),
  param('skyval'),
];

export const parametersByDataTypeV1 = {
  single: SCIENCE_PARAMS_V1,
  coadd: SCIENCE_PARAMS_V1,
  diff: SCIENCE_PARAMS_V1,
};

// Data type options for QA component
export const dataTypeOptions = [
  { value: 'bias', label: 'Bias' },
  { value: 'dark', label: 'Dark' },
  { value: 'flat', label: 'Flat' },
  { value: 'single', label: 'Single' },
  { value: 'coadd', label: 'Coadd' },
  { value: 'diff', label: 'Diff' },
];
