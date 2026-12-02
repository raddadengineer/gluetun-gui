import { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useVpnStatus } from '../contexts/VpnStatusContext';
import { useTheme } from '../contexts/ThemeContext';
import { useToast } from '../contexts/ToastContext';

export default function CommandPalette({ onClose }) {
  const navigate = useNavigate();
  const { restartEngine, refreshStatus } = useVpnStatus();
  const { setTheme, themes } = useTheme();
  const addToast = useToast();
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const commands = useMemo(() => [
    // Navigation
    { id: 'nav-dashboard', category: 'Navigation', icon: 'dashboard', label: 'Go to Dashboard', action: () => navigate('/') },
    { id: 'nav-logs', category: 'Navigation', icon: 'terminal', label: 'Go to Container Logs', action: () => navigate('/logs') },
    { id: 'nav-network', category: 'Navigation', icon: 'network_check', label: 'Go to Network Monitor', action: () => navigate('/network') },
    { id: 'nav-settings', category: 'Navigation', icon: 'settings', label: 'Go to Settings', action: () => navigate('/settings') },
    { id: 'nav-settings-control', category: 'Navigation', icon: 'admin_panel_settings', label: 'Settings → Control Server (API Key)', action: () => navigate('/settings', { state: { settingsTab: 'proxies', proxiesSubTab: 'control' } }) },
    { id: 'nav-settings-dns', category: 'Navigation', icon: 'dns', label: 'Settings → DNS & Privacy', action: () => navigate('/settings', { state: { settingsTab: 'dns' } }) },
    { id: 'nav-settings-firewall', category: 'Navigation', icon: 'security', label: 'Settings → Firewall & Routing', action: () => navigate('/settings', { state: { settingsTab: 'network' } }) },
    { id: 'nav-settings-integrations', category: 'Navigation', icon: 'hub', label: 'Settings → Integrations (qBittorrent / SABnzbd)', action: () => navigate('/settings', { state: { settingsTab: 'application', settingsAppSub: 'integrations' } }) },
    { id: 'nav-settings-backups', category: 'Navigation', icon: 'backup', label: 'Settings → Data Backups & History', action: () => navigate('/settings', { state: { settingsTab: 'application', settingsAppSub: 'data' } }) },
    { id: 'nav-about', category: 'Navigation', icon: 'info', label: 'Go to About & System Info', action: () => navigate('/about') },

    // Engine Commands
    {
      id: 'cmd-restart',
      category: 'VPN Engine',
      icon: 'autorenew',
      label: 'Restart Gluetun Engine',
      action: async () => {
        addToast('Restarting Gluetun engine…', 'info');
        try {
          const res = await restartEngine();
          if (res.ok) addToast('Gluetun restarted successfully', 'success');
          else addToast('Restart failed', 'error');
        } catch (e) {
          addToast(e.message, 'error');
        }
      },
    },
    {
      id: 'cmd-connectivity',
      category: 'VPN Engine',
      icon: 'network_ping',
      label: 'Test Outbound VPN Connectivity',
      action: async () => {
        addToast('Running VPN connectivity probe…', 'info');
        try {
          const token = localStorage.getItem('token');
          const res = await fetch('/api/vpn/connectivity-test', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
          });
          const data = await res.json().catch(() => ({}));
          if (data.ok) {
            addToast(`VPN Connectivity OK: ${data.publicIp || 'Connected'} (${data.method})`, 'success');
          } else {
            addToast(`VPN Probe Failed: ${data.detail || data.error}`, 'error');
          }
          refreshStatus();
        } catch (e) {
          addToast(e.message, 'error');
        }
      },
    },
    {
      id: 'cmd-failover',
      category: 'VPN Engine',
      icon: 'rotate_right',
      label: 'Test Auto-Failover Region Rotation',
      action: async () => {
        addToast('Triggering failover rotation…', 'info');
        try {
          const token = localStorage.getItem('token');
          const res = await fetch('/api/test-failover', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok) {
            addToast(`Failover executed: ${data.message || 'Rotated'}`, 'success');
          } else {
            addToast(`Failover failed: ${data.error}`, 'error');
          }
          refreshStatus();
        } catch (e) {
          addToast(e.message, 'error');
        }
      },
    },

    // Themes
    ...themes.map((t) => ({
      id: `theme-${t.id}`,
      category: 'Themes',
      icon: 'palette',
      label: `Switch Theme: ${t.label}`,
      sublabel: t.description,
      action: () => {
        setTheme(t.id);
        addToast(`Switched theme to ${t.label}`, 'info');
      },
    })),
  ], [navigate, restartEngine, refreshStatus, themes, setTheme, addToast]);

  const filteredCommands = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (c) =>
        c.label.toLowerCase().includes(q) ||
        c.category.toLowerCase().includes(q) ||
        (c.sublabel && c.sublabel.toLowerCase().includes(q)),
    );
  }, [commands, query]);

  const listRef = useRef(null);

  useEffect(() => {
    const handleGlobalKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleGlobalKey);
    return () => window.removeEventListener('keydown', handleGlobalKey);
  }, [onClose]);

  useEffect(() => {
    if (listRef.current) {
      const activeEl = listRef.current.querySelector('.command-palette-item.selected');
      if (activeEl) {
        activeEl.scrollIntoView({ block: 'nearest' });
      }
    }
  }, [selectedIndex]);

  const handleKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => (prev + 1) % Math.max(1, filteredCommands.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) => (prev - 1 + filteredCommands.length) % Math.max(1, filteredCommands.length));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = filteredCommands[selectedIndex];
      if (target) {
        target.action();
        onClose();
      }
    }
  };

  return (
    <div className="command-palette-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label="Command Palette">
      <div className="command-palette-modal glass-panel" onClick={(e) => e.stopPropagation()}>
        <div className="command-palette-header">
          <span className="material-icons-round command-search-icon">search</span>
          <input
            ref={inputRef}
            type="text"
            className="command-palette-input"
            placeholder="Type a command or search settings (Esc to exit)..."
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={handleKeyDown}
          />
          <kbd className="command-esc-badge" onClick={onClose}>ESC</kbd>
        </div>

        <div ref={listRef} className="command-palette-list">
          {filteredCommands.length === 0 ? (
            <div className="command-palette-empty">
              <span className="material-icons-round" style={{ fontSize: '32px', color: 'var(--text-secondary)' }}>search_off</span>
              <p>No matching commands or settings found</p>
            </div>
          ) : (
            filteredCommands.map((cmd, idx) => (
              <button
                key={cmd.id}
                type="button"
                className={`command-palette-item ${idx === selectedIndex ? 'selected' : ''}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => {
                  cmd.action();
                  onClose();
                }}
              >
                <span className="material-icons-round command-item-icon">{cmd.icon}</span>
                <div className="command-item-info">
                  <span className="command-item-title">{cmd.label}</span>
                  {cmd.sublabel && <span className="command-item-sub">{cmd.sublabel}</span>}
                </div>
                <span className="command-item-category">{cmd.category}</span>
              </button>
            ))
          )}
        </div>

        <div className="command-palette-footer">
          <span><kbd>↑</kbd> <kbd>↓</kbd> to navigate</span>
          <span><kbd>↵</kbd> to select</span>
          <span><kbd>esc</kbd> to dismiss</span>
        </div>
      </div>
    </div>
  );
}
