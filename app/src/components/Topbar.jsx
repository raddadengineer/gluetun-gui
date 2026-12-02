import { useState, useCallback } from 'react';
import { useVpnStatus } from '../contexts/VpnStatusContext';
import { useToast } from '../contexts/ToastContext';
import { useTheme } from '../contexts/ThemeContext';
import NotificationsBell from './NotificationsBell';

export default function Topbar({ onToggleMobileNav, isNarrow, desktopCollapsed, onOpenCommandPalette }) {
  const { isConnected, lifecycleBusy, publicIp, locationLabel, vpnType, provider, restartEngine } = useVpnStatus();
  const addToast = useToast();
  const { theme, setTheme, themes } = useTheme();
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [restarting, setRestarting] = useState(false);

  const handleCopyIp = useCallback(() => {
    if (!publicIp) return;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(publicIp).then(() => {
        addToast(`Public IP ${publicIp} copied to clipboard`, 'info', { dedupeKey: 'copied_ip', durationMs: 2500 });
      }).catch(() => {
        addToast(publicIp, 'info');
      });
    } else {
      addToast(publicIp, 'info');
    }
  }, [publicIp, addToast]);

  const handleQuickRestart = async () => {
    if (lifecycleBusy || restarting) return;
    setRestarting(true);
    addToast('Restarting Gluetun engine…', 'info', { dedupeKey: 'topbar_restart' });
    try {
      const res = await restartEngine();
      if (res.ok) {
        addToast('Gluetun engine restarted successfully', 'success', { dedupeKey: 'topbar_restart_ok' });
      } else {
        const err = await res.json().catch(() => ({}));
        addToast(err.error || 'Restart failed', 'error');
      }
    } catch (e) {
      addToast(e.message, 'error');
    } finally {
      setRestarting(false);
    }
  };

  const statusColor = lifecycleBusy ? 'var(--warning)' : isConnected ? 'var(--success)' : 'var(--danger)';
  const statusGlow = lifecycleBusy ? 'var(--warning-glow)' : isConnected ? 'var(--success-glow)' : 'var(--danger-glow)';
  const statusText = lifecycleBusy ? 'Busy' : isConnected ? 'Connected' : 'Disconnected';

  return (
    <header className="app-topbar" role="banner">
      <div className="topbar-left">
        {isNarrow && (
          <button
            type="button"
            className="topbar-btn topbar-nav-toggle"
            aria-label="Toggle navigation menu"
            onClick={onToggleMobileNav}
          >
            <span className="material-icons-round">menu</span>
          </button>
        )}

        {(isNarrow || desktopCollapsed) && (
          <div className="topbar-brand">
            <span className="material-icons-round topbar-brand-icon">vpn_key</span>
            <span className="topbar-brand-name">Gluetun</span>
          </div>
        )}

        {/* Live Status Badge */}
        <div className="topbar-status-pill" title={`Container Status: ${statusText} (${provider} ${vpnType})`}>
          <span
            className={`topbar-status-dot ${isConnected && !lifecycleBusy ? 'pulse' : ''}`}
            style={{ backgroundColor: statusColor, boxShadow: `0 0 10px ${statusGlow}` }}
          />
          <span className="topbar-status-text">{statusText}</span>
          <span className="topbar-status-proto">{vpnType}</span>
        </div>

        {/* Public IP Badge */}
        {publicIp && (
          <button
            type="button"
            className="topbar-ip-badge"
            onClick={handleCopyIp}
            title="Click to copy public IP"
            aria-label={`Copy public IP ${publicIp}`}
          >
            <span className="material-icons-round" style={{ fontSize: '15px', color: 'var(--accent-primary)' }}>public</span>
            <span className="topbar-ip-text">{publicIp}</span>
            {locationLabel && <span className="topbar-location-text">({locationLabel})</span>}
            <span className="material-icons-round copy-icon">content_copy</span>
          </button>
        )}
      </div>

      <div className="topbar-right">
        {/* Command Palette Trigger */}
        {onOpenCommandPalette && (
          <button
            type="button"
            className="topbar-search-trigger"
            onClick={onOpenCommandPalette}
            title="Search settings & actions (Cmd+K)"
            aria-label="Open command palette"
          >
            <span className="material-icons-round" style={{ fontSize: '18px' }}>search</span>
            <span className="search-trigger-label">Search...</span>
            <kbd className="search-trigger-kbd">⌘K</kbd>
          </button>
        )}

        {/* Quick Restart Action */}
        <button
          type="button"
          className={`topbar-btn ${restarting || lifecycleBusy ? 'spinning' : ''}`}
          onClick={handleQuickRestart}
          disabled={restarting || lifecycleBusy}
          title={lifecycleBusy ? 'Container busy…' : 'Quick Restart Engine'}
          aria-label="Restart VPN Engine"
        >
          <span className="material-icons-round" style={{ fontSize: '19px' }}>autorenew</span>
        </button>

        {/* Notifications Bell */}
        <div className="topbar-bell-wrapper">
          <NotificationsBell />
        </div>

        {/* Quick Theme Switcher */}
        <div style={{ position: 'relative' }}>
          <button
            type="button"
            className="topbar-btn"
            onClick={() => setThemeMenuOpen(!themeMenuOpen)}
            title={`Current theme: ${theme} (click to change)`}
            aria-label="Change theme"
          >
            <span className="material-icons-round" style={{ fontSize: '19px' }}>
              {theme === 'light' || theme === 'paper' ? 'light_mode' : 'dark_mode'}
            </span>
          </button>

          {themeMenuOpen && (
            <>
              <div className="topbar-dropdown-backdrop" onClick={() => setThemeMenuOpen(false)} />
              <div className="topbar-theme-menu">
                <div className="theme-menu-header">
                  <span className="material-icons-round" style={{ fontSize: '16px', color: 'var(--accent-primary)' }}>palette</span>
                  <span>Select Theme</span>
                </div>
                <div className="theme-menu-grid">
                  {themes.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className={`theme-menu-item ${t.id === theme ? 'active' : ''}`}
                      onClick={() => {
                        setTheme(t.id);
                        setThemeMenuOpen(false);
                      }}
                    >
                      <span className="theme-swatch" style={{ background: t.swatch.bg, borderColor: t.swatch.accent }}>
                        <span className="theme-swatch-dot" style={{ background: t.swatch.accent }} />
                      </span>
                      <span className="theme-label">{t.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
