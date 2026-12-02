import { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';

const VpnStatusContext = createContext(null);

export function VpnStatusProvider({ children }) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const isMountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const lastRequestIdRef = useRef(0);

  const fetchStatus = useCallback(async (signal) => {
    const requestId = ++lastRequestIdRef.current;
    try {
      const token = typeof localStorage !== 'undefined' ? localStorage.getItem('token') : null;
      if (!token) {
        if (isMountedRef.current) setLoading(false);
        return;
      }

      const res = await fetch('/api/status', {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      });

      if (signal?.aborted) return;
      if (requestId < lastRequestIdRef.current) return;

      if (res.status === 401 || res.status === 403) {
        if (typeof localStorage !== 'undefined') localStorage.removeItem('token');
        window.location.href = '/login';
        return;
      }

      if (res.ok) {
        const data = await res.json();
        if (requestId < lastRequestIdRef.current) return;

        const envMap = {};
        if (Array.isArray(data.env)) {
          for (const e of data.env) {
            const eq = e.indexOf('=');
            if (eq !== -1) {
              envMap[e.slice(0, eq)] = e.slice(eq + 1);
            }
          }
        }
        data.parsedEnv = envMap;

        if (isMountedRef.current) {
          setStatus(data);
          setError(null);
        }
      } else {
        if (isMountedRef.current) {
          setError(true);
          setStatus((prev) => (prev ? { ...prev, error: true } : { error: true }));
        }
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (isMountedRef.current && requestId >= lastRequestIdRef.current) {
        setError(true);
      }
    } finally {
      if (isMountedRef.current && !signal?.aborted && requestId >= lastRequestIdRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    let timerId = null;

    const poll = async () => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      try {
        await fetchStatus();
      } finally {
        inFlightRef.current = false;
        if (isMountedRef.current) {
          timerId = setTimeout(poll, 3500);
        }
      }
    };

    poll();

    return () => {
      isMountedRef.current = false;
      if (timerId) clearTimeout(timerId);
    };
  }, [fetchStatus]);

  const refreshStatus = useCallback(async () => {
    return fetchStatus();
  }, [fetchStatus]);

  const restartEngine = useCallback(async () => {
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('token') : null;
    const res = await fetch('/api/restart', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    await fetchStatus();
    return res;
  }, [fetchStatus]);

  const isConnected = useMemo(() => {
    return status?.status === 'running';
  }, [status]);

  const lifecycleBusy = useMemo(() => {
    return status?.lifecycle?.busy === true;
  }, [status]);

  const publicIp = useMemo(() => {
    return (
      status?.lastVpnConnectivityCheck?.publicIp ||
      status?.currentSession?.publicIp ||
      status?.currentSession?.enrichedIpInfo?.ip ||
      null
    );
  }, [status]);

  const locationLabel = useMemo(() => {
    const city = status?.currentSession?.city || status?.currentSession?.enrichedIpInfo?.city;
    const country = status?.currentSession?.country || status?.currentSession?.enrichedIpInfo?.country;
    if (city && country) return `${city}, ${country}`;
    if (country) return country;
    if (city) return city;
    return null;
  }, [status]);

  const provider = useMemo(() => {
    return (
      status?.displayProvider ||
      status?.gui?.VPN_SERVICE_PROVIDER ||
      status?.parsedEnv?.VPN_SERVICE_PROVIDER ||
      'Gluetun'
    );
  }, [status]);

  const vpnType = useMemo(() => {
    return (
      status?.gui?.VPN_TYPE ||
      status?.parsedEnv?.VPN_TYPE ||
      'wireguard'
    ).toLowerCase();
  }, [status]);

  const value = useMemo(
    () => ({
      status,
      loading,
      error,
      isConnected,
      lifecycleBusy,
      publicIp,
      locationLabel,
      provider,
      vpnType,
      refreshStatus,
      restartEngine,
    }),
    [
      status,
      loading,
      error,
      isConnected,
      lifecycleBusy,
      publicIp,
      locationLabel,
      provider,
      vpnType,
      refreshStatus,
      restartEngine,
    ],
  );

  return <VpnStatusContext.Provider value={value}>{children}</VpnStatusContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useVpnStatus() {
  const ctx = useContext(VpnStatusContext);
  if (!ctx) {
    throw new Error('useVpnStatus must be used within a VpnStatusProvider');
  }
  return ctx;
}
