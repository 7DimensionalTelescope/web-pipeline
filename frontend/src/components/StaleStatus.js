import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import RefreshIcon from '@mui/icons-material/Refresh';
import { baseurl } from '../config';
import PasswordForm from './PasswordForm';
import StalePlan, { planOutcome } from './StalePlan';
import { formatDuration, formatUtc, formatWait, OLD_SNAPSHOT_SECONDS, secondsSince } from './staleFormat';

const TRIGGER_TEXT = { schedule: 'on schedule', request: 'on request' };

function sweepText(sweep) {
  const trigger = TRIGGER_TEXT[sweep.trigger] || sweep.trigger;
  const dry = sweep.dry_run ? ' (dry run)' : '';
  return `${trigger}${dry}`;
}

/** A timestamp that does not break across lines. */
function When({ iso }) {
  return <span className="stale-nowrap">{formatUtc(iso)}</span>;
}

/** Which sweep the figures below come from, and how old they are. */
function Figures({ snapshot }) {
  if (!snapshot) return null;
  const { sweep, age_seconds: age } = snapshot;
  return <> The figures below are from the sweep that ended <When iso={sweep.ended_at} /> ({formatDuration(age)} ago).</>;
}

/** One sentence on the last sweep, or the one running now. */
function StatusSentence({ status, plan }) {
  const sweep = status.snapshot?.sweep;
  const run = status.run || {};
  if (status.state === 'running') {
    const since = run.started_at
      ? <> since <When iso={run.started_at} /> ({formatDuration(secondsSince(run.started_at))} ago)</>
      : null;
    return (
      <p className="stale-status-text">
        <span className="stale-badge stale-badge-running">Running</span>
        A sweep has been running{since}.<Figures snapshot={status.snapshot} />{plan}
      </p>
    );
  }
  if (status.state === 'interrupted') {
    return (
      <p className="stale-status-text">
        <span className="stale-badge stale-badge-warn">Interrupted</span>
        The last sweep was interrupted (started <When iso={run.started_at} />).<Figures snapshot={status.snapshot} />{plan}
      </p>
    );
  }
  if (status.status === 'failed') {
    const when = run.ended_at ? <> at <When iso={run.ended_at} /></> : null;
    return (
      <p className="stale-status-text">
        <span className="stale-badge stale-badge-failed">Failed</span>
        The last sweep failed{when}: {run.message || 'no message'}.<Figures snapshot={status.snapshot} />{plan}
      </p>
    );
  }
  if (!sweep) {
    return <p className="stale-status-text">No sweep has finished yet.</p>;
  }
  const age = status.snapshot.age_seconds;
  if (age > OLD_SNAPSHOT_SECONDS) {
    return (
      <p className="stale-status-text">
        <span className="stale-badge stale-badge-warn">Old</span>
        No sweep has finished for {formatDuration(age)}; the hourly service may be stopped.
        {' '}The last one ended <When iso={sweep.ended_at} />, {sweepText(sweep)}.{plan}
      </p>
    );
  }
  return (
    <p className="stale-status-text">
      <span className="stale-badge stale-badge-ok">OK</span>
      The last sweep ended <When iso={sweep.ended_at} /> ({formatDuration(age)} ago),
      {' '}{sweepText(sweep)}.{plan}
    </p>
  );
}

/** A sweep that ended ok can still name units whose plan refresh raised. */
function unitErrors(status) {
  const run = status.run || {};
  return status.state !== 'running' && run.status === 'ok' && run.message ? run.message : null;
}

function disabledReason(status) {
  if (status.state === 'running') return 'A sweep is running.';
  if (status.request_pending) return 'A sweep has been requested; it starts within a few minutes.';
  if (!status.can_request) {
    return `The last sweep is too recent; a new one can be asked for in ${formatWait(status.retry_after)}.`;
  }
  return null;
}

const REFUSALS = {
  409: 'A sweep is already running or requested.',
  429: 'The last sweep is too recent; try again later.',
  503: 'The sweep service is not set up on this server.',
};

function refusal(response) {
  const wait = response?.data?.retry_after;
  if (response?.status === 429 && typeof wait === 'number') {
    return `The last sweep is too recent; try again in ${formatWait(wait)}.`;
  }
  return REFUSALS[response?.status];
}

/** Status line and the "Refresh now" request to the sweep service. */
function StaleStatus({ status, onRequested }) {
  const [isUnlocked, setIsUnlocked] = useState(false);
  const [isPasswordFormOpen, setIsPasswordFormOpen] = useState(false);
  const [notice, setNotice] = useState(null);
  const [planShown, setPlanShown] = useState(null);

  // A notice answers one click; once the status changes, the status line says the rest.
  const { state, request_pending: pending, can_request: allowed } = status;
  const sweepId = status.snapshot?.sweep?.id;
  useEffect(() => {
    setNotice(null);
  }, [state, pending, allowed, sweepId]);

  // The grid opens by itself when a plan needs a look; an operator's own choice holds until the next snapshot.
  useEffect(() => {
    setPlanShown(null);
  }, [sweepId]);

  const requestSweep = useCallback(async () => {
    try {
      await axios.post(`${baseurl}/stale/refresh`, null, { withCredentials: true });
      onRequested();
    } catch (err) {
      const code = err.response?.status;
      if (code === 401) {
        setIsUnlocked(false);
        setNotice('Your session has expired. Press "Refresh now" again to enter the password.');
      } else {
        setNotice(refusal(err.response) || `The request failed: ${err.response?.data?.error || err.message}`);
      }
      onRequested();
    }
  }, [onRequested]);

  const handleRefreshClick = useCallback(() => {
    setNotice(null);
    if (isUnlocked) {
      requestSweep();
    } else {
      setIsPasswordFormOpen(true);
    }
  }, [isUnlocked, requestSweep]);

  const handlePasswordSubmit = useCallback(() => {
    setIsPasswordFormOpen(false);
    setIsUnlocked(true); // PasswordForm only calls this after a 200 from the server
    requestSweep();
  }, [requestSweep]);

  const reason = disabledReason(status);
  const errors = unitErrors(status);
  const dryRun = Boolean(status.snapshot?.sweep?.dry_run);
  const outcome = status.snapshot ? planOutcome(status.plan, dryRun) : null;
  const planOpen = planShown ?? outcome?.open;
  const planClause = outcome && (
    <>
      {' '}{outcome.clause}
      {status.plan?.units?.length > 0 && (
        <button
          type="button"
          className="stale-plan-toggle"
          aria-expanded={Boolean(planOpen)}
          onClick={() => setPlanShown(!planOpen)}
        >
          {planOpen ? 'Hide units' : 'Show units'}
        </button>
      )}
    </>
  );

  return (
    <section className="stale-section stale-status" aria-label="Sweep status">
      <StatusSentence status={status} plan={planClause} />
      <div className="stale-refresh">
        <button
          type="button"
          className="stale-refresh-btn"
          onClick={handleRefreshClick}
          disabled={Boolean(reason)}
          aria-describedby={reason ? 'stale-refresh-reason' : undefined}
        >
          <RefreshIcon fontSize="small" /> Refresh now
        </button>
        {reason && <span id="stale-refresh-reason" className="stale-muted">{reason}</span>}
      </div>
      {planOpen && <StalePlan plan={status.plan} dryRun={dryRun} />}
      {errors && (
        <p className="stale-warning">Some units could not be refreshed: {errors}. Their cells above give the full text.</p>
      )}
      {notice && <p className="stale-notice" role="status">{notice}</p>}
      <PasswordForm
        open={isPasswordFormOpen}
        onPasswordSubmit={handlePasswordSubmit}
        onCancel={() => setIsPasswordFormOpen(false)}
        title="Request a sweep"
        description="Please enter the password to ask the sweep service for a new sweep."
      />
    </section>
  );
}

export default StaleStatus;
