import React from 'react';
import { formatShortUtc } from './staleFormat';

const DRY_RUN_MESSAGE = 'dry run: nothing written';

// refresh_plan's own messages start in lower case; a raised one is "<ErrorType>: <text>".
const ERROR_MESSAGE = /^[A-Z]\w*: /;

/** The plan outcome of the last sweep in one clause, and whether the unit grid opens by itself. */
export function planOutcome(plan, dryRun) {
  const units = plan?.units || [];
  if (units.length === 0) return { clause: 'Masterframe plans: none in this snapshot.', open: false };
  const { n_stale: nStale, n_units: nUnits } = plan;
  let count = nStale ? `${nStale} of ${nUnits}` : `all ${nUnits} current`;
  if (nStale) count += dryRun ? ' stale' : ' still stale after the sweep';
  if (dryRun) count += '; the sweep was a dry run, so they were checked, not refreshed';
  const ended = units.filter((u) => u.last_refresh && u.last_refresh.message !== 'refreshed');
  const failed = ended.filter((u) => ERROR_MESSAGE.test(u.last_refresh.message));
  const idle = ended.filter((u) => !failed.includes(u) && !(dryRun && u.last_refresh.message === DRY_RUN_MESSAGE));
  const parts = [count, ...failed.map((u) => `${u.unit} refresh failed: ${u.last_refresh.message}`)];
  if (idle.length) parts.push(`the last refresh of ${idle.map((u) => u.unit).join(', ')} wrote nothing`);
  return { clause: `Masterframe plans: ${parts.join('; ')}.`, open: nStale > 0 || ended.length > 0 };
}

/** One cell per unit: is its masterframe plan current, and how did its last refresh end. */
function PlanCell({ unit, dryRun }) {
  const message = unit.last_refresh?.message;
  const shown = message && message !== 'refreshed' && !(dryRun && message === DRY_RUN_MESSAGE);
  const failed = shown && ERROR_MESSAGE.test(message);
  return (
    <li className={`stale-plan-cell ${failed ? 'is-error' : unit.stale ? 'is-stale' : ''}`}>
      <div className="stale-plan-head">
        <span className="stale-plan-unit">{unit.unit}</span>
        <span className={`stale-badge ${unit.stale ? 'stale-badge-warn' : 'stale-badge-ok'}`}>
          {unit.stale ? 'Stale' : 'Current'}
        </span>
      </div>
      <div className="stale-muted">
        {unit.refreshed_at ? `Refreshed ${formatShortUtc(unit.refreshed_at)}` : 'Never refreshed'}
      </div>
      {failed && <div className="stale-plan-message stale-plan-error">Refresh failed: {message}</div>}
      {shown && !failed && <div className="stale-plan-message">Last refresh: {message}</div>}
    </li>
  );
}

/** The per-unit grid, as detail of the sweep's status line. */
function StalePlan({ plan, dryRun }) {
  return (
    <>
      <ul className="stale-plan-grid" aria-label="Masterframe plans by unit">
        {plan.units.map((u) => <PlanCell key={u.unit} unit={u} dryRun={dryRun} />)}
      </ul>
      <p className="stale-muted stale-plan-note">Refresh times in UTC.</p>
    </>
  );
}

export default StalePlan;
