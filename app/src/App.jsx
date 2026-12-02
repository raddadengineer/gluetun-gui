import { BrowserRouter, Routes, Route, Navigate, Outlet } from 'react-router-dom';
import { Component, useState, useEffect } from 'react';
import Sidebar from './components/Sidebar';
import Topbar from './components/Topbar';
import CommandPalette from './components/CommandPalette';
import { ToastProvider } from './contexts/ToastContext';
import { NotificationsProvider } from './contexts/NotificationsContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { VpnStatusProvider } from './contexts/VpnStatusContext';
import Dashboard from './pages/Dashboard';
import Logs from './pages/Logs';
import Settings from './pages/Settings';
import Login from './pages/Login';
import Network from './pages/Network';
import About from './pages/About';




// ── JWT expiry check ─────────────────────────────────────────────────────
function isTokenValid(token) {
  if (!token) return false;
  try {
    const payload = JSON.parse(atob(token.split('.')[1]));
    // Reject token if it expires within the next 10 seconds
    return payload.exp && Date.now() / 1000 < payload.exp - 10;
  } catch {
    return false;
  }
}

// ── Error Boundary ─────────────────────────────────────────────────────
class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, info) {
    console.error('[ErrorBoundary] Caught render error:', error, info);
  }

  handleReset = () => this.setState({ hasError: false, error: null });

  render() {
    if (this.state.hasError) {
      return (
        <div style={{
          display: 'flex', flexDirection: 'column', alignItems: 'center',
          justifyContent: 'center', height: '100vh', gap: '16px',
          background: 'var(--bg-primary)', color: 'var(--text-primary)',
        }}>
          <span className="material-icons-round" style={{ fontSize: '64px', color: 'var(--danger)' }}>error_outline</span>
          <h2 style={{ margin: 0 }}>Something went wrong</h2>
          <p style={{ color: 'var(--text-secondary)', maxWidth: '400px', textAlign: 'center' }}>
            {this.state.error?.message || 'An unexpected error occurred.'}
          </p>
          <button className="btn btn-primary" onClick={this.handleReset}>Try Again</button>
        </div>
      );
    }
    return this.props.children;
  }
}

// ── Route protection ─────────────────────────────────────────────────────
const ProtectedRoute = ({ children }) => {
  const token = localStorage.getItem('token');
  if (!isTokenValid(token)) {
    if (token) localStorage.removeItem('token'); // clear stale token
    return <Navigate to="/login" replace />;
  }
  return children;
};

const NARROW_MAX = 900;
const DESKTOP_COLLAPSED_KEY = 'gluetun_gui_sidebar_collapsed_desktop';

function useIsNarrow() {
  const [narrow, setNarrow] = useState(
    () => (typeof window !== 'undefined' ? window.matchMedia(`(max-width: ${NARROW_MAX}px)`).matches : false),
  );

  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${NARROW_MAX}px)`);
    const onChange = () => setNarrow(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return narrow;
}

const Layout = () => {
  const isNarrow = useIsNarrow();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [desktopCollapsed, setDesktopCollapsed] = useState(
    () => (typeof window !== 'undefined' ? localStorage.getItem(DESKTOP_COLLAPSED_KEY) === '1' : false),
  );
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <ProtectedRoute>
      <VpnStatusProvider>
        <div className="layout" style={{ display: 'flex', alignItems: 'stretch', width: '100%', minHeight: '100vh' }}>
          <Sidebar
            isNarrow={isNarrow}
            mobileOpen={mobileOpen}
            setMobileOpen={setMobileOpen}
            desktopCollapsed={desktopCollapsed}
            setDesktopCollapsed={setDesktopCollapsed}
          />
          <div className="app-main-wrapper" style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: '100vh' }}>
            <Topbar
              isNarrow={isNarrow}
              desktopCollapsed={desktopCollapsed}
              onToggleMobileNav={() => setMobileOpen((o) => !o)}
              onOpenCommandPalette={() => setCommandPaletteOpen(true)}
            />
            <main className="main-content" style={{ flex: 1, minWidth: 0 }}>
              <ErrorBoundary>
                <Outlet />
              </ErrorBoundary>
            </main>
          </div>
          {commandPaletteOpen && (
            <CommandPalette onClose={() => setCommandPaletteOpen(false)} />
          )}
        </div>
      </VpnStatusProvider>
    </ProtectedRoute>
  );
};

function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <NotificationsProvider>
          <BrowserRouter>
            <Routes>
              <Route path="/login" element={
                <ErrorBoundary><Login /></ErrorBoundary>
              } />
              <Route element={<Layout />}>
                <Route path="/" element={<Dashboard />} />
                <Route path="/logs" element={<Logs />} />
                <Route path="/settings" element={<Settings />} />
                <Route path="/network" element={<Network />} />
                <Route path="/about" element={<About />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Route>
            </Routes>
          </BrowserRouter>
        </NotificationsProvider>
      </ToastProvider>
    </ThemeProvider>
  );
}

export default App;
