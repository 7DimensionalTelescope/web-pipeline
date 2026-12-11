import React from 'react';
import { CountBars, pivotByReason, singleSeries, TrendLines } from './StaleCharts';
import { formatCount, NEUTRAL_COLOR, NO_SOURCE, orderReasons, REASON_HELP, reasonColor } from './staleFormat';

const MONTH = /^\d{4}-\d{2}$/;

function monthRange(month) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { nightdate_from: `${month}-01`, nightdate_to: `${month}-${String(last).padStart(2, '0')}` };
}

function totalsBy(rows, key) {
  const totals = new Map();
  rows.forEach((r) => totals.set(r[key], (totals.get(r[key]) || 0) + r.n));
  return totals;
}

/** reason -> its count at the last kept sweep minus the one before (null key: the total); null with one sweep. */
export function changeSincePrevious(trend) {
  const ids = [...new Set(trend.map((t) => t.sweep_id))].sort((a, b) => a - b);
  if (ids.length < 2) return null;
  const [prev, last] = ids.slice(-2);
  const change = new Map();
  trend.forEach((t) => {
    const sign = t.sweep_id === last ? 1 : t.sweep_id === prev ? -1 : 0;
    [t.reason, null].forEach((key) => change.set(key, (change.get(key) || 0) + sign * t.n));
  });
  return change;
}

function ChangeLine({ change, reason }) {
  if (!change) return null;
  const d = change.get(reason) || 0;
  const text = d === 0 ? 'no change' : `${d > 0 ? '+' : '\u2212'}${formatCount(Math.abs(d))}`;
  return <div className="stale-muted">{text} since the previous sweep</div>;
}

function Tiles({ counts, configs, trend }) {
  const byReason = counts.by_reason || {};
  const change = trend ? changeSincePrevious(trend) : null;
  return (
    <div className="summary-box">
      <div className="summary-item">
        <div className="summary-label">Stale products</div>
        <div className="summary-value">{formatCount(counts.total)}</div>
        <ChangeLine change={change} reason={null} />
      </div>
      {orderReasons(Object.keys(byReason)).map((reason) => (
        <div className="summary-item" key={reason}>
          <div className="summary-label">
            <span className="stale-swatch" style={{ background: reasonColor(reason) }} />
            {reason}
          </div>
          <div className="summary-value">{formatCount(byReason[reason])}</div>
          {REASON_HELP[reason] && <div className="stale-muted">{REASON_HELP[reason]}</div>}
          <ChangeLine change={change} reason={reason} />
        </div>
      ))}
      {configs && counts.total > 0 && (
        <div className="summary-item">
          <div className="summary-label">Configs to rerun</div>
          <div className="summary-value"><a className="stale-tile-link" href="#stale-table">{formatCount(configs.n)}</a></div>
          <div className="stale-muted">{formatCount(configs.products)} products; list below</div>
        </div>
      )}
    </div>
  );
}

function ChartCard({ title, note, children }) {
  return (
    <figure className="stale-card">
      <figcaption className="stale-card-title">
        {title}
        {note && <span className="stale-muted"> {note}</span>}
      </figcaption>
      {children}
    </figure>
  );
}

function CountLink({ n, onClick }) {
  if (!n) return <span className="stale-muted">&mdash;</span>;
  return <button type="button" className="stale-count-link" onClick={onClick}>{formatCount(n)}</button>;
}

/** Image type by reason: classes of very different size, so counts, not bars. */
function ImageTypeTable({ byType, onFilter }) {
  const totals = totalsBy(byType, 'image_type');
  const types = [...totals.keys()].sort((a, b) => totals.get(b) - totals.get(a));
  const reasons = orderReasons([...new Set(byType.map((r) => r.reason))]);
  const n = (type, reason) => byType.find((r) => r.image_type === type && r.reason === reason)?.n || 0;
  return (
    <ChartCard title="Image type">
      <table className="stale-crosstab">
        <thead>
          <tr>
            <th scope="col">Image type</th>
            {reasons.map((reason) => (
              <th scope="col" key={reason}>
                <span className="stale-swatch" style={{ background: reasonColor(reason) }} />
                {reason}
              </th>
            ))}
            <th scope="col">Total</th>
          </tr>
        </thead>
        <tbody>
          {types.map((type) => (
            <tr key={type}>
              <th scope="row">{type}</th>
              {reasons.map((reason) => (
                <td key={reason}>
                  <CountLink n={n(type, reason)} onClick={() => onFilter({ image_type: type, reason })} />
                </td>
              ))}
              <td><CountLink n={totals.get(type)} onClick={() => onFilter({ image_type: type, reason: '' })} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </ChartCard>
  );
}

function SourcesChart({ bySources, onFilter }) {
  // A product with no re-made source is not a cause: it gets a line, not the bar that would set the scale.
  const none = bySources.find((s) => !s.sources)?.n;
  const sets = bySources.filter((s) => s.sources);
  const labels = sets.map((s) => s.sources.split(',').join(', '));
  // 'other' folds the smaller sets together: it sets no filter.
  const keys = sets.map((s) => (s.sources === 'other' ? null : s.sources));
  return (
    <ChartCard title="What was re-made above them" note="(each exact set of sources, largest first)">
      <CountBars
        horizontal
        data={singleSeries(labels, sets.map((s) => s.n), 'stale products', NEUTRAL_COLOR)}
        keys={keys}
        onPick={(sources) => onFilter({ sources })}
        label="Stale products by the set of re-made sources"
      />
      {none > 0 && (
        <p className="stale-muted">
          <CountLink n={none} onClick={() => onFilter({ sources: '' })} />
          {` products have ${NO_SOURCE} (${REASON_HELP.remade}, or orphaned).`}
        </p>
      )}
    </ChartCard>
  );
}

function UnitChart({ byUnit, onFilter }) {
  const units = [...new Set(byUnit.map((r) => r.unit))].sort((a, b) => (a == null) - (b == null) || String(a).localeCompare(String(b)));
  const data = pivotByReason(byUnit, 'unit', units);
  return (
    <ChartCard title="Unit">
      <CountBars
        data={{ ...data, labels: units.map((u) => (u == null ? 'no unit' : u.replace(/^7DT/, ''))) }}
        keys={units}
        onPick={(unit) => onFilter({ unit })}
        label="Stale products by unit and reason"
        categoryTitle="7DT unit"
      />
    </ChartCard>
  );
}

function MonthChart({ byMonth, onFilter }) {
  const months = [...new Set(byMonth.map((r) => r.month))].sort((a, b) => {
    const am = MONTH.test(a || '');
    const bm = MONTH.test(b || '');
    return am === bm ? String(a).localeCompare(String(b)) : am ? -1 : 1;
  });
  const data = pivotByReason(byMonth, 'month', months);
  return (
    <ChartCard title="Month of the night" note="(multi-epoch coadds have no night, so their bar sets no filter)">
      <CountBars
        data={{ ...data, labels: months.map((m) => m ?? 'multi-epoch') }}
        keys={months.map((m) => (MONTH.test(m || '') ? m : null))}
        onPick={(month) => onFilter(monthRange(month))}
        label="Stale products by month of the night and reason"
      />
    </ChartCard>
  );
}

function sweepCount(trend) {
  return new Set(trend.map((t) => t.sweep_id)).size;
}

/** One panel per reason, each on its own scale, so that a change of a few percent shows. */
function TrendCard({ trend }) {
  const reasons = orderReasons([...new Set(trend.map((t) => t.reason).filter(Boolean))]);
  const drawn = sweepCount(trend) > 1;
  return (
    <ChartCard title="Stale products at each sweep" note={drawn ? '(one panel per reason, each on its own scale)' : null}>
      {!drawn ? (
        <p className="stale-muted">Only one sweep is kept so far; the trend appears after the next one.</p>
      ) : (
        <div className="stale-trend-grid">
          {reasons.map((reason) => (
            <div key={reason}>
              <div className="stale-trend-title">
                <span className="stale-swatch" style={{ background: reasonColor(reason) }} />
                {reason}
              </div>
              <TrendLines trend={trend} reason={reason} label={`Stale ${reason} products at each sweep`} />
            </div>
          ))}
        </div>
      )}
    </ChartCard>
  );
}

/** Totals, then one chart per question: what kind, re-made from what, where, when, and over time. */
function StaleSummary({ counts, summary, error, onFilter }) {
  if (counts.total === 0) {
    const trend = summary?.trend || [];
    return (
      <section className="stale-section" aria-labelledby="stale-summary-title">
        <h2 id="stale-summary-title" className="stale-title">Stale products</h2>
        <p className="stale-status-text stale-zero">No stale products: no config needs a rerun.</p>
        {sweepCount(trend) > 1 && <TrendCard trend={trend} />}
      </section>
    );
  }
  return (
    <section className="stale-section" aria-labelledby="stale-summary-title">
      <h2 id="stale-summary-title" className="stale-title">Stale products</h2>
      <Tiles counts={counts} configs={summary?.configs} trend={summary?.trend} />
      <p className="stale-muted">
        Click a bar or a count to filter the table below. The charts count the whole snapshot; a click adds to
        the filters already set.
      </p>
      {error && <div className="error-box"><p>{error}</p></div>}
      <div className="stale-chart-grid">
        <ImageTypeTable byType={counts.by_type || []} onFilter={onFilter} />
        {summary && <UnitChart byUnit={summary.by_unit || []} onFilter={onFilter} />}
      </div>
      {summary && (
        <>
          <SourcesChart bySources={summary.by_sources || []} onFilter={onFilter} />
          <MonthChart byMonth={summary.by_month || []} onFilter={onFilter} />
          <TrendCard trend={summary.trend || []} />
        </>
      )}
      {!summary && !error && <p className="stale-muted">Loading the summary&hellip;</p>}
    </section>
  );
}

export default StaleSummary;
