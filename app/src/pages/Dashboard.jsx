import { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import ReactGridLayout, { WidthProvider } from 'react-grid-layout/legacy';
import 'react-grid-layout/css/styles.css';
import 'react-resizable/css/styles.css';
import { formatDistanceToNow } from 'date-fns';
import { useNotifications } from '../contexts/NotificationsContext';
import { useToast } from '../contexts/ToastContext';
import { useVpnStatus } from '../contexts/VpnStatusContext';
import { useDashboardWidgets } from '../hooks/useDashboardWidgets';
import {
  ConnectionStatusWidget,
  ProtocolWidget,
  ResourcesWidget,
  NetworkThroughputWidget,
  ThroughputChartWidget,
  InternalNetworkWidget,
  PiaMonitoringWidget,
  ProxyPortsWidget,
  DnsFirewallWidget,
  QbittorrentDashboardWidget,
  SabnzbdDashboardWidget,
} from '../dashboard/DashboardPanels';

const DashboardGridLayout = WidthProvider(ReactGridLayout);

export default function Dashboard() {
  const navigate = useNavigate();
  const { notify } = useNotifications();
  const addToast = useToast();
  const {
    layout,
    setLayout,
    visibleOrderedIds,
    layoutEditMode,
    setLayoutEditMode,
    persistAndLockLayout,
  } = useDashboardWidgets();

  const {
    status,
    loading,
    refreshStatus,
    restartEngine,
    isConnected,
    lifecycleBusy,
    publicIp,
    locationLabel,
    provider,
    vpnType,
  } = useVpnStatus();

  const [actionLoading, setActionLoading] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [vpnTestBusy, setVpnTestBusy] = useState(false);
  const [piaMonitoring, setPiaMonitoring] = useState(null);
  const [metrics, setMetrics] = useState(null);
  const netPrevRef = useRef({ rx: 0, tx: 0, time: Date.now() });
  const [netHistory, setNetHistory] = useState([]);
  const piaMonitorNotifySig = useRef('');
  const pollAbortRef = useRef(null);

  const actionBusy = loading || lifecycleBusy || actionLoading;

  const safeUptime = (startedAt) => {
    if (!startedAt) return null;
    try {
      const d = new Date(startedAt);
      if (isNaN(d.getTime())) return null;
      return formatDistanceToNow(d);
    } catch {
      return null;
    }
  };

  const formatBytes = (bytes, decimals = 1) => {
    if (!+bytes) return '0 B';
    const k = 1024;
    const dm = Math.max(0, decimals);
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
  };

  const fetchMetrics = useCallback(async (signal) => {
    try {
      const token = localStorage.getItem('token');
      const res = await fetch('/api/metrics', {
        headers: { 'Authorization': `Bearer ${token}` },
        signal,
      });
      if (signal?.aborted || !res.ok) return;
      const stats = await res.json();

        let cpuPercent = 0;
        if (stats.cpu_stats && stats.precpu_stats) {
          const cpuDelta = stats.cpu_stats.cpu_usage.total_usage - stats.precpu_stats.cpu_usage.total_usage;
          const systemDelta = stats.cpu_stats.system_cpu_usage - stats.precpu_stats.system_cpu_usage;
          if (systemDelta > 0 && cpuDelta > 0) {
            cpuPercent = (cpuDelta / systemDelta) * (stats.cpu_stats.online_cpus || 1) * 100.0;
          }
        }

        let ramUsage = 0;
        if (stats.memory_stats) {
          ramUsage = stats.memory_stats.usage || 0;
        }

        let rx_bytes = 0;
        let tx_bytes = 0;
        if (stats.networks) {
          const net = stats.networks.tun0 || stats.networks.eth0 || { rx_bytes: 0, tx_bytes: 0 };
          rx_bytes = net.rx_bytes;
          tx_bytes = net.tx_bytes;
        }

        const prev = netPrevRef.current;
        const now = Date.now();
        const timeDiff = (now - prev.time) / 1000;
        let rxSpeed = 0;
        let txSpeed = 0;
        if (timeDiff > 0 && prev.rx > 0) {
          rxSpeed = Math.max(0, (rx_bytes - prev.rx) / timeDiff);
          txSpeed = Math.max(0, (tx_bytes - prev.tx) / timeDiff);
        }
        netPrevRef.current = { rx: rx_bytes, tx: tx_bytes, time: now };

        setMetrics({
          cpu: cpuPercent.toFixed(1),
          ramUsageBytes: ramUsage,
          rxSpeed,
          txSpeed,
          totalRx: rx_bytes,
          totalTx: tx_bytes,
        });

        setNetHistory((prevHist) => {
          const histItem = {
            time: new Date().toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }),
            Incoming: rxSpeed / 1024,
            Outgoing: txSpeed / 1024,
          };
          const newHist = [...prevHist, histItem];
          return newHist.slice(Math.max(newHist.length - 15, 0));
        });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      console.error("Error fetching metrics", err);
    }
  }, []);

  const fetchPiaMonitoring = useCallback(async (signal) => {
    try {
      const token = localStorage.getItem('token');
      const res = await fetch('/api/pia/monitoring', {
        headers: { 'Authorization': `Bearer ${token}` },
        signal,
      });
      if (signal?.aborted || !res.ok) return;
      const data = await res.json();
      setPiaMonitoring(data);
    } catch (err) {
      if (err?.name === 'AbortError') return;
      // silent
    }
  }, []);

  // Notifications from monitoring — only when meaningful fields change (poll returns new object each time)
  useEffect(() => {
    if (!piaMonitoring) return;
    const sig = [
      piaMonitoring.failCount ?? '',
      piaMonitoring.port ?? '',
      piaMonitoring.lastForwardedPort ?? '',
      piaMonitoring.publicIp ?? '',
      piaMonitoring.portForwarding ? '1' : '0',
    ].join('|');
    if (sig === piaMonitorNotifySig.current) return;
    piaMonitorNotifySig.current = sig;

    if (typeof piaMonitoring.failCount === 'number' && piaMonitoring.failCount > 0) {
      notify({
        level: 'warning',
        title: `VPN connectivity issues (${piaMonitoring.failCount}/3)`,
        message: piaMonitoring.publicIp ? `Public IP: ${piaMonitoring.publicIp}` : 'Monitoring detected connectivity problems.',
        source: 'monitor',
        dedupeKey: 'monitor_connectivity',
      });
    }
    if (piaMonitoring.portForwarding && (piaMonitoring.port || piaMonitoring.lastForwardedPort)) {
      const p = piaMonitoring.port || piaMonitoring.lastForwardedPort;
      notify({
        level: 'success',
        title: 'Port forwarding active',
        message: `Forwarded port: ${p}`,
        source: 'monitor',
        dedupeKey: 'monitor_pf_active',
      });
    }
  }, [notify, piaMonitoring]);

  useEffect(() => {
    const controller = new AbortController();
    pollAbortRef.current = controller;
    const signal = controller.signal;

    fetchMetrics(signal);
    fetchPiaMonitoring(signal);
    const metricsInterval = setInterval(() => fetchMetrics(signal), 3000);
    const piaMonInterval = setInterval(() => fetchPiaMonitoring(signal), 10000);
    return () => {
      controller.abort();
      clearInterval(metricsInterval);
      clearInterval(piaMonInterval);
    };
  }, [fetchMetrics, fetchPiaMonitoring]);

  const toggleSetting = useCallback(async (key, currentValue) => {
    setActionLoading(true);
    try {
      const token = localStorage.getItem('token');
      // 1. Fetch current full config to avoid overwriting other settings
      const res = await fetch('/api/config', { headers: { 'Authorization': `Bearer ${token}` } });
      const currentConfig = await res.json();
      
      // 2. Toggle value
      const newValue = currentValue === 'on' ? 'off' : 'on';
      const updatedConfig = { ...currentConfig, [key]: newValue };

      // 3. Save new config
      const saveRes = await fetch('/api/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(updatedConfig)
      });

      // 4. Refresh status to update UI
      await refreshStatus();
      if (saveRes.ok) {
        notify({
          level: 'success',
          title: 'Setting updated',
          message: `${key} is now ${newValue}`,
          source: 'dashboard',
          dedupeKey: `toggle_${key}`,
        });
      } else {
        const errData = await saveRes.json().catch(() => ({}));
        notify({
          level: 'error',
          title: 'Setting update failed',
          message: errData.error || `HTTP ${saveRes.status}`,
          source: 'dashboard',
          dedupeKey: `toggle_err_${key}`,
        });
      }
    } catch (err) {
      console.error("Error toggling setting:", err);
      notify({ level: 'error', title: 'Setting update failed', message: err.message, source: 'dashboard', dedupeKey: 'toggle_exc' });
    } finally {
      setActionLoading(false);
    }
  }, [notify, refreshStatus]);

  const handleRestart = async () => {
    if (lifecycleBusy) return;
    setActionLoading(true);
    try {
      const res = await restartEngine();
      if (res.ok) {
        notify({ level: 'success', title: 'Gluetun restarted', message: 'VPN container restart completed.', source: 'dashboard', dedupeKey: 'gluetun_restart' });
      } else {
        const err = await res.json().catch(() => ({}));
        notify({ level: 'error', title: 'Restart failed', message: err.error || `HTTP ${res.status}`, source: 'dashboard', dedupeKey: 'gluetun_restart_err' });
      }
    } catch (e) {
      console.error(e);
      notify({ level: 'error', title: 'Restart failed', message: e.message, source: 'dashboard', dedupeKey: 'gluetun_restart_exc' });
    } finally {
      setActionLoading(false);
    }
  };

  const handleStop = async () => {
    if (lifecycleBusy) return;
    setActionLoading(true);
    try {
      const token = localStorage.getItem('token');
      const res = await fetch('/api/stop', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` }
      });
      await refreshStatus();
      if (res.ok) {
        notify({ level: 'warning', title: 'Gluetun stopped', message: 'VPN container was stopped.', source: 'dashboard', dedupeKey: 'gluetun_stop' });
      } else {
        const err = await res.json().catch(() => ({}));
        notify({ level: 'error', title: 'Stop failed', message: err.error || `HTTP ${res.status}`, source: 'dashboard', dedupeKey: 'gluetun_stop_err' });
      }
    } catch (e) {
      console.error(e);
      notify({ level: 'error', title: 'Stop failed', message: e.message, source: 'dashboard', dedupeKey: 'gluetun_stop_exc' });
    } finally {
      setActionLoading(false);
    }
  };

  const handleConnectivityTest = async () => {
    setMenuOpen(false);
    setVpnTestBusy(true);
    try {
      const token = localStorage.getItem('token');
      const res = await fetch('/api/vpn/connectivity-test', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (data.ok) {
        notify({
          level: 'success',
          title: 'VPN connectivity OK',
          message: `Public IP: ${data.publicIp || '—'} (${data.method || 'probe'})`,
          source: 'dashboard',
          dedupeKey: 'vpn_connectivity_ok',
        });
      } else {
        notify({
          level: 'error',
          title: 'VPN connectivity check failed',
          message: (data.detail || data.error || res.statusText || 'No response from tunnel').slice(0, 240),
          source: 'dashboard',
          dedupeKey: 'vpn_connectivity_fail',
        });
      }
    } catch (e) {
      notify({
        level: 'error',
        title: 'VPN connectivity check failed',
        message: e.message,
        source: 'dashboard',
        dedupeKey: 'vpn_connectivity_exc',
      });
    } finally {
      setVpnTestBusy(false);
    }
  };

  const handleTestFailover = async () => {
    if (lifecycleBusy) return;
    setActionLoading(true);
    try {
      const token = localStorage.getItem('token');
      const res = await fetch('/api/test-failover', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` }
      });
      await refreshStatus();
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        notify({
          level: 'success',
          title: 'Failover rotation run',
          message: (data.message || 'Region rotation executed.').slice(0, 200),
          source: 'dashboard',
          dedupeKey: 'test_failover_ok',
        });
      } else {
        const err = await res.json().catch(() => ({}));
        notify({ level: 'error', title: 'Failover failed', message: err.error || `HTTP ${res.status}`, source: 'dashboard', dedupeKey: 'test_failover_err' });
      }
    } catch (e) {
      console.error(e);
      notify({ level: 'error', title: 'Failover failed', message: e.message, source: 'dashboard', dedupeKey: 'test_failover_exc' });
    } finally {
      setActionLoading(false);
    }
  };

  const qbitDashboardAllowed = useMemo(() => {
    const gui = status?.gui || {};
    return gui.GUI_QBITTORRENT_ENABLED === 'on' && gui.GUI_QBITTORRENT_DASHBOARD_WIDGET === 'on';
  }, [status]);

  const sabDashboardAllowed = useMemo(() => {
    const gui = status?.gui || {};
    return gui.GUI_SABNZBD_ENABLED === 'on' && gui.GUI_SABNZBD_DASHBOARD_WIDGET === 'on';
  }, [status]);

  const onGridLayoutChange = useCallback((newLayout) => {
    setLayout(newLayout.map((it) => ({ ...it })));
  }, [setLayout]);

  const gridLayout = useMemo(() => {
    const filtered = visibleOrderedIds
      .filter((id) => id !== 'qbittorrent' || qbitDashboardAllowed)
      .filter((id) => id !== 'sabnzbd' || sabDashboardAllowed);
    const vis = new Set(filtered);
    return layout.filter((l) => vis.has(l.i));
  }, [layout, visibleOrderedIds, qbitDashboardAllowed, sabDashboardAllowed]);

  const renderWidget = useCallback((id) => {
    switch (id) {
      case 'connection':
        return <ConnectionStatusWidget status={status} loading={loading} piaMonitoring={piaMonitoring} isConnected={isConnected} />;
      case 'protocol':
        return <ProtocolWidget status={status} />;
      case 'resources':
        return <ResourcesWidget metrics={metrics} formatBytes={formatBytes} />;
      case 'network':
        return <NetworkThroughputWidget metrics={metrics} formatBytes={formatBytes} />;
      case 'throughputChart':
        return <ThroughputChartWidget netHistory={netHistory} navigate={navigate} />;
      case 'internalNetwork':
        return <InternalNetworkWidget status={status} loading={loading} toggleSetting={toggleSetting} />;
      case 'monitoring':
        return <PiaMonitoringWidget piaMonitoring={piaMonitoring} />;
      case 'proxyPorts':
        return <ProxyPortsWidget status={status} />;
      case 'dnsFirewall':
        return <DnsFirewallWidget status={status} />;
      case 'qbittorrent':
        return <QbittorrentDashboardWidget addToast={addToast} />;
      case 'sabnzbd':
        return <SabnzbdDashboardWidget addToast={addToast} />;
      default:
        return null;
    }
  }, [status, loading, piaMonitoring, isConnected, metrics, netHistory, navigate, toggleSetting, addToast]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '32px' }}>
      <header className="header">
        <div className="header-title">
          <h2>Overview</h2>
          <p>Manage your VPN connections and proxy settings instantly</p>
          <p style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '8px', maxWidth: '560px' }}>
            {layoutEditMode ? (
              <>
                <strong style={{ fontWeight: 600 }}>Edit mode:</strong> drag the grip on each tile or resize from edges and corners. Turn off <strong style={{ fontWeight: 600 }}>Edit layout</strong> in <strong style={{ fontWeight: 600 }}>Quick Actions</strong> when done to lock and save.
              </>
            ) : (
              <>
                Layout is <strong style={{ fontWeight: 600 }}>locked</strong>. Open <strong style={{ fontWeight: 600 }}>Quick Actions</strong> to turn on <strong style={{ fontWeight: 600 }}>Edit layout</strong> or open <strong style={{ fontWeight: 600 }}>Widgets</strong> in Settings.
              </>
            )}
          </p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end' }}>
          <div style={{ position: 'relative' }}>
            <button type="button" className="btn btn-primary" style={{ color: '#ffffff' }} onClick={() => setMenuOpen(!menuOpen)}>
              <span className="material-icons-round">settings</span>
              Quick Actions
              <span className="material-icons-round" style={{ fontSize: '18px', margin: 0 }}>arrow_drop_down</span>
            </button>

            {menuOpen && (
              <div className="dropdown-menu">
                <div
                  className="dropdown-menu-section"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div
                    className="toggle-switch-container"
                    style={{
                      padding: '8px 0',
                      margin: 0,
                      background: 'transparent',
                      gap: '12px',
                    }}
                  >
                    <div className="toggle-info" style={{ minWidth: 0 }}>
                      <strong style={{ fontSize: '14px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span className="material-icons-round" style={{ fontSize: '18px', color: 'var(--accent-primary)' }}>
                          {layoutEditMode ? 'edit' : 'lock'}
                        </span>
                        Edit layout
                      </strong>
                      <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                        {layoutEditMode ? 'Unlocked — save when you lock' : 'Locked — layout saved in this browser'}
                      </span>
                    </div>
                    <label className="switch">
                      <input
                        type="checkbox"
                        checked={layoutEditMode}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setLayoutEditMode(true);
                          } else {
                            persistAndLockLayout();
                            addToast('Layout saved and locked', 'success', { dedupeKey: 'dashboard-layout-locked' });
                          }
                        }}
                        aria-label={layoutEditMode ? 'Lock dashboard layout' : 'Unlock dashboard layout'}
                      />
                      <span className="slider" />
                    </label>
                  </div>
                </div>
                <button
                  type="button"
                  className="dropdown-item"
                  onClick={() => {
                    setMenuOpen(false);
                    navigate('/settings', { state: { settingsTab: 'application', settingsAppSub: 'dashboard', scrollTo: 'dashboard-widgets' } });
                  }}
                >
                  <span className="material-icons-round" style={{ fontSize: '18px' }}>tune</span>
                  Widgets
                </button>
                <div className="dropdown-menu-divider" role="separator" />
                <button type="button" className="dropdown-item" onClick={() => { setMenuOpen(false); handleRestart(); }} disabled={actionBusy}>
                  <span className="material-icons-round" style={{ fontSize: '18px' }}>autorenew</span>
                  {lifecycleBusy ? 'Container busy…' : loading ? 'Waiting...' : 'Restart Engine'}
                </button>
                <button type="button" className="dropdown-item" onClick={() => { handleConnectivityTest(); }} disabled={actionBusy || vpnTestBusy}>
                  <span className="material-icons-round" style={{ fontSize: '18px' }}>network_ping</span>
                  {vpnTestBusy ? 'Testing…' : 'Test VPN connectivity'}
                </button>
                <button type="button" className="dropdown-item" onClick={() => { setMenuOpen(false); handleTestFailover(); }} disabled={actionBusy}>
                  <span className="material-icons-round" style={{ fontSize: '18px' }}>rotate_right</span>
                  {lifecycleBusy ? 'Container busy…' : loading ? 'Waiting...' : 'Test Auto-Failover'}
                </button>
                <button type="button" className="dropdown-item danger" onClick={() => { setMenuOpen(false); handleStop(); }} disabled={actionBusy}>
                  <span className="material-icons-round" style={{ fontSize: '18px' }}>power_settings_new</span>
                  {lifecycleBusy ? 'Container busy…' : loading ? 'Waiting...' : 'Kill VPN'}
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Hero Connection Status & Quick Controls */}
      <section className="dashboard-hero-card" aria-label="VPN Connection Overview">
        <div className="hero-status-row">
          <div className="hero-status-main">
            <div className="hero-status-indicator">
              <span
                className={`hero-dot ${isConnected ? 'pulse' : ''}`}
                style={{
                  backgroundColor: isConnected ? 'var(--success, #10b981)' : 'var(--danger, #ef4444)',
                  boxShadow: isConnected
                    ? '0 0 14px rgba(16, 185, 129, 0.6)'
                    : '0 0 14px rgba(239, 68, 68, 0.6)',
                }}
              />
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <h3 style={{ fontSize: '18px', fontWeight: 700, margin: 0, color: 'var(--text-primary)' }}>
                    {isConnected ? 'VPN Active & Protected' : 'VPN Inactive / Offline'}
                  </h3>
                  <span className="hero-badge">{provider}</span>
                  <span className="hero-badge hero-badge--subtle">{vpnType.toUpperCase()}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginTop: '6px', fontSize: '13px', color: 'var(--text-secondary)', flexWrap: 'wrap' }}>
                  {publicIp ? (
                    <button
                      type="button"
                      onClick={() => {
                        if (navigator.clipboard?.writeText) {
                          navigator.clipboard
                            .writeText(publicIp)
                            .then(() => addToast(`Copied ${publicIp} to clipboard`, 'info', { dedupeKey: 'copied_hero_ip' }))
                            .catch(() => addToast(`Public IP: ${publicIp}`, 'info', { dedupeKey: 'copied_hero_ip' }));
                        } else {
                          addToast(`Public IP: ${publicIp}`, 'info', { dedupeKey: 'copied_hero_ip' });
                        }
                      }}
                      style={{
                        background: 'rgba(16, 185, 129, 0.12)',
                        border: '1px solid rgba(16, 185, 129, 0.3)',
                        borderRadius: '6px',
                        padding: '2px 8px',
                        cursor: 'pointer',
                        color: 'var(--success, #10b981)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        fontWeight: 600,
                        fontSize: '12px',
                      }}
                      title="Click to copy public IP"
                    >
                      <span className="material-icons-round" style={{ fontSize: '14px' }}>my_location</span>
                      {publicIp}
                      {locationLabel ? ` · ${locationLabel}` : ''}
                      <span className="material-icons-round" style={{ fontSize: '13px', marginLeft: '2px' }}>content_copy</span>
                    </button>
                  ) : (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                      <span className="material-icons-round" style={{ fontSize: '15px' }}>public</span>
                      {isConnected ? 'Resolving public IP…' : 'Tunnel disconnected'}
                    </span>
                  )}
                  {status?.startedAt && safeUptime(status.startedAt) && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px' }}>
                      <span className="material-icons-round" style={{ fontSize: '14px' }}>schedule</span>
                      Connected {safeUptime(status.startedAt)} ago
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="hero-quick-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleConnectivityTest}
              disabled={actionBusy || vpnTestBusy}
              style={{ fontSize: '13px', padding: '7px 12px', gap: '6px' }}
              title="Test VPN ping & routing"
            >
              <span className={`material-icons-round ${vpnTestBusy ? 'spin' : ''}`} style={{ fontSize: '16px' }}>
                {vpnTestBusy ? 'sync' : 'network_ping'}
              </span>
              {vpnTestBusy ? 'Probing…' : 'Test VPN'}
            </button>

            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleRestart}
              disabled={actionBusy}
              style={{ fontSize: '13px', padding: '7px 12px', gap: '6px' }}
              title="Restart Gluetun container"
            >
              <span className={`material-icons-round ${lifecycleBusy ? 'spin' : ''}`} style={{ fontSize: '16px' }}>
                autorenew
              </span>
              Restart
            </button>

            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleTestFailover}
              disabled={actionBusy}
              style={{ fontSize: '13px', padding: '7px 12px', gap: '6px' }}
              title="Rotate VPN endpoint"
            >
              <span className="material-icons-round" style={{ fontSize: '16px' }}>rotate_right</span>
              Failover
            </button>

            <button
              type="button"
              className={`btn ${layoutEditMode ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => {
                if (layoutEditMode) {
                  persistAndLockLayout();
                  addToast('Layout saved and locked', 'success', { dedupeKey: 'dashboard-layout-locked' });
                } else {
                  setLayoutEditMode(true);
                }
              }}
              style={{ fontSize: '13px', padding: '7px 12px', gap: '6px' }}
              title={layoutEditMode ? 'Lock dashboard layout' : 'Customize widget positions and sizes'}
            >
              <span className="material-icons-round" style={{ fontSize: '16px' }}>
                {layoutEditMode ? 'lock' : 'tune'}
              </span>
              {layoutEditMode ? 'Lock Layout' : 'Edit Layout'}
            </button>
          </div>
        </div>

        <div className="hero-telemetry-strip">
          <div className="hero-telemetry-item">
            <span className="hero-telemetry-label">Incoming Traffic</span>
            <div className="hero-telemetry-val" style={{ color: '#10b981' }}>
              <span className="material-icons-round" style={{ fontSize: '18px' }}>arrow_downward</span>
              {metrics ? `${formatBytes(metrics.rxSpeed)}/s` : '—'}
            </div>
          </div>

          <div className="hero-telemetry-item">
            <span className="hero-telemetry-label">Outgoing Traffic</span>
            <div className="hero-telemetry-val" style={{ color: '#3b82f6' }}>
              <span className="material-icons-round" style={{ fontSize: '18px' }}>arrow_upward</span>
              {metrics ? `${formatBytes(metrics.txSpeed)}/s` : '—'}
            </div>
          </div>

          <div className="hero-telemetry-item">
            <span className="hero-telemetry-label">Port Forwarding</span>
            <div className="hero-telemetry-val">
              <span
                className="material-icons-round"
                style={{
                  fontSize: '18px',
                  color: (piaMonitoring?.port || piaMonitoring?.lastForwardedPort) ? '#10b981' : 'var(--text-secondary)',
                }}
              >
                {(piaMonitoring?.port || piaMonitoring?.lastForwardedPort) ? 'lock_open' : 'lock'}
              </span>
              {piaMonitoring?.portForwarding
                ? (piaMonitoring.port || piaMonitoring.lastForwardedPort || 'Active')
                : (['on', 'true', true].includes(status?.gui?.PIA_PORT_FORWARDING) ||
                   ['on', 'true', true].includes(status?.gui?.VPN_PORT_FORWARDING) ||
                   ['on', 'true', true].includes(status?.parsedEnv?.PORT_FORWARDING)
                    ? 'Enabled'
                    : 'Disabled')}
            </div>
          </div>

          <div className="hero-telemetry-item">
            <span className="hero-telemetry-label">Tunnel Health</span>
            <div className="hero-telemetry-val">
              <span
                className="material-icons-round"
                style={{
                  fontSize: '18px',
                  color: isConnected && !(piaMonitoring?.failCount > 0) ? '#10b981' : 'var(--warning, #f59e0b)',
                }}
              >
                {isConnected && !(piaMonitoring?.failCount > 0) ? 'verified_user' : 'warning'}
              </span>
              {isConnected
                ? (piaMonitoring?.failCount > 0 ? `Issues (${piaMonitoring.failCount}/3)` : 'Operational')
                : 'Disconnected'}
            </div>
          </div>
        </div>
      </section>

      {visibleOrderedIds
        .filter((id) => id !== 'qbittorrent' || qbitDashboardAllowed)
        .filter((id) => id !== 'sabnzbd' || sabDashboardAllowed).length === 0 ? (
        <div className="glass-panel" style={{ padding: '32px', textAlign: 'center' }}>
          <p style={{ color: 'var(--text-secondary)', marginBottom: '16px' }}>All dashboard widgets are hidden.</p>
          <Link to="/settings" state={{ settingsTab: 'application', settingsAppSub: 'dashboard', scrollTo: 'dashboard-widgets' }} className="btn btn-primary" style={{ textDecoration: 'none', display: 'inline-flex' }}>
            Configure in Settings
          </Link>
        </div>
      ) : (
        <DashboardGridLayout
          className={`dashboard-rgl${layoutEditMode ? '' : ' dashboard-rgl--locked'}`}
          layout={gridLayout}
          cols={12}
          rowHeight={22}
          margin={[12, 12]}
          containerPadding={[0, 0]}
          onLayoutChange={layoutEditMode ? onGridLayoutChange : () => {}}
          draggableHandle=".dashboard-widget-drag"
          compactType="vertical"
          preventCollision={false}
          isDraggable={layoutEditMode}
          isResizable={layoutEditMode}
          resizeHandles={['se', 'sw', 'ne', 'nw', 's', 'n', 'e', 'w']}
        >
          {visibleOrderedIds
            .filter((id) => id !== 'qbittorrent' || qbitDashboardAllowed)
            .filter((id) => id !== 'sabnzbd' || sabDashboardAllowed)
            .map((id) => (
            <div key={id}>
              <div className="dashboard-widget-shell">
                {layoutEditMode && (
                  <div className="dashboard-widget-chrome">
                    <button type="button" className="dashboard-widget-drag" aria-label={`Move ${id} widget`}>
                      <span className="material-icons-round">drag_indicator</span>
                    </button>
                    <span style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>Move · resize</span>
                  </div>
                )}
                <div className={`dashboard-widget-body${layoutEditMode ? '' : ' dashboard-widget-body--full'}`}>
                  {renderWidget(id)}
                </div>
              </div>
            </div>
          ))}
        </DashboardGridLayout>
      )}
    </div>
  );
}
