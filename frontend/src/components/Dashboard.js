import React, { useCallback, useMemo, useState } from "react";
import axios from "axios";
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import RefreshIcon from '@mui/icons-material/Refresh';
import { baseurl, REFRESH_INTERVALS } from '../config';
import { usePolling } from '../hooks/usePolling';
import StatusHistory from './StatusHistory';
import '../styles/Dashboard.css';

// Defined at module scope. These used to be declared inside Dashboard, which
// gave them a new identity on every poll and forced React to unmount and
// remount the whole subtree (including all ~128 core blocks) several times a
// minute.
const StatusBar = React.memo(function StatusBar({ label, value, max = 100, unit = '%', color = '#007BFF' }) {
  const pct = Math.max(0, Math.min(100, (value / max) * 100));
  return (
    <div className="status-indicator">
      <span className="default-label">{label}</span>
      <div className="status-bar">
        <span className="status-value">{value}{unit}</span>
        <div className="status-bar-track">
          <div
            className="status-bar-fill"
            style={{
              '--fill-width': `${pct}%`,
              '--fill-color': color
            }}
          />
        </div>
      </div>
    </div>
  );
});

const coreColor = (usage) => {
  if (usage < 50) return '#8BC34A';
  if (usage < 70) return '#FFE100';
  if (usage < 90) return '#FFA500';
  return '#DC3545';
};

const CoreUsageGrid = React.memo(function CoreUsageGrid({ cores }) {
  return (
    <div className="core-usage-grid">
      {cores.map((usage, index) => (
        <div
          key={index}
          className="core-block"
          style={{ '--core-color': coreColor(usage) }}
          title={`Core ${index + 1}: ${usage}%`}
        />
      ))}
    </div>
  );
});

const TB = 1024 ** 4;
const formatTB = (bytes) => (bytes / TB).toFixed(bytes / TB >= 100 ? 0 : 1);

const Dashboard = () => {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [isCollapsed, setIsCollapsed] = useState(true);

  const fetchData = useCallback(async () => {
    try {
      const response = await axios.get(baseurl + "/status");
      setData(response.data);
      setError(null);
    } catch (err) {
      console.error("Error fetching data:", err);
      setError("Failed to connect to server");
    }
  }, []);

  const { refresh, lastUpdated, isPaused } = usePolling(fetchData, REFRESH_INTERVALS.systemStatus);

  const partitions = useMemo(
    () => (data?.disk?.partitions || []).filter((d) => d && typeof d.percent === 'number'),
    [data]
  );
  const maxDiskPercent = partitions.length ? Math.max(...partitions.map((d) => d.percent)) : 0;

  const gpus = useMemo(() => data?.gpu?.info || [], [data]);
  const maxGpuPercent = gpus.length
    ? Math.max(...gpus.map((g) => Math.round((g.used / g.total) * 100)))
    : 0;

  const getStatusColor = (section) => {
    if (!data) return '#6C757D';
    switch (section) {
      case 'cpu': {
        const cpuUsage = data.cpu?.percent ?? 0;
        if (cpuUsage < 50) return '#28A745';
        if (cpuUsage < 70) return '#FFA500';
        if (cpuUsage < 90) return '#DC3545';
        return '#000000';
      }
      case 'gpu': {
        if (!gpus.length) return '#28A745';
        if (maxGpuPercent < 50) return '#28A745';
        if (maxGpuPercent < 70) return '#FFA500';
        if (maxGpuPercent < 90) return '#DC3545';
        return '#000000';
      }
      case 'storage': {
        if (!partitions.length) return '#28A745';
        if (maxDiskPercent < 70) return '#28A745';
        if (maxDiskPercent < 80) return '#FFA500';
        if (maxDiskPercent < 90) return '#DC3545';
        return '#000000';
      }
      case 'io': {
        const ioMax = Math.max(Math.round(data.io?.read_speed ?? 0), Math.round(data.io?.write_speed ?? 0));
        if (ioMax < 30) return '#000000';
        if (ioMax < 50) return '#DC3545';
        if (ioMax < 100) return '#FFA500';
        return '#28A745';
      }
      case 'network': {
        const netMax = Math.max(
          Math.round((data.network?.download_speed ?? 0) / 1000),
          Math.round((data.network?.upload_speed ?? 0) / 1000)
        );
        if (netMax < 1) return '#000000';
        if (netMax < 2) return '#DC3545';
        if (netMax < 3) return '#FFA500';
        return '#28A745';
      }
      default:
        return '#6C757D';
    }
  };

  return (
    <div className="container">
      <h1 className="status-text">System Status Monitor</h1>
      <div className="local-time">
        {/* Reflects when the data was actually fetched. This used to call
            new Date() during render, so it showed the last repaint time
            rather than the age of the numbers next to it. */}
        <span className="time-text">
          Last Updated: {lastUpdated ? lastUpdated.toLocaleTimeString() : '--'}
          {isPaused && ' (paused - tab in background)'}
        </span>
        <button
          type="button"
          className="refresh-button"
          onClick={refresh}
          title="Refresh now"
          aria-label="Refresh system status"
        >
          <RefreshIcon fontSize="small" />
        </button>
      </div>
      <div
        className="collapse-toggle local-time"
        onClick={() => setIsCollapsed(!isCollapsed)}
      >
        <span className="collapse-text">{isCollapsed ? 'Expand' : 'Collapse'}</span>
        {isCollapsed ? <ExpandMoreIcon /> : <ExpandLessIcon />}
      </div>

      {error ? (
        <div className="dashboard-box error">
          <p>{error}</p>
        </div>
      ) : !data ? (
        <div className="dashboard-box loading">
          <p>Loading system data...</p>
        </div>
      ) : isCollapsed ? (
        <div className="collapsed-view">
          <div className="status-item">
            <div className="status-circle" style={{ '--status-bg-color': getStatusColor('cpu') }}></div>
            <span className="status-label">CPU ({data.cpu?.percent ?? 0}%)</span>
          </div>
          <div className="status-item">
            <div className="status-circle" style={{ '--status-bg-color': getStatusColor('gpu') }}></div>
            <span className="status-label">GPU ({maxGpuPercent}%)</span>
          </div>
          <div className="status-item">
            <div className="status-circle" style={{ '--status-bg-color': getStatusColor('storage') }}></div>
            <span className="status-label">Storage ({maxDiskPercent}%)</span>
          </div>
          <div className="status-item">
            <div className="status-circle" style={{ '--status-bg-color': getStatusColor('io') }}></div>
            <span className="status-label">Disk I/O ({data.io?.read_speed} / {data.io?.write_speed} Mbps)</span>
          </div>
          <div className="status-item">
            <div className="status-circle" style={{ '--status-bg-color': getStatusColor('network') }}></div>
            <span className="status-label">Network ({Math.round((data.network?.download_speed ?? 0) / 100) / 10} / {Math.round((data.network?.upload_speed ?? 0) / 100) / 10} Gbps)</span>
          </div>
        </div>
      ) : (
        <div className="dashboard-grid">
          <div className="dashboard-column">
            <div className="dashboard-box">
              <h2 className="dashboard-header">CPU</h2>
              <div className="dashboard-content">
                <StatusBar label="Usage" value={data.cpu?.percent ?? 0} color="#007BFF" />
                <StatusBar label="Memory" value={data.memory?.percent ?? 0} color="#007BFF" />
                {data.cpu?.cores && (
                  <div className="core-usage-container">
                    <span className="default-label">Core Usage:</span>
                    <CoreUsageGrid cores={data.cpu.cores} />
                  </div>
                )}
              </div>
            </div>

            <div className="dashboard-box">
              <h2 className="dashboard-header">GPU</h2>
              <div className="dashboard-content">
                {gpus.length > 0 ? (
                  gpus.map((gpu, index) => {
                    const usagePercent = Math.round((gpu.used / gpu.total) * 100);
                    return (
                      <div key={index} className="gpu-section">
                        <h3 className="bold-label">GPU {index + 1}</h3>
                        <StatusBar
                          label="Memory"
                          value={usagePercent}
                          unit={`% (${gpu.used}/${gpu.total}MB)`}
                          color="#6F42C1"
                        />
                        {gpu.utilization !== undefined && (
                          <StatusBar
                            label="Utilization"
                            value={gpu.utilization}
                            color="#6F42C1"
                          />
                        )}
                      </div>
                    );
                  })
                ) : (
                  <p className="no-data">No GPU detected</p>
                )}
              </div>
            </div>
          </div>

          <div className="dashboard-column">
            <div className="dashboard-box">
              <h2 className="dashboard-header">Storage</h2>
              <div className="dashboard-content">
                {partitions.length > 0 ? (
                  partitions.map((disk) => (
                    <div key={disk.path || disk.name} className="disk-section">
                      <h4 className="bold-label">
                        {disk.name}
                        {disk.path && <span className="disk-path"> ({disk.path})</span>}
                      </h4>
                      <StatusBar
                        label="Disk"
                        value={disk.percent}
                        unit={`% (${formatTB(disk.used)} / ${formatTB(disk.total)} TB)`}
                        color="#6F42C1"
                      />
                    </div>
                  ))
                ) : (
                  <p className="no-data">No disk detected</p>
                )}
              </div>
            </div>

            <div className="dashboard-box">
              <h2 className="dashboard-header">Disk I/O</h2>
              <div className="dashboard-content">
                <StatusBar
                  label="Read"
                  value={data.io?.read_speed ?? 0}
                  unit=" Mbps"
                  color="#FFA500"
                  max={1000}
                />
                <StatusBar
                  label="Write"
                  value={data.io?.write_speed ?? 0}
                  unit=" Mbps"
                  color="#FFA500"
                  max={1000}
                />
              </div>
            </div>

            <div className="dashboard-box">
              <h2 className="dashboard-header">Network</h2>
              <div className="dashboard-content">
                <StatusBar
                  label="Download"
                  value={Math.round(data.network?.download_speed ?? 0)}
                  unit=" Mbps"
                  color="#FFA500"
                  max={10000}
                />
                <StatusBar
                  label="Upload"
                  value={Math.round(data.network?.upload_speed ?? 0)}
                  unit=" Mbps"
                  color="#FFA500"
                  max={10000}
                />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Mounted only while expanded, so the collapsed view costs nothing and
          the history stops polling the moment it is hidden. Deliberately not
          gated on the live sample above: if the host monitor has died, the
          history of how it got there is the thing worth looking at. */}
      {!isCollapsed && <StatusHistory />}
    </div>
  );
};

export default Dashboard;
