import React, { useEffect, useState } from 'react';
import axios from 'axios';
import { baseurl } from '../config';
import { useSession } from '../session';
import { formatCount, formatSources, NO_SOURCE, orderReasons, SOURCE_TOKENS } from './staleFormat';

export const ROWS_PER_PAGE = 50;

// The server's cap on configs.txt (MAX_TXT_LINES in backend/app/blueprints/stale.py).
const MAX_CONFIG_NAMES = 5000;

const VIEWS = [
  { key: 'configs', label: 'By config', hint: 'what to rerun' },
  { key: 'products', label: 'By image', hint: 'every stale product' },
];

function spanned(n, one, many) {
  return n > 1 ? `${formatCount(n)} ${many}` : one;
}

function reasonsText(reasons) {
  const keys = orderReasons(Object.keys(reasons || {}));
  return keys.length > 1 ? keys.map((k) => `${k} ${formatCount(reasons[k])}`).join(', ') : keys.join('');
}

// A config can hold products of several objects, filters, nights and types.
const CONFIG_COLUMNS = [
  { key: 'science_config', label: 'Config', mono: true, sortable: true },
  { key: 'object', label: 'Object', sortable: true, render: (r) => spanned(r.n_objects, r.object, 'objects') },
  { key: 'filter', label: 'Filter', sortable: true, render: (r) => spanned(r.n_filters, r.filter, 'filters') },
  {
    key: 'nightdate',
    label: 'Night',
    nowrap: true,
    sortable: true,
    render: (r) => (r.n_nights > 1 ? `${r.nightdate} \u2013 ${r.nightdate_last}` : (r.nightdate ?? '\u2014')),
  },
  { key: 'config_type', label: 'Config type', sortable: true, render: (r) => (r.config_types || [r.config_type]).join(', ') },
  { key: 'n', label: 'Stale products', sortable: true, render: (r) => formatCount(r.n) },
  { key: 'reasons', label: 'Reasons', render: (r) => reasonsText(r.reasons) },
  { key: 'sources', label: 'Re-made sources', render: (r) => formatSources(r.sources) },
];

// The by-image columns an operator reads; others the snapshot has stay in the API.
const PRODUCT_COLUMNS = [
  { key: 'image_name', label: 'Image', mono: true, wrap: true },
  { key: 'image_type', label: 'Image type' },
  { key: 'object', label: 'Object', nowrap: true },
  { key: 'filter', label: 'Filter', nowrap: true },
  { key: 'unit', label: 'Unit', nowrap: true },
  { key: 'nightdate', label: 'Night', nowrap: true, render: (r) => r.nightdate ?? '\u2014' },
  { key: 'reason', label: 'Reason' },
  { key: 'sources', label: 'Re-made sources', render: (r) => formatSources(r.sources) },
  { key: 'science_config', label: 'Config', mono: true, render: (r) => r.science_config ?? '\u2014' },
];

const DEFAULT_SORT = { configs: { key: 'n', order: 'desc' }, products: { key: 'id', order: 'asc' } };

function productColumns(columns) {
  return PRODUCT_COLUMNS.filter((c) => columns.includes(c.key)).map((c) => ({ ...c, sortable: true }));
}

/** The query of the current selection: filters only, empty ones left out ('sources' empty is the set of none). */
export function filterParams(filters) {
  const p = {};
  Object.entries(filters).forEach(([k, v]) => {
    if (v || (k === 'sources' && v === '')) p[k] = v;
  });
  return p;
}

function SelectFilter({ label, name, value, options, onFilter }) {
  return (
    <label className="stale-filter">
      <span className="stale-filter-label">{label}</span>
      <select value={value || ''} onChange={(e) => onFilter({ [name]: e.target.value })}>
        <option value="">All</option>
        {options.map((o) => {
          const { value: v, label: text } = typeof o === 'string' ? { value: o, label: o } : o;
          return <option key={v} value={v}>{text}</option>;
        })}
      </select>
    </label>
  );
}

/** Text that applies on Enter or when the field loses focus, not on every key. */
function TextFilter({ label, name, value, placeholder, onFilter }) {
  const [draft, setDraft] = useState(value || '');
  const commit = () => {
    if (draft.trim() !== (value || '')) onFilter({ [name]: draft.trim() });
  };
  return (
    <label className="stale-filter">
      <span className="stale-filter-label">{label}</span>
      <input
        type="text"
        value={draft}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
      />
    </label>
  );
}

function DateFilter({ label, name, value, onFilter }) {
  return (
    <label className="stale-filter">
      <span className="stale-filter-label">{label}</span>
      <input type="date" value={value || ''} onChange={(e) => onFilter({ [name]: e.target.value })} />
    </label>
  );
}

function Filters({ filters, options, onFilter, onClear }) {
  return (
    <div className="stale-filters">
      <SelectFilter label="Reason" name="reason" value={filters.reason} options={options.reasons} onFilter={onFilter} />
      <SelectFilter label="Image type" name="image_type" value={filters.image_type} options={options.imageTypes} onFilter={onFilter} />
      <SelectFilter label="Unit" name="unit" value={filters.unit} options={options.units} onFilter={onFilter} />
      <SelectFilter
        label="Config type" name="config_type" value={filters.config_type} options={options.configTypes} onFilter={onFilter}
      />
      <SelectFilter label="Re-made source" name="source" value={filters.source} options={SOURCE_TOKENS} onFilter={onFilter} />
      <TextFilter
        key={`filter:${filters.filter || ''}`}
        label="Filter" name="filter" value={filters.filter} placeholder="m625" onFilter={onFilter}
      />
      <TextFilter
        key={`object:${filters.object || ''}`}
        label="Object" name="object" value={filters.object} placeholder="T01234 or T012*" onFilter={onFilter}
      />
      <div className="stale-filter-pair">
        <DateFilter label="Night from" name="nightdate_from" value={filters.nightdate_from} onFilter={onFilter} />
        <DateFilter label="Night to" name="nightdate_to" value={filters.nightdate_to} onFilter={onFilter} />
      </div>
      {filters.sources != null && (
        <span className="stale-filter-chip">
          {filters.sources ? `Re-made sources exactly: ${formatSources(filters.sources)}` : `With ${NO_SOURCE}`}
          <button type="button" aria-label="Remove this filter" onClick={() => onFilter({ sources: undefined })}>&times;</button>
        </span>
      )}
      {Object.keys(filterParams(filters)).length > 0 && (
        <button type="button" className="queue-pager-btn stale-clear" onClick={onClear}>Clear filters</button>
      )}
    </div>
  );
}

function Pager({ page, total, onPage }) {
  const pageCount = Math.max(1, Math.ceil(total / ROWS_PER_PAGE));
  const first = total === 0 ? 0 : page * ROWS_PER_PAGE + 1;
  const last = Math.min((page + 1) * ROWS_PER_PAGE, total);
  return (
    <nav className="queue-pager" aria-label="Stale table pages">
      <button type="button" className="queue-pager-btn" onClick={() => onPage(0)} disabled={page === 0}>&laquo; First</button>
      <button type="button" className="queue-pager-btn" onClick={() => onPage(page - 1)} disabled={page === 0}>&lsaquo; Prev</button>
      <span className="queue-pager-status" aria-live="polite">
        {formatCount(first)}&ndash;{formatCount(last)} of <strong>{formatCount(total)}</strong>
        {' · page '}{formatCount(page + 1)} / {formatCount(pageCount)}
      </span>
      <button type="button" className="queue-pager-btn" onClick={() => onPage(page + 1)} disabled={page >= pageCount - 1}>Next &rsaquo;</button>
      <button type="button" className="queue-pager-btn" onClick={() => onPage(pageCount - 1)} disabled={page >= pageCount - 1}>Last &raquo;</button>
    </nav>
  );
}

function SortHeader({ column, sort, onSort }) {
  if (!column.sortable) return <th>{column.label}</th>;
  // A no-break space keeps the arrow on its label's last line.
  const icon = sort.key !== column.key ? '\u00a0\u2195' : sort.order === 'desc' ? '\u00a0\u2193' : '\u00a0\u2191';
  return (
    <th className="sortable-header" onClick={() => onSort(column.key)}>
      {column.label}<span className="sort-icon">{icon}</span>
    </th>
  );
}

// A long image name may break anywhere rather than push the table past its card.
function cellClass(column) {
  if (column.mono) return column.wrap ? 'stale-mono stale-wrap' : 'stale-mono';
  return column.nowrap ? 'stale-nowrap' : undefined;
}

function Rows({ columns, rows, sort, onSort }) {
  return (
    <div className="table-wrapper">
      <table className="pipeline-table stale-table">
        <thead>
          <tr>{columns.map((c) => <SortHeader key={c.key} column={c} sort={sort} onSort={onSort} />)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.id ?? r.science_config ?? i} className="pipeline-row">
              {columns.map((c) => (
                <td key={c.key} className={cellClass(c)}>
                  {c.render ? c.render(r) : (r[c.key] ?? '')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The stale products of the latest snapshot, by config (what to rerun) or by image. */
function StaleTable({ sweepId, filters, page, options, onFilter, onClear, onPage }) {
  const [view, setView] = useState('configs');
  const [chosenSort, setChosenSort] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const { sessionEnded } = useSession();

  const paramsKey = JSON.stringify(filterParams(filters));
  const sort = chosenSort || DEFAULT_SORT[view];

  useEffect(() => {
    let current = true;
    const params = { ...JSON.parse(paramsKey), limit: ROWS_PER_PAGE, offset: page * ROWS_PER_PAGE };
    if (chosenSort) Object.assign(params, { sort: chosenSort.key, order: chosenSort.order });
    axios.get(`${baseurl}/stale/${view}`, { params })
      .then((r) => { if (current) { setResult({ view, ...r.data }); setError(null); } })
      .catch((err) => {
        console.error('Error fetching stale table:', err);
        if (err.response?.status === 401) sessionEnded();
        else if (current) setError(err.response?.data?.error || 'Failed to load the table of stale products.');
      });
    return () => { current = false; };
  }, [view, paramsKey, page, sweepId, chosenSort, sessionEnded]);

  const switchView = (key) => {
    setView(key);
    setChosenSort(null);
    onPage(0);
  };

  const handleSort = (key) => {
    setChosenSort(sort.key === key ? { key, order: sort.order === 'asc' ? 'desc' : 'asc' } : { key, order: 'asc' });
    onPage(0);
  };

  const shown = result && result.view === view ? result : null;
  const columns = view === 'configs' ? CONFIG_COLUMNS : productColumns(shown?.columns || []);
  const namesHref = `${baseurl}/stale/configs.txt?${new URLSearchParams(JSON.parse(paramsKey))}`;
  const nConfigs = shown ? (view === 'configs' ? shown.total : shown.n_configs) : null;
  let namesNote = '';
  if (nConfigs > MAX_CONFIG_NAMES) {
    namesNote = `, the first ${formatCount(MAX_CONFIG_NAMES)} of ${formatCount(nConfigs)}; narrow the filters to get the rest`;
  } else if (view === 'products' && nConfigs != null) {
    namesNote = `, ${formatCount(nConfigs)} config${nConfigs === 1 ? '' : 's'}`;
  }
  const filtered = Object.keys(JSON.parse(paramsKey)).length > 0;

  return (
    <section id="stale-table" className="stale-section" aria-labelledby="stale-table-title">
      <div className="stale-table-head">
        <h2 id="stale-table-title" className="stale-title">
          Stale products, table
          {shown && (
            <span className="stale-title-note">
              {` ${formatCount(shown.total)} ${view === 'configs' ? 'configs to rerun' : 'products'}`}
            </span>
          )}
        </h2>
        <div className="stale-switch" role="group" aria-label="Rows">
          {VIEWS.map((v) => (
            <button
              key={v.key}
              type="button"
              className={`stale-switch-btn ${view === v.key ? 'active' : ''}`}
              aria-pressed={view === v.key}
              title={v.hint}
              onClick={() => switchView(v.key)}
            >
              {v.label}
            </button>
          ))}
        </div>
        <a className="stale-names-link" href={namesHref} target="_blank" rel="noopener noreferrer">
          Config names of this selection (text{namesNote})
        </a>
      </div>
      <Filters filters={filters} options={options} onFilter={onFilter} onClear={onClear} />
      {view === 'configs' && filters.config_type && (
        <p className="stale-muted">
          Each config counts only its {filters.config_type} products here; a rerun of the config covers all of them.
        </p>
      )}
      {error ? (
        <div className="error-box"><p>{error}</p></div>
      ) : !shown ? (
        <p className="stale-muted">Loading&hellip;</p>
      ) : shown.total === 0 && !shown.no_config ? (
        <p className="stale-muted">
          {filtered ? 'No stale products match these filters.' : 'No stale products in this snapshot.'}
        </p>
      ) : (
        <>
          {shown.total > 0 && (
            <>
              <Rows columns={columns} rows={shown.rows || []} sort={sort} onSort={handleSort} />
              <Pager page={page} total={shown.total} onPage={onPage} />
            </>
          )}
          {view === 'configs' && shown.no_config > 0 && (
            <p className="stale-muted">
              {formatCount(shown.no_config)} stale products have no config to rerun from and are not in this list;
              {' '}see <button type="button" className="stale-count-link" onClick={() => switchView('products')}>By image</button>.
            </p>
          )}
        </>
      )}
    </section>
  );
}

export default StaleTable;
