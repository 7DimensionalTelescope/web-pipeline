/**
 * The Stale tab: what the hourly stale-product sweep found.
 *
 * The page follows the operator's questions in order: is the picture current
 * (the last sweep, a running one, a manual refresh, and in one clause the
 * masterframe plans, unit by unit when one needs a look), how many products
 * are stale and why, and which configs must be rerun. Everything comes from the sweep service's stored snapshot;
 * nothing here writes to the queue.
 *
 * Only /stale/status is polled. The summary and the table are fetched again
 * when the snapshot's sweep id changes or a filter changes; the summary is
 * fetched here because the summary section and the table's filters both use it.
 */

import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import CircularProgress from '@mui/material/CircularProgress';
import { baseurl, REFRESH_INTERVALS } from '../config';
import { usePolling } from '../hooks/usePolling';
import { useSession } from '../session';
import StaleStatus from './StaleStatus';
import StaleSummary from './StaleSummary';
import StaleTable from './StaleTable';
import { formatCount, orderReasons } from './staleFormat';
import '../styles/PipelineTable.css';
import '../styles/Queue.css';
import '../styles/Stale.css';

function filterOptions(status, summary) {
  const counts = status.counts || {};
  return {
    reasons: orderReasons(Object.keys(counts.by_reason || {})),
    imageTypes: [...new Set((counts.by_type || []).map((t) => t.image_type))].sort(),
    units: (status.plan?.units || []).map((u) => u.unit),
    configTypes: (summary?.by_config_type || [])
      .filter((t) => t.config_type)
      .map((t) => ({ value: t.config_type, label: `${t.config_type} (${formatCount(t.n)} products)` })),
  };
}

const Stale = () => {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [filters, setFilters] = useState({});
  const [page, setPage] = useState(0);
  const [summary, setSummary] = useState(null);
  const [summaryError, setSummaryError] = useState(null);
  const { sessionEnded } = useSession();

  const fetchStatus = useCallback(async () => {
    try {
      const response = await axios.get(baseurl + '/stale/status');
      setStatus(response.data);
      setError(null);
    } catch (err) {
      console.error('Error fetching stale status:', err);
      if (err.response?.status === 401) {
        sessionEnded();
      } else {
        setError('Failed to load the status of the stale-product sweep.');
      }
    }
  }, [sessionEnded]);

  const { refresh } = usePolling(fetchStatus, REFRESH_INTERVALS.staleStatus);

  const sweepId = status?.snapshot?.sweep?.id ?? null;

  useEffect(() => {
    if (sweepId == null) return undefined;
    let current = true;
    axios.get(`${baseurl}/stale/summary`)
      .then((r) => { if (current) { setSummary(r.data); setSummaryError(null); } })
      .catch((err) => {
        console.error('Error fetching stale summary:', err);
        if (err.response?.status === 401) sessionEnded();
        else if (current) setSummaryError('Failed to load the summary of stale products.');
      });
    return () => { current = false; };
  }, [sweepId, sessionEnded]);

  const handleFilter = useCallback((patch) => {
    setFilters((prev) => ({ ...prev, ...patch }));
    setPage(0);
  }, []);

  // The summary sits far above the table: show the table the click changed.
  const handleSummaryFilter = useCallback((patch) => {
    handleFilter(patch);
    document.getElementById('stale-table')?.scrollIntoView({ behavior: 'smooth' });
  }, [handleFilter]);

  const handleClear = useCallback(() => {
    setFilters({});
    setPage(0);
  }, []);

  if (!status) {
    return (
      <div className="pipeline-container">
        {error ? (
          <div className="error-box"><p>{error}</p></div>
        ) : (
          <div className="loading-box">
            <CircularProgress />
            <p>Loading the stale-product sweep...</p>
          </div>
        )}
      </div>
    );
  }

  if (!status.configured) {
    return (
      <div className="pipeline-container">
        <p className="stale-status-text">
          The stale-product sweep is not set up on this server, so there is nothing to show here.
        </p>
      </div>
    );
  }

  const counts = status.counts || { total: 0 };

  return (
    <div className="pipeline-container stale-page">
      {error && <div className="error-box"><p>{error}</p></div>}
      <StaleStatus status={status} onRequested={refresh} />
      {status.snapshot && (
        <>
          <StaleSummary counts={counts} summary={summary} error={summaryError} onFilter={handleSummaryFilter} />
          {counts.total > 0 && (
            <StaleTable
              sweepId={sweepId}
              filters={filters}
              page={page}
              options={filterOptions(status, summary)}
              onFilter={handleFilter}
              onClear={handleClear}
              onPage={setPage}
            />
          )}
        </>
      )}
    </div>
  );
};

export default Stale;
