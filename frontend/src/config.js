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
  serviceStatus: 60000,  // /service-status - systemd unit state, rarely changes
  scheduler: 20000,      // /scheduler - queue contents
  pipelineTable: 120000, // /pipeline-status - a night's results change slowly
};

// QA Parameters Configuration
// Available parameters organized by data type with type information
export const parametersByDataTypeV2 = {
  bias: [
    { value: 'clipmed', label: 'CLIPMED', type: 'int' },
    { value: 'clipstd', label: 'CLIPSTD', type: 'float' },
    { value: 'clipmin', label: 'CLIPMIN', type: 'int' },
    { value: 'clipmax', label: 'CLIPMAX', type: 'int' },
  ],
  dark: [
    { value: 'clipmed', label: 'CLIPMED', type: 'int' },
    { value: 'clipstd', label: 'CLIPSTD', type: 'float' },
    { value: 'clipmin', label: 'CLIPMIN', type: 'int' },
    { value: 'clipmax', label: 'CLIPMAX', type: 'int' },
    { value: 'uniform', label: 'UNIFORM', type: 'float' },
    { value: 'nhotpix', label: 'NHOTPIX', type: 'int' },
  ],
  flat: [
    { value: 'clipmed', label: 'CLIPMED', type: 'int' },
    { value: 'clipstd', label: 'CLIPSTD', type: 'float' },
    { value: 'clipmin', label: 'CLIPMIN', type: 'int' },
    { value: 'clipmax', label: 'CLIPMAX', type: 'int' },
    { value: 'edgevar', label: 'EDGEVAR', type: 'float' },
    { value: 'sigmean', label: 'SIGMEAN', type: 'float' },
  ],
  single: [
    { value: 'awincrmn', label: 'AWINCRMN', type: 'float' },
    { value: 'ellipmn', label: 'ELLIPMN', type: 'float' },
    { value: 'ezp_auto', label: 'EZP_AUTO', type: 'float' },
    { value: 'pa_align', label: 'PA_ALIGN', type: 'float' },
    { value: 'pa_quad', label: 'PA_QUAD', type: 'float' },
    { value: 'peeing', label: 'PEEING', type: 'float' },
    { value: 'rotang', label: 'ROTANG', type: 'float' },
    { value: 'rsep_p95', label: 'RSEP_P95', type: 'float' },
    { value: 'rsep_q2', label: 'RSEP_Q2', type: 'float' },
    { value: 'rsep_rms', label: 'RSEP_RMS', type: 'float' },
    { value: 'isep_p95', label: 'ISEP_P95', type: 'float' },
    { value: 'isep_q2', label: 'ISEP_Q2', type: 'float' },
    { value: 'i_recall', label: 'I_RECALL', type: 'float' },
    { value: 'seeing', label: 'SEEING', type: 'float' },
    { value: 'seeingsd', label: 'SEEINGSD', type: 'float' },
    { value: 'seeingmn', label: 'SEEINGMN', type: 'float' },
    { value: 'skysig', label: 'SKYSIG', type: 'float' },
    { value: 'skyval', label: 'SKYVAL', type: 'float' },
    { value: 'stdnumb', label: 'STDNUMB', type: 'int' },
    { value: 'ul5_5', label: 'UL5_5', type: 'float' },
    { value: 'unmatch', label: 'UNMATCH', type: 'float' },
    { value: 'zp_auto', label: 'ZP_AUTO', type: 'float' },
    { value: 'bin0fwhm', label: 'BIN0FWHM', type: 'float' },
    { value: 'bin1fwhm', label: 'BIN1FWHM', type: 'float' },
    { value: 'bin2fwhm', label: 'BIN2FWHM', type: 'float' },
    { value: 'bin0mad', label: 'BIN0MAD', type: 'float' },
    { value: 'bin1mad', label: 'BIN1MAD', type: 'float' },
    { value: 'bin2mad', label: 'BIN2MAD', type: 'float' },
  ],
  coadd: [
    { value: 'awincrmn', label: 'AWINCRMN', type: 'float' },
    { value: 'ellipmn', label: 'ELLIPMN', type: 'float' },
    { value: 'ezp_auto', label: 'EZP_AUTO', type: 'float' },
    { value: 'pa_align', label: 'PA_ALIGN', type: 'float' },
    { value: 'pa_quad', label: 'PA_QUAD', type: 'float' },
    { value: 'peeing', label: 'PEEING', type: 'float' },
    { value: 'ptnof', label: 'PTNOF', type: 'float' },
    { value: 'rotang', label: 'ROTANG', type: 'float' },
    { value: 'rsep_p95', label: 'RSEP_P95', type: 'float' },
    { value: 'rsep_q2', label: 'RSEP_Q2', type: 'float' },
    { value: 'rsep_rms', label: 'RSEP_RMS', type: 'float' },
    { value: 'isep_p95', label: 'ISEP_P95', type: 'float' },
    { value: 'isep_q2', label: 'ISEP_Q2', type: 'float' },
    { value: 'i_recall', label: 'I_RECALL', type: 'float' },
    { value: 'seeing', label: 'SEEING', type: 'float' },
    { value: 'seeingsd', label: 'SEEINGSD', type: 'float' },
    { value: 'seeingmn', label: 'SEEINGMN', type: 'float' },
    { value: 'skysig', label: 'SKYSIG', type: 'float' },
    { value: 'skyval', label: 'SKYVAL', type: 'float' },
    { value: 'stdnumb', label: 'STDNUMB', type: 'int' },
    { value: 'ul5_5', label: 'UL5_5', type: 'float' },
    { value: 'unmatch', label: 'UNMATCH', type: 'float' },
    { value: 'zp_auto', label: 'ZP_AUTO', type: 'float' },
    { value: 'bin0fwhm', label: 'BIN0FWHM', type: 'float' },
    { value: 'bin1fwhm', label: 'BIN1FWHM', type: 'float' },
    { value: 'bin2fwhm', label: 'BIN2FWHM', type: 'float' },
    { value: 'bin0mad', label: 'BIN0MAD', type: 'float' },
    { value: 'bin1mad', label: 'BIN1MAD', type: 'float' },
    { value: 'bin2mad', label: 'BIN2MAD', type: 'float' },
  ],
  diff: [
    { value: 'awincrmn', label: 'AWINCRMN', type: 'float' },
    { value: 'ellipmn', label: 'ELLIPMN', type: 'float' },
    { value: 'ezp_auto', label: 'EZP_AUTO', type: 'float' },
    { value: 'pa_align', label: 'PA_ALIGN', type: 'float' },
    { value: 'pa_quad', label: 'PA_QUAD', type: 'float' },
    { value: 'peeing', label: 'PEEING', type: 'float' },
    { value: 'ptnof', label: 'PTNOF', type: 'float' },
    { value: 'rotang', label: 'ROTANG', type: 'float' },
    { value: 'rsep_p95', label: 'RSEP_P95', type: 'float' },
    { value: 'rsep_q2', label: 'RSEP_Q2', type: 'float' },
    { value: 'rsep_rms', label: 'RSEP_RMS', type: 'float' },
    { value: 'isep_p95', label: 'ISEP_P95', type: 'float' },
    { value: 'isep_q2', label: 'ISEP_Q2', type: 'float' },
    { value: 'i_recall', label: 'I_RECALL', type: 'float' },
    { value: 'seeing', label: 'SEEING', type: 'float' },
    { value: 'seeingsd', label: 'SEEINGSD', type: 'float' },
    { value: 'seeingmn', label: 'SEEINGMN', type: 'float' },
    { value: 'skysig', label: 'SKYSIG', type: 'float' },
    { value: 'skyval', label: 'SKYVAL', type: 'float' },
    { value: 'stdnumb', label: 'STDNUMB', type: 'int' },
    { value: 'ul5_5', label: 'UL5_5', type: 'float' },
    { value: 'unmatch', label: 'UNMATCH', type: 'float' },
    { value: 'zp_auto', label: 'ZP_AUTO', type: 'float' },
    { value: 'bin0fwhm', label: 'BIN0FWHM', type: 'float' },
    { value: 'bin1fwhm', label: 'BIN1FWHM', type: 'float' },
    { value: 'bin2fwhm', label: 'BIN2FWHM', type: 'float' },
    { value: 'bin0mad', label: 'BIN0MAD', type: 'float' },
    { value: 'bin1mad', label: 'BIN1MAD', type: 'float' },
    { value: 'bin2mad', label: 'BIN2MAD', type: 'float' },
  ]
};

export const parametersByDataTypeV1 = {
  single: [
    { value: 'seeing', label: 'SEEING', type: 'float' },
    { value: 'zp', label: 'ZP', type: 'float' },
    { value: 'ul5', label: 'UL5', type: 'float' },
    { value: 'astro_rms', label: 'ASTRO_RMS', type: 'float' },
    { value: 'ellip', label: 'ELLIP', type: 'float' },
    { value: 'elon', label: 'ELON', type: 'float' },
    { value: 'skysig', label: 'SKYSIG', type: 'float' },
    { value: 'skyval', label: 'SKYVAL', type: 'float' },
  ],
  coadd: [
    { value: 'seeing', label: 'SEEING', type: 'float' },
    { value: 'zp', label: 'ZP', type: 'float' },
    { value: 'ul5', label: 'UL5', type: 'float' },
    { value: 'astro_rms', label: 'ASTRO_RMS', type: 'float' },
    { value: 'ellip', label: 'ELLIP', type: 'float' },
    { value: 'elon', label: 'ELON', type: 'float' },
    { value: 'skysig', label: 'SKYSIG', type: 'float' },
    { value: 'skyval', label: 'SKYVAL', type: 'float' },
  ],
  diff: [
    { value: 'seeing', label: 'SEEING', type: 'float' },
    { value: 'zp', label: 'ZP', type: 'float' },
    { value: 'ul5', label: 'UL5', type: 'float' },
    { value: 'astro_rms', label: 'ASTRO_RMS', type: 'float' },
    { value: 'ellip', label: 'ELLIP', type: 'float' },
    { value: 'elon', label: 'ELON', type: 'float' },
    { value: 'skysig', label: 'SKYSIG', type: 'float' },
    { value: 'skyval', label: 'SKYVAL', type: 'float' },
  ]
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
