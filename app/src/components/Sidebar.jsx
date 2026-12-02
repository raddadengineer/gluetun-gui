import { useCallback, useEffect } from 'react';
import { NavLink } from 'react-router-dom';

const DESKTOP_COLLAPSED_KEY = 'gluetun_gui_sidebar_collapsed_desktop';

export default function Sidebar({
  isNarrow,
  mobileOpen,
  setMobileOpen,
  desktopCollapsed,
  setDesktopCollapsed,
}) {
  const drawerOpen = isNarrow && mobileOpen;

  useEffect(() => {
    if (!drawerOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [drawerOpen]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setMobileOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen, setMobileOpen]);

  const closeDrawer = useCallback(() => {
    setMobileOpen(false);
  }, [setMobileOpen]);

  const afterNavClick = useCallback(() => {
    if (isNarrow) setMobileOpen(false);
  }, [isNarrow, setMobileOpen]);

  const toggleDesktopCollapse = useCallback(() => {
    const next = !desktopCollapsed;
    localStorage.setItem(DESKTOP_COLLAPSED_KEY, next ? '1' : '0');
    setDesktopCollapsed(next);
  }, [desktopCollapsed, setDesktopCollapsed]);

  const navClass = ({ isActive }) => `nav-item ${isActive ? 'active' : ''}`;

  return (
    <>
      {/* Mobile Backdrop */}
      {drawerOpen && (
        <div
          className="sidebar-backdrop sidebar-backdrop-visible"
          role="presentation"
          onClick={closeDrawer}
        />
      )}

      <aside
        id="app-sidebar"
        className={`sidebar${desktopCollapsed && !isNarrow ? ' sidebar--rail' : ''}${drawerOpen ? ' sidebar--open sidebar--drawer-mode' : ''}`}
        aria-label="Main Navigation"
      >
        {/* Mobile Drawer Header */}
        {drawerOpen && (
          <div className="sidebar-drawer-header">
            <span className="material-icons-round logo-icon" style={{ fontSize: '28px', color: 'var(--accent-primary)' }}>vpn_key</span>
            <span style={{ fontWeight: 700, fontSize: '18px', letterSpacing: '-0.02em' }}>Gluetun</span>
            <button
              type="button"
              className="sidebar-drawer-close"
              aria-label="Close navigation"
              onClick={closeDrawer}
            >
              <span className="material-icons-round">close</span>
            </button>
          </div>
        )}

        {/* Brand Header */}
        {!drawerOpen && (
          <div className="brand" title="Gluetun GUI">
            <span className="material-icons-round logo-icon">vpn_key</span>
            {(!desktopCollapsed || isNarrow) && <h1>Gluetun</h1>}
          </div>
        )}

        {/* Navigation Items */}
        <nav className="nav-menu" aria-label="Main navigation">
          {(!desktopCollapsed || isNarrow) && <p className="nav-section-label">Overview</p>}
          <NavLink to="/" end className={navClass} onClick={afterNavClick} title="Dashboard">
            <span className="material-icons-round">dashboard</span>
            {(!desktopCollapsed || isNarrow) && <span>Dashboard</span>}
          </NavLink>
          <NavLink to="/logs" className={navClass} onClick={afterNavClick} title="Container Logs">
            <span className="material-icons-round">terminal</span>
            {(!desktopCollapsed || isNarrow) && <span>Logs</span>}
          </NavLink>

          {(!desktopCollapsed || isNarrow) && <p className="nav-section-label">Tools</p>}
          <NavLink to="/network" className={navClass} onClick={afterNavClick} title="Network Monitor">
            <span className="material-icons-round">network_check</span>
            {(!desktopCollapsed || isNarrow) && <span>Network</span>}
          </NavLink>
          <NavLink to="/settings" className={navClass} onClick={afterNavClick} title="Configuration Settings">
            <span className="material-icons-round">settings</span>
            {(!desktopCollapsed || isNarrow) && <span>Settings</span>}
          </NavLink>
          <NavLink to="/about" className={navClass} onClick={afterNavClick} title="System Information">
            <span className="material-icons-round">info</span>
            {(!desktopCollapsed || isNarrow) && <span>About</span>}
          </NavLink>
        </nav>

        {/* Desktop Collapse / Expand Button */}
        {!isNarrow && (
          <div className="sidebar-rail-footer">
            <button
              type="button"
              className="sidebar-collapse-desktop-btn"
              onClick={toggleDesktopCollapse}
              title={desktopCollapsed ? 'Expand sidebar' : 'Collapse to icon rail'}
              aria-label={desktopCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              <span className="material-icons-round">
                {desktopCollapsed ? 'keyboard_double_arrow_right' : 'keyboard_double_arrow_left'}
              </span>
              {!desktopCollapsed && <span className="sidebar-collapse-label">Collapse</span>}
            </button>
          </div>
        )}

        {/* Logout Footer */}
        <div className="sidebar-footer">
          <button
            type="button"
            className="sidebar-logout-btn"
            title="Sign out of Gluetun GUI"
            aria-label="Logout"
            onClick={() => {
              localStorage.removeItem('token');
              window.location.href = '/login';
            }}
          >
            <span className="material-icons-round">logout</span>
            {(!desktopCollapsed || isNarrow) && <span>Logout</span>}
          </button>
        </div>
      </aside>
    </>
  );
}
