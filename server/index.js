const express = require('express');
const cors = require('cors');
const Docker = require('dockerode');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { exec, execFile } = require('child_process');
const https = require('https');
const http = require('http');
const crypto = require('crypto');

const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const app = express();

// Security headers
app.use(helmet({
    contentSecurityPolicy: false, // SPA handles its own CSP
    crossOriginEmbedderPolicy: false,
}));

// CORS — restrict to the configured origin (or localhost in dev)
app.use(cors({
    origin: process.env.CORS_ORIGIN || 'http://localhost:3000',
    credentials: true,
}));

app.use(express.json());

// Rate limiter for the login endpoint — 20 attempts per 15 minutes per IP
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many login attempts. Please wait 15 minutes.' },
});

// Public: lightweight liveness probe for Docker HEALTHCHECK and load balancers
app.get('/api/health', (_req, res) => {
    res.json({ ok: true, ts: Date.now() });
});

// Public: safe metadata for the About page (no secrets)
app.get('/api/about', async (req, res) => {
    try {
        res.json(await getAboutInfo());
    } catch (e) {
        res.status(500).json({ error: e.message || 'Failed to load about info' });
    }
});

// ─── Build / version metadata (for About page) ────────────────────────────────
let cachedAbout = null;
async function getAboutInfo() {
    if (cachedAbout) return cachedAbout;

    const readJson = (p) => {
        try {
            return JSON.parse(fs.readFileSync(p, 'utf8'));
        } catch {
            return null;
        }
    };

    const readText = (p) => {
        try {
            return fs.readFileSync(p, 'utf8');
        } catch {
            return null;
        }
    };

    const parseLatestChangelogRelease = (mdText) => {
        if (!mdText) return null;
        const lines = String(mdText).split(/\r?\n/);
        for (const line of lines) {
            // Skip Unreleased; return the first bracketed version heading.
            // Examples:
            // ## [0.1.0] — 2026-04-19
            // ## [1.2.3]
            const m = line.match(/^##\s+\[(?!Unreleased\])([^\]]+)\]\s*(?:—\s*([0-9]{4}-[0-9]{2}-[0-9]{2}))?/);
            if (!m) continue;
            const version = (m[1] || '').trim();
            const date = (m[2] || '').trim() || null;
            return { version, date, line: line.trim() };
        }
        return null;
    };

    const serverPkg = readJson(path.join(__dirname, 'package.json'));
    // When serving the built SPA, the app package.json is not shipped; best-effort read if present.
    const appPkg = readJson(path.join(__dirname, '..', 'app', 'package.json'));
    // In the runtime image, Dockerfile copies CHANGELOG.md into /usr/src/app/CHANGELOG.md.
    // In a dev checkout, CHANGELOG.md is at repo root (one level above server/).
    const changelogText =
        readText(path.join(__dirname, 'CHANGELOG.md')) ||
        readText(path.join(__dirname, '..', 'CHANGELOG.md')) ||
        null;
    const changelogLatest = parseLatestChangelogRelease(changelogText);

    const env = process.env;
    const info = {
        name: 'gluetun-gui',
        serverVersion: serverPkg?.version || null,
        appVersion: appPkg?.version || null,
        release: env.GLUETUN_GUI_RELEASE || changelogLatest?.version || null,
        changelogLatest: changelogLatest || null,
        git: {
            sha: env.GLUETUN_GUI_GIT_SHA || null,
            ref: env.GLUETUN_GUI_GIT_REF || null,
            committedAt: env.GLUETUN_GUI_GIT_COMMITTED_AT || null,
        },
        build: {
            builtAt: env.GLUETUN_GUI_BUILD_TIME || null,
        },
    };

    const hasGit = !!(info.git.sha || info.git.ref || info.git.committedAt);
    if (!hasGit && fs.existsSync(path.join(__dirname, '..', '.git'))) {
        // Best-effort: if running from a git checkout (dev), try to read current commit.
        const run = (args) =>
            new Promise((resolve) => {
                execFile('git', args, { cwd: path.join(__dirname, '..') }, (err, stdout) => {
                    if (err) return resolve(null);
                    const s = String(stdout || '').trim();
                    resolve(s || null);
                });
            });

        const sha = await run(['rev-parse', 'HEAD']);
        const ref = await run(['rev-parse', '--abbrev-ref', 'HEAD']);
        const committedAt = await run(['log', '-1', '--format=%cI']);

        info.git.sha = sha;
        info.git.ref = ref;
        info.git.committedAt = committedAt;
    }

    cachedAbout = info;
    return info;
}

// ── JWT configuration ─────────────────────────────────────────────────────────────────────────────────
// If JWT_SECRET is not explicitly set, auto-generate a random one and persist it
// to DATA_DIR so it survives server restarts within the same deployment.
// Refusing to start with a hardcoded fallback prevents token-forgery attacks.
function loadOrGenerateJwtSecret() {
    const envVal = process.env.JWT_SECRET && String(process.env.JWT_SECRET).trim();
    if (envVal) return envVal;
    // Try to load a previously generated secret from disk.
    const secretPath = DATA_DIR ? path.join(DATA_DIR, '.jwt_secret') : null;
    if (secretPath) {
        try {
            if (fs.existsSync(secretPath)) {
                const stored = fs.readFileSync(secretPath, 'utf8').trim();
                if (stored.length >= 32) {
                    console.log('[JWT] Loaded persisted JWT secret from disk.');
                    return stored;
                }
            }
        } catch { /* fall through to generate */ }
        // Generate a new random secret and persist it.
        try {
            const { randomBytes } = require('crypto');
            const generated = randomBytes(48).toString('hex');
            fs.writeFileSync(secretPath, generated, { mode: 0o600 });
            console.log('[JWT] Generated new random JWT secret and persisted to disk.');
            return generated;
        } catch (e) {
            console.error('[JWT] Failed to persist JWT secret:', e.message, '— using in-memory only.');
            const { randomBytes } = require('crypto');
            return randomBytes(48).toString('hex');
        }
    }
    // No DATA_DIR — generate in-memory (tokens invalidate on restart).
    console.warn('[JWT] DATA_DIR not set — JWT secret is ephemeral and will change on restart.');
    const { randomBytes } = require('crypto');
    return randomBytes(48).toString('hex');
}

// ─── Data Directory ───────────────────────────────────────────────────────────
// DATA_DIR env var centralises all persistent state under one folder.
// Falls back to legacy paths for backward compatibility.
// Must be declared BEFORE loadOrGenerateJwtSecret() is called.
const DATA_DIR = process.env.DATA_DIR || null;
if (DATA_DIR && !fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    console.log(`[Init] Created data directory: ${DATA_DIR}`);
}
const JWT_SECRET = loadOrGenerateJwtSecret();
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN && String(process.env.JWT_EXPIRES_IN).trim() ? String(process.env.JWT_EXPIRES_IN).trim() : '24h';

const ENV_PATH = DATA_DIR
    ? path.join(DATA_DIR, 'gui-config.env')
    : path.join(__dirname, '.env');
const SESSIONS_PATH = DATA_DIR
    ? path.join(DATA_DIR, 'sessions.json')
    : path.join(__dirname, 'sessions.json');
const GLUETUN_ENV_PATH = DATA_DIR
    ? path.join(DATA_DIR, 'gluetun.env')
    : '/gluetun.env';
const WG_CONFIG_DIR = DATA_DIR
    ? path.join(DATA_DIR, 'wireguard')
    : '/config';
const VPN_CONNECTIVITY_STATE_PATH = DATA_DIR
    ? path.join(DATA_DIR, 'vpn-connectivity-state.json')
    : path.join(__dirname, 'vpn-connectivity-state.json');
const HOMELAB_STATE_PATH = DATA_DIR
    ? path.join(DATA_DIR, 'gui-homelab-state.json')
    : path.join(__dirname, 'gui-homelab-state.json');
const CONFIG_DIFF_HISTORY_PATH = DATA_DIR
    ? path.join(DATA_DIR, 'config-diff-history.json')
    : path.join(__dirname, 'config-diff-history.json');
const RECREATE_BACKUP_PATH = DATA_DIR
    ? path.join(DATA_DIR, 'recreate-backup.json')
    : path.join(__dirname, 'recreate-backup.json');
if (DATA_DIR && !fs.existsSync(WG_CONFIG_DIR)) {
    fs.mkdirSync(WG_CONFIG_DIR, { recursive: true });
}

/** Write file atomically via temp + rename to avoid truncated config on crash. */
function writeFileAtomic(filePath, content) {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    try {
        fs.writeFileSync(tmpPath, content, 'utf8');
        const fd = fs.openSync(tmpPath, 'r');
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fs.renameSync(tmpPath, filePath);
    } catch (e) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        throw e;
    }
}

function cleanupOrphanedTempFiles() {
    const dirs = [DATA_DIR, path.dirname(ENV_PATH), path.dirname(SESSIONS_PATH)].filter(Boolean);
    for (const dir of dirs) {
        try {
            if (!dir || !fs.existsSync(dir)) continue;
            for (const name of fs.readdirSync(dir)) {
                if (!name.includes('.tmp.')) continue;
                const full = path.join(dir, name);
                try {
                    fs.unlinkSync(full);
                    console.log('[Init] Removed orphaned temp file:', name);
                } catch { /* ignore */ }
            }
        } catch { /* ignore */ }
    }
}

// ─── Container lifecycle mutex ────────────────────────────────────────────────
let lifecycleChain = Promise.resolve();
let lifecycleDepth = 0;
let lifecycleBusy = false;
let lifecycleOperation = null;

function getLifecycleState() {
    return { busy: lifecycleBusy, operation: lifecycleOperation };
}

function withLifecycleLock(operation, mode, fn) {
    if (lifecycleDepth > 0) {
        return fn();
    }

    const run = async () => {
        lifecycleDepth += 1;
        lifecycleBusy = true;
        lifecycleOperation = operation;
        try {
            return await fn();
        } finally {
            lifecycleDepth -= 1;
            if (lifecycleDepth <= 0) {
                lifecycleDepth = 0;
                lifecycleBusy = false;
                lifecycleOperation = null;
            }
        }
    };

    if (lifecycleBusy && mode === 'reject') {
        const err = new Error('Container operation in progress');
        err.code = 'LIFECYCLE_BUSY';
        return Promise.reject(err);
    }

    const result = lifecycleChain.then(run, run);
    lifecycleChain = result.then(() => {}, () => {});
    return result;
}

async function waitForContainerRunning(containerId, timeoutMs = 15000) {
    if (!containerId) return false;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const info = await docker.getContainer(containerId).inspect();
            if (info?.State?.Status === 'running') return true;
        } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 500));
    }
    return false;
}

function clearRecreateBackup() {
    try {
        if (fs.existsSync(RECREATE_BACKUP_PATH)) fs.unlinkSync(RECREATE_BACKUP_PATH);
    } catch (e) {
        console.warn('[Recreate] Failed to clear backup:', e.message);
    }
}

async function attemptRecreateRollback(backup, reason) {
    if (!backup?.inspectData) throw new Error('no backup available');
    const inspectData = backup.inspectData;
    const oldConfig = inspectData.Config;
    const hostConfig = inspectData.HostConfig;
    const name = String(inspectData.Name || '').replace(/^\//, '') || 'gluetun';

    console.error(`[Recreate] Attempting rollback after failure: ${reason}`);
    const createOpts = {
        name,
        Image: oldConfig.Image,
        Env: oldConfig.Env,
        ExposedPorts: oldConfig.ExposedPorts,
        HostConfig: { ...hostConfig },
        Labels: oldConfig.Labels,
        Cmd: oldConfig.Cmd,
        Entrypoint: oldConfig.Entrypoint,
        WorkingDir: oldConfig.WorkingDir,
        User: oldConfig.User,
    };
    const rolled = await docker.createContainer(createOpts);
    await rolled.start();
    const running = await waitForContainerRunning(rolled.id, 20000);
    if (!running) throw new Error('rollback container did not reach running state');
    console.log('[Recreate] Rollback container started successfully.');
    return 'restored previous container configuration';
}

cleanupOrphanedTempFiles();

// Migrate legacy files into DATA_DIR if they exist
if (DATA_DIR) {
    const legacyEnv = path.join(__dirname, '.env');
    if (fs.existsSync(legacyEnv) && !fs.existsSync(ENV_PATH)) {
        fs.copyFileSync(legacyEnv, ENV_PATH);
        console.log('[Init] Migrated legacy .env → gui-config.env');
    }
    const legacySessions = path.join(__dirname, 'sessions.json');
    if (fs.existsSync(legacySessions) && !fs.existsSync(SESSIONS_PATH)) {
        fs.copyFileSync(legacySessions, SESSIONS_PATH);
        console.log('[Init] Migrated legacy sessions.json');
    }
}

// ── Bootstrap: seed a placeholder gluetun.env on fresh deploy ─────────────────
// If gluetun.env is absent or has no VPN_SERVICE_PROVIDER, Gluetun exits
// immediately on first boot. Seed a safe placeholder so it stays alive (albeit
// not tunnelling) until the user configures real VPN settings via the GUI.
// The docker-compose entrypoint wrapper does the same at the container level,
// but this covers the case where the GUI container starts first.
if (!fs.existsSync(GLUETUN_ENV_PATH)) {
    const placeholder = [
        '# Placeholder written by gluetun-gui on first boot.',
        '# Open the GUI (port 3000) to configure your real VPN settings.',
        '# This file will be overwritten once you save a configuration.',
        'VPN_SERVICE_PROVIDER=custom',
        'VPN_TYPE=wireguard',
        'WIREGUARD_PRIVATE_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        'WIREGUARD_ADDRESSES=10.0.0.2/32',
        'WIREGUARD_ENDPOINT_IP=127.0.0.1',
        'WIREGUARD_ENDPOINT_PORT=51820',
        'WIREGUARD_PUBLIC_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    ].join('\n') + '\n';
    try {
        fs.writeFileSync(GLUETUN_ENV_PATH, placeholder, 'utf8');
        console.log('[Init] Seeded placeholder gluetun.env — configure VPN via the GUI.');
    } catch (e) {
        console.warn('[Init] Could not seed placeholder gluetun.env:', e.message);
    }
}

console.log(`[Init] ENV_PATH: ${ENV_PATH}`);
console.log(`[Init] SESSIONS_PATH: ${SESSIONS_PATH}`);
console.log(`[Init] GLUETUN_ENV_PATH: ${GLUETUN_ENV_PATH}`);
console.log(`[Init] WG_CONFIG_DIR: ${WG_CONFIG_DIR}`);

// ─── Session Tracking ─────────────────────────────────────────────────────────
let sessions = [];
let currentSession = null;
let lastKnownContainerId = null;
// baselines: { tun0: { rx, tx }, eth0: { rx, tx } } at session start
let sessionBaselines = {};

function loadSessions() {
    try {
        if (fs.existsSync(SESSIONS_PATH)) {
            sessions = JSON.parse(fs.readFileSync(SESSIONS_PATH, 'utf8'));
            // Keep last 100 sessions
            if (sessions.length > 100) sessions = sessions.slice(-100);
            // Find any previously active session and mark it ended (server restart)
            sessions = sessions.map(s => s.active ? { ...s, active: false, endedAt: s.endedAt || new Date().toISOString() } : s);
            saveSessions();
        }
    } catch (e) {
        console.error('[Sessions] Failed to load sessions.json:', e.message);
        sessions = [];
    }
}

function saveSessions() {
    try {
        writeFileAtomic(SESSIONS_PATH, JSON.stringify(sessions, null, 2));
    } catch (e) {
        console.error('[Sessions] Failed to save sessions.json:', e.message);
    }
}

function startNewSession(containerId, startedAt, envVars) {
    // Close previous session
    if (currentSession) {
        currentSession.active = false;
        currentSession.endedAt = new Date().toISOString();
    }

    currentSession = {
        id: `sess_${Date.now()}`,
        containerId,
        startedAt: startedAt || new Date().toISOString(),
        endedAt: null,
        active: true,
        provider: envVars.VPN_SERVICE_PROVIDER || 'unknown',
        vpnType: envVars.VPN_TYPE || 'wireguard',
        region: envVars.SERVER_COUNTRIES || envVars.SERVER_REGIONS || envVars.SERVER_NAMES || 'auto',
        // Best-effort "server" label. For PIA WireGuard + port forwarding we pin SERVER_NAMES.
        server: envVars.SERVER_NAMES ||
            envVars.SERVER_HOSTNAMES ||
            envVars.SERVER_REGIONS ||
            envVars.SERVER_COUNTRIES ||
            envVars.SERVER_CITIES ||
            null,
        // interface-level bytes delta (filled by updateCurrentSession)
        interfaces: {}
    };

    sessions.push(currentSession);
    sessionBaselines = {}; // reset baselines for new session
    saveSessions();
    console.log(`[Sessions] New session started: ${currentSession.id}`);
}

function updateCurrentSessionBandwidth(networks) {
    if (!currentSession || !networks) return;

    const ifaces = Object.keys(networks);
    ifaces.forEach((iface) => {
        const net = networks[iface];
        if (!sessionBaselines[iface]) {
            sessionBaselines[iface] = { rx: net.rx_bytes, tx: net.tx_bytes };
        }
        const rxDelta = Math.max(0, net.rx_bytes - sessionBaselines[iface].rx);
        const txDelta = Math.max(0, net.tx_bytes - sessionBaselines[iface].tx);
        currentSession.interfaces[iface] = { rx: rxDelta, tx: txDelta };
    });

    const now = Date.now();
    if (!currentSession._lastSave || now - currentSession._lastSave > 30000) {
        currentSession._lastSave = now;
        saveSessions();
    }
}

let lastSessionIpEnrichmentAt = 0;
let sessionIpEnrichmentInFlight = false;
const SESSION_IP_ENRICHMENT_INTERVAL_MS = 30000;

async function enrichCurrentSessionFromLogs(force = false) {
    if (!currentSession) return;
    if (sessionIpEnrichmentInFlight) return;

    const now = Date.now();
    if (!force && now - lastSessionIpEnrichmentAt < SESSION_IP_ENRICHMENT_INTERVAL_MS) return;
    if (!force && currentSession.publicIp && currentSession.serverIp && currentSession.location !== 'auto') return;

    sessionIpEnrichmentInFlight = true;
    lastSessionIpEnrichmentAt = now;
    try {
        const containers = await docker.listContainers({ all: true });
        const gluetun = findGluetunEngineContainer(containers);
        if (!gluetun) return;

        let logs = '';
        try {
            const logsStream = await docker.getContainer(gluetun.Id).logs({ follow: false, stdout: true, stderr: true, tail: 300 });
            logs = logsStream.toString('utf8');
        } catch (e) {
            if ((e.message || '').includes('no such container') || e.statusCode === 404) return;
            throw e;
        }

        const serverMatches = logs.match(/Connecting to ([\d\.]+)/g);
        if (serverMatches) {
            const lastServer = serverMatches[serverMatches.length - 1];
            currentSession.serverIp = lastServer.match(/Connecting to ([\d\.]+)/)[1];
        }

        const ipMatches = logs.match(/Public IP address is ([\d\.]+) \((.*?)\s*-\s*source:/g);
        if (ipMatches) {
            const lastIpLog = ipMatches[ipMatches.length - 1];
            const ipExtracted = lastIpLog.match(/Public IP address is ([\d\.]+) \((.*?)\s*-\s*source:/);
            if (ipExtracted) {
                currentSession.publicIp = ipExtracted[1];
                currentSession.location = ipExtracted[2].trim();
            }
        }

        saveSessions();
    } catch (e) {
        if ((e.message || '').includes('no such container') || e.statusCode === 404) return;
        console.error('[Sessions] Error parsing gluetun logs:', e.message);
    } finally {
        sessionIpEnrichmentInFlight = false;
    }
}

function scheduleSessionIpEnrichment(force = false) {
    setTimeout(() => {
        enrichCurrentSessionFromLogs(force).catch((e) => {
            console.error('[Sessions] IP enrichment failed:', e.message);
        });
    }, force ? 2000 : 0);
}

// Load persisted sessions on startup
loadSessions();

// Initialize Docker instance
const docker = new Docker();

// Container name can be overridden via GLUETUN_CONTAINER_NAME for multi-instance setups.
const GLUETUN_CONTAINER_NAME = process.env.GLUETUN_CONTAINER_NAME || 'gluetun';

function findGluetunEngineContainer(containers) {
    // 1. Exact match on GLUETUN_CONTAINER_NAME (configurable, defaults to 'gluetun')
    const exactMatch = containers.find(c =>
        (c.Names || []).some(n => n === `/${GLUETUN_CONTAINER_NAME}`)
    );
    if (exactMatch) return exactMatch;
    // 2. Fallback: any container with 'gluetun' in the name that isn't the GUI
    return containers.find(c =>
        (c.Names || []).some(n => n.toLowerCase().includes('gluetun') && !n.toLowerCase().includes('gui'))
    );
}

// Authentication Middleware
const authenticateToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    // Allow token to be passed via query string for Server-Sent Events (Logs)
    const token = (authHeader && authHeader.split(' ')[1]) || req.query.token;

    if (token == null) {
        console.error(`[Auth] No token provided for ${req.method} ${req.originalUrl}`);
        return res.status(401).json({ error: 'Unauthorized: No token provided' });
    }

    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) {
            console.error(`[Auth] Token verification failed for ${req.method} ${req.originalUrl}:`, err.message);
            return res.status(403).json({ error: `Forbidden: ${err.message}` });
        }
        req.user = user;
        next();
    });
};

// Login Endpoint
app.post('/api/login', loginLimiter, (req, res) => {
    const { password } = req.body;

    // Read GUI_PASSWORD from env file; use .slice(1).join('=') to handle passwords
    // that contain '=' signs (e.g. base64 strings) — fixes audit finding SEC-8.
    let expectedPassword = null;
    if (fs.existsSync(ENV_PATH)) {
        const data = fs.readFileSync(ENV_PATH, 'utf8');
        data.split('\n').forEach(line => {
            if (line.trim().startsWith('GUI_PASSWORD=')) {
                expectedPassword = line.split('=').slice(1).join('=').trim();
            }
        });
    }

    // No password configured — refuse login and direct user to set one.
    if (!expectedPassword) {
        return res.status(403).json({
            error: 'No password is configured. Set GUI_PASSWORD in Settings → Authentication, then restart.',
            needsSetup: true,
        });
    }

    if (password === expectedPassword) {
        const token = jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
        res.json({ token, message: 'Authenticated Successfully' });
    } else {
        res.status(401).json({ error: 'Invalid password' });
    }
});

// All routes below require Authentication
app.get('/api/status', authenticateToken, async (req, res) => {
    try {
        const containers = await docker.listContainers({ all: true });
        const gluetun = findGluetunEngineContainer(containers);

        if (!gluetun) {
            return res.status(404).json({ error: 'Gluetun container not found' });
        }

        const containerInfo = await docker.getContainer(gluetun.Id).inspect();

        // ── Session tracking: detect new container (restart/recreate) ──
        if (containerInfo.State.Status === 'running' && containerInfo.Id !== lastKnownContainerId) {
            lastKnownContainerId = containerInfo.Id;
            const envVars = {};
            (containerInfo.Config.Env || []).forEach(e => {
                const [k, ...rest] = e.split('=');
                envVars[k] = rest.join('=');
            });
            startNewSession(containerInfo.Id, containerInfo.State.StartedAt, envVars);
        }

        const guiEnv = readGuiEnv();
        // Prefer GUI-selected provider label for display (e.g. PIA WireGuard uses VPN_SERVICE_PROVIDER=custom in container)
        const displayProvider = guiEnv.VPN_SERVICE_PROVIDER || null;

        const lastVpnConnectivityCheck = loadVpnConnectivityState();
        let imageUpdate = null;
        try {
            const imgName = containerInfo.Config.Image;
            const localDigest = extractLocalImageDigest(containerInfo);
            const { remoteDigest, error } = await fetchDockerHubManifestDigest(imgName);
            const norm = (d) => (d ? String(d).replace(/^sha256:/i, '').toLowerCase() : '');
            imageUpdate = {
                localDigest,
                remoteDigest: remoteDigest || null,
                updateAvailable: !!(localDigest && remoteDigest && norm(localDigest) !== norm(remoteDigest)),
                checkError: error || null,
                checkedAt: new Date().toISOString(),
            };
        } catch (e) {
            imageUpdate = { checkError: e.message, checkedAt: new Date().toISOString() };
        }

        res.json({
            status: containerInfo.State.Status,
            id: containerInfo.Id,
            env: containerInfo.Config.Env,
            image: containerInfo.Config.Image,
            imageId: containerInfo.Image || null,
            containerName: (containerInfo.Name || '').replace(/^\//, ''),
            startedAt: containerInfo.State.StartedAt,
            currentSession,
            gui: {
                VPN_SERVICE_PROVIDER: guiEnv.VPN_SERVICE_PROVIDER || null,
                VPN_TYPE: guiEnv.VPN_TYPE || null,
                PIA_PORT_FORWARDING: guiEnv.PIA_PORT_FORWARDING || null,
                GUI_QBITTORRENT_ENABLED: guiEnv.GUI_QBITTORRENT_ENABLED || null,
                GUI_QBITTORRENT_DASHBOARD_WIDGET: guiEnv.GUI_QBITTORRENT_DASHBOARD_WIDGET || null,
                GUI_QBITTORRENT_AUTO_BIND_TUN0: guiEnv.GUI_QBITTORRENT_AUTO_BIND_TUN0 || null,
                GUI_SABNZBD_ENABLED: guiEnv.GUI_SABNZBD_ENABLED || null,
                GUI_SABNZBD_DASHBOARD_WIDGET: guiEnv.GUI_SABNZBD_DASHBOARD_WIDGET || null,
            },
            displayProvider,
            lastVpnConnectivityCheck,
            imageUpdate,
            homelab: loadHomelabState(),
            lifecycle: getLifecycleState(),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/metrics', authenticateToken, async (req, res) => {
    try {
        const containers = await docker.listContainers({ all: true });
        const gluetun = findGluetunEngineContainer(containers);

        if (!gluetun) {
            return res.status(404).json({ error: 'Gluetun container not found' });
        }

        const container = docker.getContainer(gluetun.Id);
        const stats = await container.stats({ stream: false });

        // Enrich network interfaces from inside the container.
        // Docker's stats can omit tunnel devices (e.g. tun0) depending on engine/platform.
        try {
            const devExec = await container.exec({ Cmd: ['sh', '-c', 'cat /proc/net/dev 2>/dev/null || true'], AttachStdout: true, AttachStderr: true });
            const devStream = await devExec.start();
            const devText = await collectExecOutput(devStream, 3500);
            const procIfaces = {};
            // /proc/net/dev format:
            // Inter-| Receive ... | Transmit ...
            //  tun0: 123 0 0 0 0 0 0 0 456 0 0 0 0 0 0 0
            for (const line of String(devText || '').split(/\r?\n/)) {
                const m = line.match(/^\s*([^:]+):\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+/);
                if (!m) continue;
                const iface = m[1].trim();
                if (!iface || iface === 'lo') continue;
                const rx = Number(m[2]);
                const tx = Number(m[10]);
                if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
                procIfaces[iface] = { rx_bytes: rx, tx_bytes: tx };
            }
            if (stats && typeof stats === 'object') {
                const merged = { ...(stats.networks || {}) };
                Object.entries(procIfaces).forEach(([iface, v]) => {
                    merged[iface] = { ...(merged[iface] || {}), ...v };
                });
                stats.networks = merged;
            }
        } catch {
            // ignore enrichment errors; base docker stats will still work
        }

        // Bandwidth accounting only — IP enrichment runs on a throttled background task.
        updateCurrentSessionBandwidth(stats.networks);

        res.json(stats);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Session History API ────────────────────────────────────────────────────────
app.get('/api/sessions', authenticateToken, (req, res) => {
    // Return sessions newest-first, strip internal _lastSave field
    const clean = [...sessions].reverse().map(({ _lastSave, ...s }) => s);
    res.json(clean);
});

app.delete('/api/sessions/:id', authenticateToken, (req, res) => {
    const { id } = req.params;
    if (currentSession && currentSession.id === id) {
        return res.status(400).json({ error: 'Cannot delete the active session.' });
    }
    sessions = sessions.filter(s => s.id !== id);
    saveSessions();
    res.json({ message: 'Session deleted.' });
});

app.delete('/api/sessions', authenticateToken, (req, res) => {
    // Clear all except the active one
    sessions = currentSession ? [currentSession] : [];
    saveSessions();
    res.json({ message: 'Session history cleared.' });
});

app.post('/api/restart', authenticateToken, async (req, res) => {
    try {
        await withLifecycleLock('restart', 'queue', async () => {
            const containers = await docker.listContainers({ all: true });
            const gluetun = findGluetunEngineContainer(containers);

            if (!gluetun) {
                const err = new Error('Gluetun container not found');
                err.statusCode = 404;
                throw err;
            }

            const container = docker.getContainer(gluetun.Id);
            await container.restart();
            resetGluetunControlAuthState();
        });
        scheduleSessionIpEnrichment(true);
        res.json({ message: 'Gluetun restarted successfully' });
    } catch (err) {
        const status = err.statusCode || (err.code === 'LIFECYCLE_BUSY' ? 409 : 500);
        res.status(status).json({ error: err.message });
    }
});

app.post('/api/stop', authenticateToken, async (req, res) => {
    try {
        await withLifecycleLock('stop', 'queue', async () => {
            const containers = await docker.listContainers({ all: true });
            const gluetun = findGluetunEngineContainer(containers);

            if (!gluetun) {
                const err = new Error('Gluetun container not found');
                err.statusCode = 404;
                throw err;
            }

            const container = docker.getContainer(gluetun.Id);
            await container.stop();
        });
        res.json({ message: 'Gluetun stopped successfully' });
    } catch (err) {
        const status = err.statusCode || (err.code === 'LIFECYCLE_BUSY' ? 409 : 500);
        res.status(status).json({ error: err.message });
    }
});

app.get('/api/logs', authenticateToken, async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    let logStreams = [];

    try {
        const containers = await docker.listContainers({ all: true });
        
        const mode = String(req.query.mode || '');
        const liveOnly = mode === 'live' || String(req.query.from || '') === 'now';
        let tailN = parseInt(String(req.query.tail || '100'), 10);
        if (!Number.isFinite(tailN) || tailN < 1) tailN = 100;
        if (tailN > 5000) tailN = 5000;
        const logOpts = { follow: true, stdout: true, stderr: true, timestamps: false };
        if (liveOnly) {
            logOpts.since = Math.floor(Date.now() / 1000);
        } else {
            logOpts.tail = tailN;
        }

        const attachStream = async (containerName, prefix) => {
            const cInfo = containers.find(c => c.Names.some(n => n === `/${containerName}`));
            if (!cInfo) {
                res.write(`data: ${JSON.stringify(`[ERROR] ${containerName} container not found`)}\n\n`);
                return;
            }
            const container = docker.getContainer(cInfo.Id);
            const stream = await container.logs(logOpts);
            logStreams.push(stream);
            
            stream.on('data', (chunk) => {
                let payload = chunk;
                if (chunk.length >= 8 && chunk[0] <= 2) {
                    payload = chunk.slice(8);
                }
                const lines = payload.toString('utf8').split('\n');
                for (const line of lines) {
                    if (line.trim()) {
                        res.write(`data: ${JSON.stringify(`[${prefix}] ${line.replace(/\r/g, '')}`)}\n\n`);
                    }
                }
            });
        };

        await attachStream('gluetun', 'VPN');
        await attachStream('gluetun-gui', 'GUI');

        req.on('close', () => {
            logStreams.forEach(s => s.destroy());
        });
    } catch (err) {
        // Destroy any streams that were opened before the error occurred
        logStreams.forEach(s => { try { s.destroy(); } catch { /* ignore */ } });
        res.write(`data: ${JSON.stringify("[ERROR] " + err.message)}\n\n`);
    }
});

async function recreateGluetunContainerCore(newEnvObj) {
    resetGluetunControlAuthState();
    // Write the flat gluetun.env backup file
    const envLines = Object.entries(newEnvObj)
        .filter(([_, v]) => v !== undefined && v !== null && v.toString().trim() !== '' && v !== 'undefined')
        .map(([k, v]) => `${k}=${v}`);
    writeFileAtomic(GLUETUN_ENV_PATH, envLines.join('\n') + '\n');

    // Recreate container via Dockerode
    const containers = await docker.listContainers({ all: true });
    const gluetunInfo = findGluetunEngineContainer(containers);

    if (!gluetunInfo) {
        return 'Gluetun container not found. Restart via docker-compose required.';
    }

    const oldContainer = docker.getContainer(gluetunInfo.Id);
    const inspectData = await oldContainer.inspect().catch(() => null);
    if (!inspectData) return 'Container inspect failed';

    const backupPayload = {
        inspectData,
        newEnvObj,
        envLines,
        savedAt: new Date().toISOString(),
    };
    try {
        writeFileAtomic(RECREATE_BACKUP_PATH, JSON.stringify(backupPayload));
    } catch (e) {
        console.warn('[Recreate] Failed to persist backup snapshot:', e.message);
    }

    const oldGluetunId = gluetunInfo.Id;
    const oldGluetunName = String(inspectData?.Name || '').replace(/^\//, '') || 'gluetun';

    try {
        await oldContainer.stop({ t: 15 }); // 15-second stop timeout before SIGKILL
    } catch (e) {
        if (e.statusCode !== 304 && !String(e.message || '').includes('is not running')) {
            console.warn('[Recreate] stop warning:', e.message);
        }
    }
    try {
        await oldContainer.remove();
    } catch (e) {
        console.warn('[Recreate] remove warning:', e.message);
    }

    const oldConfig = inspectData.Config;
    const hostConfig = inspectData.HostConfig;

    // Keep non-overlapping env vars from old container, add new ones
    const keysToReplace = new Set(Object.keys(newEnvObj));
    let filteredOldEnv = (oldConfig.Env || []).filter(e => !keysToReplace.has(e.split('=')[0]));

    // Drop server params from old config if they were not explicitly passed in the new config
    // NOTE: SERVER_NAMES is preserved if passed in newEnvObj to support PIA custom port forwarding
    const serverParams = ['SERVER_COUNTRIES', 'SERVER_REGIONS', 'SERVER_CITIES', 'SERVER_HOSTNAMES'];
    serverParams.forEach(k => {
        if (!newEnvObj[k]) filteredOldEnv = filteredOldEnv.filter(e => e.split('=')[0] !== k);
    });
    if (!newEnvObj['SERVER_NAMES']) {
        filteredOldEnv = filteredOldEnv.filter(e => e.split('=')[0] !== 'SERVER_NAMES');
    }

    // Drop irrelevant protocol parameters
    if (newEnvObj.VPN_TYPE === 'wireguard') {
        filteredOldEnv = filteredOldEnv.filter(e => !e.split('=')[0].startsWith('OPENVPN_'));
    } else if (newEnvObj.VPN_TYPE === 'openvpn') {
        filteredOldEnv = filteredOldEnv.filter(e => !e.split('=')[0].startsWith('WIREGUARD_'));
    }

    // Drop legacy mullvad, obsolete/legacy env keys, and upgrade OpenVPN 2.6 -> 2.7
    filteredOldEnv = filteredOldEnv
        .map(e => {
            if (e.startsWith('DNS_UPSTREAM_RESOLVERS=') || e.startsWith('DOT_PROVIDERS=')) {
                return e.split('=')[0] + '=' + e.split('=')[1].split(',').map(s => s.trim().toLowerCase() === 'mullvad' ? 'quad9' : s).join(',');
            }
            if (e === 'OPENVPN_VERSION=2.6') {
                return 'OPENVPN_VERSION=2.7';
            }
            return e;
        })
        .filter(e => !e.startsWith('GODEBUG=') && !e.startsWith('BLOCK_SURVEILLANCE=') && !e.startsWith('DOT='));

    const mergedEnv = [...filteredOldEnv, ...envLines];

    const createOpts = {
        name: inspectData.Name.replace(/^\//, ''),
        Image: oldConfig.Image,
        Env: mergedEnv,
        ExposedPorts: oldConfig.ExposedPorts,
        HostConfig: {
            ...hostConfig,
        },
        Labels: oldConfig.Labels,
    };

    let newContainer;
    let newGluetunId;
    try {
        newContainer = await docker.createContainer(createOpts);
        await newContainer.start();
        newGluetunId = newContainer?.id || (await newContainer.inspect().then(i => i.Id).catch(() => null));
        const running = await waitForContainerRunning(newGluetunId, 15000);
        if (!running) {
            throw new Error('new container did not reach running state within 15s');
        }
    } catch (createErr) {
        console.error('[Recreate] create/start failed:', createErr.message);
        try {
            const rollbackMsg = await attemptRecreateRollback(backupPayload, createErr.message);
            throw new Error(`Recreate failed: ${createErr.message}. Rollback: ${rollbackMsg}`);
        } catch (rollbackErr) {
            if (rollbackErr.message.startsWith('Recreate failed:')) throw rollbackErr;
            throw new Error(`Recreate failed: ${createErr.message}. Rollback also failed: ${rollbackErr.message}`);
        }
    }

    // If Gluetun is recreated, any containers sharing its network namespace (container:<oldId>)
    // must also be recreated to attach to the new namespace; restart is not enough.
    try {
        const all = await docker.listContainers({ all: true });
        for (const c of all) {
            if (!c?.Id || c.Id === oldGluetunId) continue;
            const cont = docker.getContainer(c.Id);
            const i = await cont.inspect().catch(() => null);
            const nm = i?.HostConfig?.NetworkMode || '';
            const isOldNetns =
                nm === `container:${oldGluetunId}` ||
                nm === `container:${oldGluetunName}` ||
                (oldGluetunId && typeof nm === 'string' && nm.startsWith('container:') && nm.slice('container:'.length).startsWith(oldGluetunId.slice(0, 12)));
            if (!isOldNetns) continue;
            const name = (i?.Name || '').replace(/^\//, '');
            console.log(`[Startup] Recreating dependent container "${name}" to follow new Gluetun netns.`);
            try { await cont.stop(); } catch (e) { console.warn(`[Recreate] stop "${name}":`, e.message); }
            try { await cont.remove(); } catch (e) { console.warn(`[Recreate] remove "${name}":`, e.message); }

            const newHostConfig = { ...(i.HostConfig || {}) };
            if (newGluetunId) newHostConfig.NetworkMode = `container:${newGluetunId}`;
            const finalHostConfig = sanitizeHostConfigForContainerNetworkMode(newHostConfig);

            const create = {
                name,
                Image: i.Config.Image,
                Env: i.Config.Env,
                Cmd: i.Config.Cmd,
                Entrypoint: i.Config.Entrypoint,
                WorkingDir: i.Config.WorkingDir,
                User: i.Config.User,
                Labels: i.Config.Labels,
                HostConfig: finalHostConfig,
            };
            const nc = await docker.createContainer(create);
            await nc.start();
        }

        // Safety net: if we recreated Gluetun, also recreate known client containers that might be pinned
        // to the previous network namespace even when Docker reports a name-based network mode.
        const pinnedClientNames = new Set(['qbittorrent', 'sabnzbd']);
        for (const c of all) {
            if (!c?.Id || c.Id === oldGluetunId) continue;
            const cont = docker.getContainer(c.Id);
            const i = await cont.inspect().catch(() => null);
            const name = (i?.Name || '').replace(/^\//, '');
            if (!pinnedClientNames.has(name)) continue;
            const nm = i?.HostConfig?.NetworkMode || '';
            if (!String(nm).startsWith('container:')) continue;
            // Already handled by the loop above
            if (
                nm === `container:${oldGluetunId}` ||
                nm === `container:${oldGluetunName}` ||
                (oldGluetunId && typeof nm === 'string' && nm.startsWith('container:') && nm.slice('container:'.length).startsWith(oldGluetunId.slice(0, 12)))
            ) {
                continue;
            }
            console.log(`[Startup] Recreating pinned client "${name}" to ensure it follows Gluetun netns.`);
            try { await cont.stop(); } catch (e) { console.warn(`[Recreate] stop "${name}":`, e.message); }
            try { await cont.remove(); } catch (e) { console.warn(`[Recreate] remove "${name}":`, e.message); }
            const newHostConfig = { ...(i.HostConfig || {}) };
            if (newGluetunId) newHostConfig.NetworkMode = `container:${newGluetunId}`;
            const finalHostConfig = sanitizeHostConfigForContainerNetworkMode(newHostConfig);
            const create = {
                name,
                Image: i.Config.Image,
                Env: i.Config.Env,
                Cmd: i.Config.Cmd,
                Entrypoint: i.Config.Entrypoint,
                WorkingDir: i.Config.WorkingDir,
                User: i.Config.User,
                Labels: i.Config.Labels,
                HostConfig: finalHostConfig,
            };
            const nc = await docker.createContainer(create);
            await nc.start();
        }
    } catch (e) {
        console.warn('[Startup] Dependent netns recreate skipped:', e.message);
    }

    clearRecreateBackup();
    scheduleSessionIpEnrichment(true);
    return 'Gluetun recreated successfully.';
}

async function recreateGluetunContainer(newEnvObj) {
    return withLifecycleLock('recreate', 'queue', () => recreateGluetunContainerCore(newEnvObj));
}

/** Gluetun expects Go duration strings (e.g. 24h, 30m). Bare integers error at parse time. */
function normalizeGluetunUpdaterPeriod(value) {
    if (value === undefined || value === null) return undefined;
    const s = String(value).trim();
    if (s === '') return '';
    if (s === '0') return '0';
    if (/[a-zA-Zµ]+$/.test(s)) return s;
    if (/^-?\d+(\.\d+)?$/.test(s)) return `${s}h`;
    return s;
}

function sanitizeHostConfigForContainerNetworkMode(hostConfig) {
    const hc = { ...(hostConfig || {}) };
    // These conflict with container:... network mode (ports must be published on the target netns container).
    delete hc.PortBindings;
    delete hc.PublishAllPorts;
    delete hc.ExposedPorts;
    return hc;
}

/**
 * Apply the same migrations used by GET /api/config, persisting back to ENV_PATH when needed.
 * Mutates `config` in place.
 */
async function migrateGuiEnvConfigInPlace(config) {
    let didPiaOpenVpnRegionMigrate = false;

    const provL = String(config.VPN_SERVICE_PROVIDER || '').toLowerCase();
    const isPiaOv =
        provL.includes('private internet access') &&
        String(config.VPN_TYPE || '').toLowerCase() === 'openvpn' &&
        config.PIA_OPENVPN_REGIONS;
    if (isPiaOv) {
        try {
            const aliasMap = await getPiaOpenVpnAliasToRegionMap();
            const raw = config.PIA_OPENVPN_REGIONS.split(',').map((s) => s.trim()).filter(Boolean);
            const seen = new Set();
            const normalized = [];
            for (const r of raw) {
                const canon = aliasMap.get(r.toLowerCase());
                if (canon && !seen.has(canon)) {
                    seen.add(canon);
                    normalized.push(canon);
                }
            }
            const joined = normalized.join(',');
            if (joined && joined !== config.PIA_OPENVPN_REGIONS) {
                config.PIA_OPENVPN_REGIONS = joined;
                didPiaOpenVpnRegionMigrate = true;
                console.log('[Config] Migrated PIA OpenVPN selection to Gluetun region labels for GUI + .env');
            }
            if (isPiaOpenVpnPortForwardingEnabled(config) && config.PIA_OPENVPN_REGIONS) {
                const pfSet = await getPiaOpenVpnPfRegionSet();
                const tokens = config.PIA_OPENVPN_REGIONS.split(',').map((s) => s.trim()).filter(Boolean);
                const pfOk = tokens.filter((t) => pfSet.has(t));
                const pfJoined = pfOk.join(',');
                if (pfJoined && pfJoined !== config.PIA_OPENVPN_REGIONS) {
                    config.PIA_OPENVPN_REGIONS = pfJoined;
                    didPiaOpenVpnRegionMigrate = true;
                    const idx = parseInt(config.PIA_REGION_INDEX || '0', 10);
                    if (Number.isNaN(idx) || idx < 0 || idx >= pfOk.length) config.PIA_REGION_INDEX = '0';
                    console.log('[Config] Dropped non-PF PIA OpenVPN regions (port forwarding on); persisted to .env');
                }
            }
        } catch (e) {
            console.warn('[Config] PIA OpenVPN region migrate skipped:', e.message);
        }
    }

    // Migrate deprecated env var names to current Gluetun equivalents before sending to GUI
    const deprecatedMap = {
        VPN_ENDPOINT_IP: config.VPN_TYPE === 'openvpn' ? 'OPENVPN_ENDPOINT_IP' : 'WIREGUARD_ENDPOINT_IP',
        VPN_ENDPOINT_PORT: config.VPN_TYPE === 'openvpn' ? 'OPENVPN_ENDPOINT_PORT' : 'WIREGUARD_ENDPOINT_PORT',
        DOT_PROVIDERS: 'DNS_UPSTREAM_RESOLVERS',
        DNS_ADDRESS: 'DNS_UPSTREAM_PLAIN_ADDRESSES',
        DOT_CACHING: 'DNS_CACHING',
    };
    let didMigrate = false;
    Object.entries(deprecatedMap).forEach(([oldKey, newKey]) => {
        if (config[oldKey]) {
            if (!config[newKey]) config[newKey] = config[oldKey];
            delete config[oldKey];
            didMigrate = true;
        }
    });

    // Ensure DNS_UPSTREAM_PLAIN_ADDRESSES has port suffix
    if (config.DNS_UPSTREAM_PLAIN_ADDRESSES) {
        const fixed = config.DNS_UPSTREAM_PLAIN_ADDRESSES
            .split(',')
            .map((ip) => ip.trim())
            .filter(Boolean)
            .map((ip) => (ip.match(/^(\d{1,3}\.){3}\d{1,3}$/) ? `${ip}:53` : ip))
            .join(',');
        if (fixed !== config.DNS_UPSTREAM_PLAIN_ADDRESSES) {
            config.DNS_UPSTREAM_PLAIN_ADDRESSES = fixed;
            didMigrate = true;
        }
    }

    // Clean spaces and migrate deprecated mullvad DOT provider
    if (config.DNS_UPSTREAM_RESOLVERS) {
        const fixed = config.DNS_UPSTREAM_RESOLVERS
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => (s.toLowerCase() === 'mullvad' ? 'quad9' : s))
            .filter((s, idx, arr) => arr.indexOf(s) === idx)
            .join(',');
        if (fixed !== config.DNS_UPSTREAM_RESOLVERS) {
            config.DNS_UPSTREAM_RESOLVERS = fixed;
            didMigrate = true;
        }
    }

    // Gluetun parses UPDATER_PERIOD with Go duration syntax; bare "12" errors — treat bare numbers as hours
    if (config.UPDATER_PERIOD !== undefined && config.UPDATER_PERIOD !== null && String(config.UPDATER_PERIOD).trim() !== '') {
        const before = String(config.UPDATER_PERIOD).trim();
        const after = normalizeGluetunUpdaterPeriod(config.UPDATER_PERIOD);
        if (after !== before) {
            config.UPDATER_PERIOD = after;
            didMigrate = true;
            console.log('[Config] Migrated UPDATER_PERIOD for Gluetun:', JSON.stringify(before), '→', after);
        }
    }

    // Gluetun >= Alpine 3.24 removed OpenVPN 2.6 (only 2.5 and 2.7 remain)
    if (String(config.OPENVPN_VERSION || '').trim() === '2.6') {
        config.OPENVPN_VERSION = '2.7';
        didMigrate = true;
        console.log('[Config] Migrated OPENVPN_VERSION 2.6 → 2.7 for latest Gluetun');
    }

    // Remove obsolete/legacy DNS flags that warn or disable DNS_SERVER on latest Gluetun
    if (Object.prototype.hasOwnProperty.call(config, 'BLOCK_SURVEILLANCE')) {
        delete config.BLOCK_SURVEILLANCE;
        didMigrate = true;
    }
    if (Object.prototype.hasOwnProperty.call(config, 'DOT')) {
        delete config.DOT;
        didMigrate = true;
    }

    // Persist migrated values back to .env so Gluetun never sees stale/deprecated vars
    if (didMigrate || didPiaOpenVpnRegionMigrate) {
        let newEnv = '';
        for (const [k, v] of Object.entries(config)) {
            if (v !== undefined && v !== null && v.toString().trim() !== '') {
                newEnv += `${k}=${v}\n`;
            }
        }
        writeFileAtomic(ENV_PATH, newEnv);
        console.log('[Config] Migrated env vars and persisted to .env');
    }
}

function readGuiEnvConfigMapFromDisk() {
    if (!fs.existsSync(ENV_PATH)) return {};
    const data = fs.readFileSync(ENV_PATH, 'utf8');
    const config = {};
    data.split('\n').forEach((line) => {
        if (line && line.includes('=')) {
            const parts = line.split('=');
            config[parts[0]] = parts.slice(1).join('=').trim();
        }
    });
    return config;
}

/** Last Gluetun env snapshot + GUI env; GUI keys win. Used so autostart sees creds/material often stored only in `gluetun.env`. */
function readMergedAutostartConfig() {
    const fromGluetun = parseEnvFileToMap(GLUETUN_ENV_PATH);
    const fromGui = readGuiEnvConfigMapFromDisk();
    return { ...fromGluetun, ...fromGui };
}

function looksLikeSavedVpnSettings(config) {
    const c = config || {};
    const hasProvider = !!String(c.VPN_SERVICE_PROVIDER || '').trim();
    if (!hasProvider) return false;

    const vpnType = String(c.VPN_TYPE || '').trim().toLowerCase();
    const pfOn =
        String(c.PIA_PORT_FORWARDING || '').trim().toLowerCase() === 'true' ||
        String(c.PIA_PORT_FORWARDING || '').trim().toLowerCase() === 'on' ||
        String(c.VPN_PORT_FORWARDING || '').trim().toLowerCase() === 'true' ||
        String(c.VPN_PORT_FORWARDING || '').trim().toLowerCase() === 'on';
    const pfProvider = String(c.VPN_PORT_FORWARDING_PROVIDER || '').trim().toLowerCase();
    const needsPiaPfServerName = pfOn && (pfProvider.includes('private internet access') || pfProvider === 'pia');
    if (needsPiaPfServerName && !String(c.SERVER_NAMES || '').trim()) {
        return false;
    }
    const hasOpenVpnCreds = !!String(c.OPENVPN_USER || '').trim() && !!String(c.OPENVPN_PASSWORD || '').trim();
    const hasPiaCreds = !!String(c.PIA_USERNAME || '').trim() && !!String(c.PIA_PASSWORD || '').trim();
    const wgKey = !!String(c.WIREGUARD_PRIVATE_KEY || '').trim();
    const hasWgAddrOrEndpoint =
        wgKey &&
        (!!String(c.WIREGUARD_ADDRESSES || '').trim() ||
            (!!String(c.WIREGUARD_ENDPOINT_IP || '').trim() && !!String(c.WIREGUARD_ENDPOINT_PORT || '').trim()));
    // Key + provider: enough for many WireGuard setups (and matches Gluetun "Save" when UI/env omits addresses)
    const hasWgKeyWithProvider = wgKey && hasProvider && (!vpnType || vpnType === 'wireguard');

    if (vpnType === 'openvpn') {
        return hasOpenVpnCreds || hasPiaCreds;
    }
    if (vpnType === 'wireguard') {
        return hasPiaCreds || hasWgAddrOrEndpoint || hasWgKeyWithProvider;
    }
    // VPN_TYPE missing from files: still autostart if creds/material are obvious
    return hasOpenVpnCreds || hasPiaCreds || hasWgAddrOrEndpoint || hasWgKeyWithProvider;
}

/** Non-secret hints for logs when autostart is skipped */
function describeVpnProfileGap(config) {
    const c = config || {};
    const parts = [];
    if (!String(c.VPN_SERVICE_PROVIDER || '').trim()) parts.push('VPN_SERVICE_PROVIDER empty');
    const vt = String(c.VPN_TYPE || '').trim();
    if (!vt) parts.push('VPN_TYPE empty');
    const pfOn =
        String(c.PIA_PORT_FORWARDING || '').trim().toLowerCase() === 'true' ||
        String(c.PIA_PORT_FORWARDING || '').trim().toLowerCase() === 'on' ||
        String(c.VPN_PORT_FORWARDING || '').trim().toLowerCase() === 'true' ||
        String(c.VPN_PORT_FORWARDING || '').trim().toLowerCase() === 'on';
    const pfProvider = String(c.VPN_PORT_FORWARDING_PROVIDER || '').trim().toLowerCase();
    if (pfOn && (pfProvider.includes('private internet access') || pfProvider === 'pia')) {
        if (!String(c.SERVER_NAMES || '').trim()) parts.push('SERVER_NAMES empty (required for PIA port forwarding)');
    }
    const hasOv = !!String(c.OPENVPN_USER || '').trim() && !!String(c.OPENVPN_PASSWORD || '').trim();
    const hasPia = !!String(c.PIA_USERNAME || '').trim() && !!String(c.PIA_PASSWORD || '').trim();
    const wgKey = !!String(c.WIREGUARD_PRIVATE_KEY || '').trim();
    const wgEp =
        wgKey &&
        (!!String(c.WIREGUARD_ADDRESSES || '').trim() ||
            (!!String(c.WIREGUARD_ENDPOINT_IP || '').trim() && !!String(c.WIREGUARD_ENDPOINT_PORT || '').trim()));
    if (!hasOv && !hasPia && !wgKey) parts.push('no OPENVPN_*, PIA_*, or WIREGUARD_PRIVATE_KEY (merge gui-config.env + gluetun.env)');
    else if (wgKey && !wgEp && !hasPia && !hasOv) parts.push('WireGuard key but no addresses/endpoint and no PIA/OpenVPN creds');
    return parts.join('; ') || 'profile incomplete';
}

function selectPiaWireguardRegionFromConfig(config) {
    const c = config || {};
    const direct = String(c.PIA_REGION || '').trim();
    if (direct) return direct;
    const list = String(c.PIA_WG_REGIONS || c.PIA_REGIONS || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!list.length) return '';
    let idx = parseInt(String(c.PIA_REGION_INDEX || '0'), 10);
    if (!Number.isFinite(idx) || idx < 0) idx = 0;
    if (idx >= list.length) idx = 0;
    return list[idx] || list[0] || '';
}

async function engineContainerRunningState() {
    const containers = await docker.listContainers({ all: true });
    const g = findGluetunEngineContainer(containers);
    if (!g) return { exists: false, running: false, status: null, id: null };
    const inspectData = await docker.getContainer(g.Id).inspect();
    const status = inspectData?.State?.Status || null;
    return { exists: true, running: status === 'running', status, id: g.Id };
}

/** Check if running container is missing proxy settings configured in saved profile */
function shouldAutoReapplyForProxies(mergedConfig, containerEnvMap) {
    const c = mergedConfig || {};
    const running = containerEnvMap || {};

    const autoHttp = String(c.GUI_AUTO_ENABLE_HTTP_PROXY || '').trim().toLowerCase() === 'on';
    const httpWanted = autoHttp || String(c.HTTPPROXY || '').trim().toLowerCase() === 'on';
    const runningHttp = String(running.HTTPPROXY || '').trim().toLowerCase() === 'on';

    if (httpWanted && !runningHttp) {
        return { needsReapply: true, reason: 'HTTP proxy enabled in GUI settings but inactive in running container' };
    }

    const autoSs = String(c.GUI_AUTO_ENABLE_SHADOWSOCKS || '').trim().toLowerCase() === 'on';
    const ssWanted = autoSs || String(c.SHADOWSOCKS || '').trim().toLowerCase() === 'on';
    const runningSs = String(running.SHADOWSOCKS || '').trim().toLowerCase() === 'on';

    if (ssWanted && !runningSs) {
        return { needsReapply: true, reason: 'Shadowsocks proxy enabled in GUI settings but inactive in running container' };
    }

    return { needsReapply: false };
}

app.get('/api/config', authenticateToken, async (req, res) => {
    try {
        if (!fs.existsSync(ENV_PATH)) {
            return res.json({});
        }
        const config = readGuiEnvConfigMapFromDisk();
        await migrateGuiEnvConfigInPlace(config);
        if (!config.GLUETUN_CONTROL_SERVER_API_KEY && config.HTTP_CONTROL_SERVER_AUTH_DEFAULT_ROLE) {
            try {
                const roleStr = String(config.HTTP_CONTROL_SERVER_AUTH_DEFAULT_ROLE).trim().replace(/^['"]|['"]$/g, '');
                const role = JSON.parse(roleStr);
                if (role.auth === 'apikey' && role.apikey) {
                    config.GLUETUN_CONTROL_SERVER_API_KEY = String(role.apikey).trim();
                }
            } catch { /* ignore */ }
        }
        res.json(config);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** Persist GUI .env and recreate Gluetun (same pipeline as POST /api/config). */
async function applyGuiConfiguration(config) {
    resetGluetunControlAuthState();
    // PIA OpenVPN: Gluetun reads OPENVPN_USER/PASSWORD, not PIA_* (those are GUI-only and stripped below).
    const prov = String(config.VPN_SERVICE_PROVIDER || '').toLowerCase();
    const isPia = prov.includes('private internet access');
    const isOpenVpn = String(config.VPN_TYPE || '').toLowerCase() === 'openvpn';
    if (isPia && isOpenVpn) {
        if (!String(config.OPENVPN_USER || '').trim() && config.PIA_USERNAME) {
            config.OPENVPN_USER = config.PIA_USERNAME;
        }
        if (!String(config.OPENVPN_PASSWORD || '').trim() && config.PIA_PASSWORD) {
            config.OPENVPN_PASSWORD = config.PIA_PASSWORD;
        }
        // Never pass generic SERVER_* from the UI into PIA OpenVPN — they are often WireGuard ids (montreal427).
        ['SERVER_REGIONS', 'SERVER_COUNTRIES', 'SERVER_CITIES', 'SERVER_HOSTNAMES', 'SERVER_NAMES'].forEach((k) => {
            delete config[k];
        });
        if (config.PIA_OPENVPN_REGIONS) {
            await sanitizePiaOpenVpnServerSelection(config);
        }
    }

    if (config.UPDATER_PERIOD !== undefined && config.UPDATER_PERIOD !== null && String(config.UPDATER_PERIOD).trim() !== '') {
        const before = String(config.UPDATER_PERIOD).trim();
        const after = normalizeGluetunUpdaterPeriod(config.UPDATER_PERIOD);
        if (after !== before) {
            config.UPDATER_PERIOD = after;
            console.log('[Config] NORMALIZE UPDATER_PERIOD for Gluetun:', JSON.stringify(before), '→', after);
        }
    }

    // Control server auth synchronization
    let parsedControlRole = null;
    if (config.HTTP_CONTROL_SERVER_AUTH_DEFAULT_ROLE) {
        try {
            const roleStr = String(config.HTTP_CONTROL_SERVER_AUTH_DEFAULT_ROLE).trim().replace(/^['"]|['"]$/g, '');
            parsedControlRole = JSON.parse(roleStr);
        } catch { /* ignore */ }
    }
    if (parsedControlRole && parsedControlRole.auth && parsedControlRole.auth !== 'apikey') {
        delete config.GLUETUN_CONTROL_SERVER_API_KEY;
    } else if (config.GLUETUN_CONTROL_SERVER_API_KEY && String(config.GLUETUN_CONTROL_SERVER_API_KEY).trim()) {
        const key = String(config.GLUETUN_CONTROL_SERVER_API_KEY).trim();
        config.GLUETUN_CONTROL_SERVER_API_KEY = key;
        config.HTTP_CONTROL_SERVER_AUTH_DEFAULT_ROLE = JSON.stringify({ auth: 'apikey', apikey: key });
    } else if (parsedControlRole && parsedControlRole.auth === 'apikey' && parsedControlRole.apikey) {
        config.GLUETUN_CONTROL_SERVER_API_KEY = String(parsedControlRole.apikey).trim();
    }

    // DNS: prevent invalid recursion when using plaintext upstream DNS.
    // Plain upstream addresses must not point to the internal DNS listener (127.0.0.1:53).
    const resolverType = String(config.DNS_UPSTREAM_RESOLVER_TYPE || '').trim().toLowerCase();
    if (resolverType === 'plain') {
        const raw = String(config.DNS_UPSTREAM_PLAIN_ADDRESSES || '').trim();
        const toks = raw
            ? raw.split(',').map((s) => s.trim()).filter(Boolean)
            : [];
        const bad = toks.some((t) => /^127\.0\.0\.1(?::53)?$/i.test(t) || /^\[?::1\]?(?::53)?$/i.test(t));
        if (!toks.length || bad) {
            config.DNS_UPSTREAM_PLAIN_ADDRESSES = '1.1.1.1:53,8.8.8.8:53';
            console.log('[Config] Set safe DNS_UPSTREAM_PLAIN_ADDRESSES defaults for plain resolver type.');
        }
        // Plain mode doesn't use named resolvers list.
        if (config.DNS_UPSTREAM_RESOLVERS && String(config.DNS_UPSTREAM_RESOLVERS).trim()) {
            delete config.DNS_UPSTREAM_RESOLVERS;
        }
    }

    // Auto-enable proxy synchronization
    if (config.HTTPPROXY === 'off' && config.GUI_AUTO_ENABLE_HTTP_PROXY === 'on') {
        config.GUI_AUTO_ENABLE_HTTP_PROXY = 'off';
    }
    if (config.SHADOWSOCKS === 'off' && config.GUI_AUTO_ENABLE_SHADOWSOCKS === 'on') {
        config.GUI_AUTO_ENABLE_SHADOWSOCKS = 'off';
    }
    if (config.GUI_AUTO_ENABLE_HTTP_PROXY === 'on') {
        config.HTTPPROXY = 'on';
    }
    if (config.GUI_AUTO_ENABLE_SHADOWSOCKS === 'on') {
        config.SHADOWSOCKS = 'on';
    }

    const beforeGui = parseEnvFileToMap(ENV_PATH);

    let envContent = '';
    for (const [key, value] of Object.entries(config)) {
        if (value !== undefined && value !== null && value.toString().trim() !== '' && value !== 'undefined') {
            envContent += `${key}=${value}\n`;
        }
    }
    writeFileAtomic(ENV_PATH, envContent);

    const guiOnlyKeys = [
        'GUI_PASSWORD',
        'PIA_USERNAME',
        'PIA_PASSWORD',
        'PIA_REGIONS',
        'PIA_WG_REGIONS',
        'PIA_OPENVPN_REGIONS',
        'PIA_ROTATION_RETRIES',
        'PIA_ROTATION_COUNT',
        'PIA_REGION_INDEX',
        'GUI_NOTIFY_WEBHOOK_URL',
        'GUI_NOTIFY_WEBHOOK_SECRET',
        'GUI_NOTIFY_QUIET_ENABLED',
        'GUI_NOTIFY_QUIET_START',
        'GUI_NOTIFY_QUIET_END',
        'GUI_BACKUP_INTERVAL_HOURS',
        'GUI_BACKUP_RETENTION',
        'GUI_DIFF_HISTORY_MAX',
        'GUI_AUTOSTART_GLUETUN',
        'GUI_AUTOSTART_DELAY_MS',
        'GUI_AUTO_ENABLE_HTTP_PROXY',
        'GUI_AUTO_ENABLE_SHADOWSOCKS',
        'GUI_MONITOR_INTERVAL_MS_HEALTHY',
        'GUI_MONITOR_INTERVAL_MS_FAILING',
        'GUI_MONITOR_FAIL_THRESHOLD',
        'GUI_MONITOR_FAIL_THRESHOLD_CONNECTIVITY',
        'GUI_MONITOR_FAIL_THRESHOLD_PORT_FORWARDING',
        'GUI_MONITOR_WARMUP_WIREGUARD_MS',
        'GUI_MONITOR_WARMUP_OPENVPN_MS',
        // Integrations (GUI-only)
        'GUI_QBITTORRENT_ENABLED',
        'GUI_QBITTORRENT_DASHBOARD_WIDGET',
        'GUI_QBITTORRENT_URL',
        'GUI_QBITTORRENT_USERNAME',
        'GUI_QBITTORRENT_PASSWORD',
        'GUI_QBITTORRENT_API_KEY',
        'GUI_QBITTORRENT_INSECURE_TLS',
        'GUI_QBITTORRENT_AUTO_PAUSE_ON_VPN_DOWN',
        'GUI_QBITTORRENT_AUTO_RESUME_ON_VPN_UP',
        'GUI_QBITTORRENT_AUTO_SYNC_PORT_FORWARD',
        'GUI_QBITTORRENT_AUTO_BIND_TUN0',
        'GUI_QBITTORRENT_KILL_SWITCH_ON_VPN_DOWN',
        'GUI_SABNZBD_ENABLED',
        'GUI_SABNZBD_DASHBOARD_WIDGET',
        'GUI_SABNZBD_URL',
        'GUI_SABNZBD_API_KEY',
        'GUI_SABNZBD_INSECURE_TLS',
        'GUI_SABNZBD_AUTO_PAUSE_ON_VPN_DOWN',
        'GUI_SABNZBD_AUTO_RESUME_ON_VPN_UP',
        // Gluetun control server auth (GUI-only overrides)
        'GLUETUN_CONTROL_SERVER_API_KEY',
        'GLUETUN_CONTROL_SERVER_USERNAME',
        'GLUETUN_CONTROL_SERVER_PASSWORD',
    ];
    const gluetunEnv = { ...config };
    guiOnlyKeys.forEach(k => delete gluetunEnv[k]);

    Object.keys(gluetunEnv).forEach(k => {
        const val = gluetunEnv[k];
        if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) {
            delete gluetunEnv[k];
        }
    });

    Object.keys(gluetunEnv).forEach(k => {
        if (gluetunEnv[k] === 'true') gluetunEnv[k] = 'on';
        if (gluetunEnv[k] === 'false') gluetunEnv[k] = 'off';
    });

    const deprecatedMap = {
        'VPN_ENDPOINT_IP':    gluetunEnv.VPN_TYPE === 'openvpn' ? 'OPENVPN_ENDPOINT_IP'    : 'WIREGUARD_ENDPOINT_IP',
        'VPN_ENDPOINT_PORT':  gluetunEnv.VPN_TYPE === 'openvpn' ? 'OPENVPN_ENDPOINT_PORT'  : 'WIREGUARD_ENDPOINT_PORT',
        'DOT_PROVIDERS':      'DNS_UPSTREAM_RESOLVERS',
        'DNS_ADDRESS':        'DNS_UPSTREAM_PLAIN_ADDRESSES',
        'DOT_CACHING':        'DNS_CACHING',
    };
    Object.entries(deprecatedMap).forEach(([oldKey, newKey]) => {
        if (gluetunEnv[oldKey] && !gluetunEnv[newKey]) {
            gluetunEnv[newKey] = gluetunEnv[oldKey];
        }
        delete gluetunEnv[oldKey];
    });

    if (gluetunEnv.DNS_UPSTREAM_PLAIN_ADDRESSES) {
        gluetunEnv.DNS_UPSTREAM_PLAIN_ADDRESSES = gluetunEnv.DNS_UPSTREAM_PLAIN_ADDRESSES
            .split(',')
            .map(ip => ip.trim())
            .map(ip => {
                if (ip && ip.match(/^(\d{1,3}\.){3}\d{1,3}$/)) {
                    return `${ip}:53`;
                }
                return ip;
            })
            .join(',');
    }

    if (gluetunEnv.DNS_UPSTREAM_RESOLVERS) {
        gluetunEnv.DNS_UPSTREAM_RESOLVERS = gluetunEnv.DNS_UPSTREAM_RESOLVERS
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
            .map(s => s.toLowerCase() === 'mullvad' ? 'quad9' : s)
            .filter((s, idx, arr) => arr.indexOf(s) === idx)
            .join(',');
    }

    if (String(gluetunEnv.OPENVPN_VERSION || '').trim() === '2.6') {
        gluetunEnv.OPENVPN_VERSION = '2.7';
    }

    // Ensure Gluetun's built-in DNS server stays enabled when DNS_UPSTREAM_RESOLVER_TYPE is set;
    // do not emit legacy DOT=on/off (in latest Gluetun, DOT is an alias for DNS_SERVER, not resolver type).
    if (gluetunEnv.DNS_UPSTREAM_RESOLVER_TYPE && !gluetunEnv.DNS_SERVER) {
        gluetunEnv.DNS_SERVER = 'on';
    }

    if (gluetunEnv.WIREGUARD_ADDRESSES) {
        const addrs = gluetunEnv.WIREGUARD_ADDRESSES.split(',').map(a => a.trim());
        let ipv4 = addrs.find(a => a.includes('.'));
        if (!ipv4) ipv4 = addrs[0];
        if (ipv4 && !ipv4.includes('/')) ipv4 += '/32';
        gluetunEnv.WIREGUARD_ADDRESSES = ipv4;
    }

    ['FIREWALL', 'FIREWALL_DEBUG', 'BLOCK_SURVEILLANCE', 'DOT'].forEach(k => delete gluetunEnv[k]);

    if (gluetunEnv.VPN_SERVICE_PROVIDER === 'private internet access' && gluetunEnv.VPN_TYPE === 'wireguard') {
        gluetunEnv.VPN_SERVICE_PROVIDER = 'custom';
    }

    if ((gluetunEnv.VPN_SERVICE_PROVIDER || '').toLowerCase() === 'custom') {
        const genericFilters = ['SERVER_COUNTRIES', 'SERVER_REGIONS', 'SERVER_CITIES', 'SERVER_HOSTNAMES'];
        genericFilters.forEach(k => delete gluetunEnv[k]);
        if (!config.SERVER_NAMES) delete gluetunEnv.SERVER_NAMES;
    }

    if (gluetunEnv.VPN_TYPE === 'wireguard') {
        Object.keys(gluetunEnv).forEach(k => {
            if (k.startsWith('OPENVPN_')) delete gluetunEnv[k];
        });

        // Only inject the PIA-specific port forwarding credentials/provider when the GUI is configured for PIA.
        // For other providers (ProtonVPN / Perfect Privacy / PrivateVPN), Gluetun implements VPN_PORT_FORWARDING natively
        // and setting VPN_PORT_FORWARDING_PROVIDER to PIA breaks it.
        if (isPia && (gluetunEnv.PIA_PORT_FORWARDING === 'on' || gluetunEnv.VPN_PORT_FORWARDING === 'on')) {
            const apiUser = config.PIA_USERNAME || config.OPENVPN_USER;
            const apiPass = config.PIA_PASSWORD || config.OPENVPN_PASSWORD;
            if (apiUser && apiPass) {
                // Respect an explicit override if the user set it.
                if (!gluetunEnv.VPN_PORT_FORWARDING_PROVIDER) {
                    gluetunEnv.VPN_PORT_FORWARDING_PROVIDER = 'private internet access';
                }
                gluetunEnv.VPN_PORT_FORWARDING_USERNAME = apiUser;
                gluetunEnv.VPN_PORT_FORWARDING_PASSWORD = apiPass;
            }
        }
    } else if (gluetunEnv.VPN_TYPE === 'openvpn') {
        Object.keys(gluetunEnv).forEach(k => {
            if (k.startsWith('WIREGUARD_')) delete gluetunEnv[k];
        });

        if ((gluetunEnv.VPN_SERVICE_PROVIDER || '').toLowerCase().includes('private internet access')) {
            ['SERVER_REGIONS', 'SERVER_COUNTRIES', 'SERVER_CITIES', 'SERVER_HOSTNAMES', 'SERVER_NAMES'].forEach((k) => {
                delete gluetunEnv[k];
            });
            if (config.PIA_OPENVPN_REGIONS) {
                const regions = config.PIA_OPENVPN_REGIONS.split(',').map(s => s.trim()).filter(Boolean);
                let activeIndex = parseInt(config.PIA_REGION_INDEX || '0', 10);
                if (isNaN(activeIndex) || activeIndex < 0 || activeIndex >= regions.length) activeIndex = 0;

                if (regions.length > 0) {
                    gluetunEnv.SERVER_REGIONS = regions[activeIndex];
                    console.log(`[Config] Injected SERVER_REGIONS=${gluetunEnv.SERVER_REGIONS} from PIA_OPENVPN_REGIONS index ${activeIndex}`);
                }
            }
        }
    }

    const beforeGluetun = parseEnvFileToMap(GLUETUN_ENV_PATH);
    const containerDiff = computeConfigDiff(beforeGluetun, gluetunEnv);
    const recreateMessage = await recreateGluetunContainer(gluetunEnv);
    const afterGui = parseEnvFileToMap(ENV_PATH);
    const guiChanges = computeConfigDiff(beforeGui, afterGui);
    if (guiChanges.length) appendConfigDiffHistory(guiChanges);
    mergeHomelabState({ lastConfigSaveAt: new Date().toISOString() });
    return {
        message: recreateMessage,
        containerDiff,
        guiChangeCount: guiChanges.length,
    };
}

function getGuiIntegrationConfig() {
    const c = readGuiEnvConfigMapFromDisk();
    return {
        qbittorrent: {
            enabled: String(c.GUI_QBITTORRENT_ENABLED || '').trim().toLowerCase() === 'on',
            url: String(c.GUI_QBITTORRENT_URL || '').trim(),
            username: String(c.GUI_QBITTORRENT_USERNAME || '').trim(),
            password: String(c.GUI_QBITTORRENT_PASSWORD || '').trim(),
            apiKey: String(c.GUI_QBITTORRENT_API_KEY || '').trim(),
            insecureTls: String(c.GUI_QBITTORRENT_INSECURE_TLS || '').trim().toLowerCase() === 'on',
            autoPauseOnVpnDown: String(c.GUI_QBITTORRENT_AUTO_PAUSE_ON_VPN_DOWN || '').trim().toLowerCase() === 'on',
            autoResumeOnVpnUp: String(c.GUI_QBITTORRENT_AUTO_RESUME_ON_VPN_UP || '').trim().toLowerCase() === 'on',
            autoSyncPortForward: String(c.GUI_QBITTORRENT_AUTO_SYNC_PORT_FORWARD || '').trim().toLowerCase() === 'on',
            autoBindTun0: String(c.GUI_QBITTORRENT_AUTO_BIND_TUN0 || '').trim().toLowerCase() === 'on',
            killSwitchOnVpnDown: String(c.GUI_QBITTORRENT_KILL_SWITCH_ON_VPN_DOWN || '').trim().toLowerCase() === 'on',
        },
        sabnzbd: {
            enabled: String(c.GUI_SABNZBD_ENABLED || '').trim().toLowerCase() === 'on',
            url: String(c.GUI_SABNZBD_URL || '').trim(),
            apiKey: String(c.GUI_SABNZBD_API_KEY || '').trim(),
            insecureTls: String(c.GUI_SABNZBD_INSECURE_TLS || '').trim().toLowerCase() === 'on',
            autoPauseOnVpnDown: String(c.GUI_SABNZBD_AUTO_PAUSE_ON_VPN_DOWN || '').trim().toLowerCase() === 'on',
            autoResumeOnVpnUp: String(c.GUI_SABNZBD_AUTO_RESUME_ON_VPN_UP || '').trim().toLowerCase() === 'on',
        },
    };
}

async function qbittorrentLoginCookie({ baseUrl, username, password, insecureTls }) {
    const u = String(baseUrl || '').replace(/\/+$/, '');
    if (!u) throw new Error('qBittorrent URL is empty');
    const loginUrl = `${u}/api/v2/auth/login`;
    const body = new URLSearchParams();
    body.set('username', username || '');
    body.set('password', password || '');

    const isHttps = loginUrl.startsWith('https://');
    const agent = isHttps && insecureTls ? new https.Agent({ rejectUnauthorized: false }) : undefined;
    const res = await fetch(loginUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        ...(agent ? { agent } : {}),
    });
    const txt = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`qBittorrent login failed (${res.status})${txt ? `: ${txt}` : ''}`);
    if (!String(txt || '').toLowerCase().includes('ok')) {
        throw new Error(`qBittorrent login rejected${txt ? `: ${txt}` : ''}`);
    }
    // Node fetch may expose Set-Cookie via getSetCookie() (preferred) or a merged set-cookie header.
    let setCookie = '';
    try {
        if (typeof res.headers.getSetCookie === 'function') {
            const arr = res.headers.getSetCookie();
            setCookie = Array.isArray(arr) ? arr.join('\n') : String(arr || '');
        } else {
            setCookie = res.headers.get('set-cookie') || '';
        }
    } catch {
        setCookie = res.headers.get('set-cookie') || '';
    }
    const m = String(setCookie || '').match(/SID=[^;]+/);
    // Some setups disable auth or use a reverse proxy that strips Set-Cookie.
    // If login succeeded but we got no SID cookie, proceed without a cookie.
    return { cookie: m ? m[0] : null, agent };
}

async function qbittorrentFetch({ baseUrl, path: p, method = 'GET', cookie, agent, form, apiKey, insecureTls }) {
    const u = String(baseUrl || '').replace(/\/+$/, '');
    const url = `${u}${p.startsWith('/') ? p : `/${p}`}`;
    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    else if (cookie) headers.cookie = cookie;
    let body = undefined;
    if (form) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = form;
    }
    if (!agent) {
        const isHttps = url.startsWith('https://');
        agent = isHttps && insecureTls ? new https.Agent({ rejectUnauthorized: false }) : undefined;
    }
    const res = await fetch(url, { method, headers, body, ...(agent ? { agent } : {}) });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`qBittorrent request failed (${res.status})${text ? `: ${text}` : ''}`);
    return text;
}

async function qbittorrentRequest(q, { path: p, method = 'GET', form }) {
    if (q.apiKey) {
        return await qbittorrentFetch({ baseUrl: q.url, path: p, method, apiKey: q.apiKey, insecureTls: q.insecureTls, form });
    }
    const { cookie, agent } = await qbittorrentLoginCookie({
        baseUrl: q.url,
        username: q.username,
        password: q.password,
        insecureTls: q.insecureTls,
    });
    return await qbittorrentFetch({ baseUrl: q.url, path: p, method, cookie, agent, form });
}

async function qbittorrentPauseAll(q) {
    const form = new URLSearchParams();
    form.set('hashes', 'all');
    await qbittorrentRequest(q, { path: '/api/v2/torrents/pause', method: 'POST', form });
}

async function qbittorrentResumeAll(q) {
    const form = new URLSearchParams();
    form.set('hashes', 'all');
    await qbittorrentRequest(q, { path: '/api/v2/torrents/resume', method: 'POST', form });
}

async function qbittorrentApplySafeDefaults(q) {
    // NOTE: We intentionally do NOT touch category save paths here (user requested).
    const prefs = {
        anonymous_mode: true,
        dht: false,
        pex: false,
        lsd: false,
        upnp: false,
        natpmp: false,
        random_port: false,
        // Keep existing port unless user uses "Sync forwarded port".
    };
    const form = new URLSearchParams();
    form.set('json', JSON.stringify(prefs));
    await qbittorrentRequest(q, { path: '/api/v2/app/setPreferences', method: 'POST', form });
    return prefs;
}

async function qbittorrentSetListenPort(q, port) {
    const prefs = { listen_port: port };
    const form = new URLSearchParams();
    form.set('json', JSON.stringify(prefs));
    await qbittorrentRequest(q, { path: '/api/v2/app/setPreferences', method: 'POST', form });
    return prefs;
}

async function qbittorrentEnsureBindTun0(q, preferences) {
    if (!q.autoBindTun0) return { changed: false };
    const cur = preferences && typeof preferences === 'object' ? preferences : {};
    const curIf = String(cur.current_network_interface ?? cur.net_interface ?? '').trim();
    const curBindIp = String(cur.current_interface_address ?? cur.net_bind_ip ?? '').trim();
    let desiredIf = 'tun0';
    try {
        const containers = await docker.listContainers({ all: true });
        const gluetun = findGluetunEngineContainer(containers);
        if (gluetun) {
            const container = docker.getContainer(gluetun.Id);
            const devExec = await container.exec({ Cmd: ['sh', '-c', 'cat /proc/net/dev 2>/dev/null || true'], AttachStdout: true, AttachStderr: true });
            const devStream = await devExec.start();
            const devText = await collectExecOutput(devStream, 3500);
            const hasWg0 = /^\s*wg0:/m.test(devText);
            const hasTun0 = /^\s*tun0:/m.test(devText);
            if (hasWg0) desiredIf = 'wg0';
            else if (hasTun0) desiredIf = 'tun0';
        }
    } catch {
        // if detection fails, fall back to tun0
    }

    if (curIf === desiredIf && curBindIp === '') return { changed: false, desiredIf };

    // qBittorrent preference keys differ by version; set both legacy and current keys.
    const prefs = {
        current_network_interface: desiredIf,
        current_interface_name: desiredIf,
        current_interface_address: '',
        net_interface: desiredIf,
        net_bind_ip: '',
    };
    const form = new URLSearchParams();
    form.set('json', JSON.stringify(prefs));
    await qbittorrentRequest(q, { path: '/api/v2/app/setPreferences', method: 'POST', form });
    console.log(`[Integrations][qBittorrent] auto-bind applied: ${desiredIf}`);
    return { changed: true, desiredIf };
}

async function qbittorrentSetNetworkInterface(q, ifaceName) {
    const prefs = {
        current_network_interface: ifaceName,
        current_interface_name: ifaceName,
        current_interface_address: '',
        net_interface: ifaceName,
        net_bind_ip: '',
    };
    const form = new URLSearchParams();
    form.set('json', JSON.stringify(prefs));
    await qbittorrentRequest(q, { path: '/api/v2/app/setPreferences', method: 'POST', form });
    return prefs;
}

let lastQbitAutoConnected = null;
let lastQbitAutoActionAtMs = 0;
let lastQbitKillSwitchApplied = false;
async function maybeAutoManageQbittorrentOnVpnTransition(connected) {
    const { qbittorrent: q } = getGuiIntegrationConfig();
    if (!q.enabled) {
        lastQbitAutoConnected = connected;
        return;
    }
    if (!q.url || ((!q.username || !q.password) && !q.apiKey)) {
        lastQbitAutoConnected = connected;
        return;
    }
    const now = Date.now();
    // Debounce: avoid repeated actions during flapping.
    // BUG 27: do NOT update lastQbitAutoConnected here — updating it during the
    // debounce early-return causes transitions within the 5s window to be lost.
    // e.g. VPN goes down then recovers in <5s: lastQbitAutoConnected was set to
    // true during the debounce so the reconnect event would be silently dropped.
    if (now - lastQbitAutoActionAtMs < 5000) {
        return;
    }

    const prev = lastQbitAutoConnected;
    lastQbitAutoConnected = connected;
    if (prev === null) return;
    if (prev === connected) return;

    try {
        if (!connected && q.killSwitchOnVpnDown && !lastQbitKillSwitchApplied) {
            await qbittorrentSetNetworkInterface(q, 'lo');
            lastQbitKillSwitchApplied = true;
            lastQbitAutoActionAtMs = now;
            console.log('[Integrations][qBittorrent] Kill switch applied: bound to lo (VPN down).');
        }
        if (!connected && q.autoPauseOnVpnDown) {
            await qbittorrentPauseAll(q);
            lastQbitAutoActionAtMs = now;
            console.log('[Integrations][qBittorrent] Auto-paused torrents (VPN down).');
        }
        if (connected && q.autoResumeOnVpnUp) {
            await qbittorrentResumeAll(q);
            lastQbitAutoActionAtMs = now;
            console.log('[Integrations][qBittorrent] Auto-resumed torrents (VPN recovered).');
        }
        if (connected && q.killSwitchOnVpnDown && lastQbitKillSwitchApplied) {
            // Restore safe tunnel binding when VPN is back.
            const prefsRaw = await qbittorrentRequest(q, { path: '/api/v2/app/preferences' });
            let preferences = null;
            try { preferences = JSON.parse(prefsRaw); } catch { preferences = null; }
            const r = await qbittorrentEnsureBindTun0(q, preferences);
            if (r?.changed) {
                console.log('[Integrations][qBittorrent] Kill switch released: bound back to tunnel (VPN up).');
            }
            lastQbitKillSwitchApplied = false;
            lastQbitAutoActionAtMs = now;
        }
        if (connected && q.autoBindTun0) {
            // Enforce safe binding when VPN is up so qBittorrent won't leak.
            const prefsRaw = await qbittorrentRequest(q, { path: '/api/v2/app/preferences' });
            let preferences = null;
            try { preferences = JSON.parse(prefsRaw); } catch { preferences = null; }
            const r = await qbittorrentEnsureBindTun0(q, preferences);
            if (r?.changed) {
                lastQbitAutoActionAtMs = now;
                console.log('[Integrations][qBittorrent] Auto-bound interface on VPN up.');
            }
        }
    } catch (e) {
        console.warn('[Integrations][qBittorrent] Auto-manage failed:', e.message);
    }
}

let lastQbitAutoSyncedPort = null;
let lastQbitAutoSyncAtMs = 0;
async function maybeAutoSyncQbittorrentForwardedPort(newPort) {
    const { qbittorrent: q } = getGuiIntegrationConfig();
    if (!q.enabled || !q.autoSyncPortForward) return;
    if (!q.url || ((!q.username || !q.password) && !q.apiKey)) return;
    const port = Number(newPort);
    if (!Number.isFinite(port) || port <= 0) return;

    const now = Date.now();
    if (now - lastQbitAutoSyncAtMs < 8000) return;
    if (lastQbitAutoSyncedPort === port) return;

    try {
        await qbittorrentSetListenPort(q, port);
        lastQbitAutoSyncedPort = port;
        lastQbitAutoSyncAtMs = now;
        console.log('[Integrations][qBittorrent] auto-sync listen_port ->', port);
    } catch (e) {
        console.warn('[Integrations][qBittorrent] auto-sync failed:', e.message);
    }
}

function sabBuildApiUrl(baseUrl, apiKey, params) {
    const u = String(baseUrl || '').replace(/\/+$/, '');
    if (!u) throw new Error('SABnzbd URL is empty');
    const p = new URLSearchParams({
        output: 'json',
        apikey: apiKey || '',
        ...params,
    });
    return `${u}/api?${p.toString()}`;
}

async function sabFetchJson(s, params) {
    const url = sabBuildApiUrl(s.url, s.apiKey, params);
    const isHttps = url.startsWith('https://');
    const agent = isHttps && s.insecureTls ? new https.Agent({ rejectUnauthorized: false }) : undefined;
    const res = await fetch(url, { method: 'GET', ...(agent ? { agent } : {}) });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`SABnzbd request failed (${res.status})${text ? `: ${text}` : ''}`);
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        throw new Error('SABnzbd returned non-JSON response');
    }
    // SAB returns {status:false,error:"..."} on errors
    if (json && json.status === false && (json.error || json.message)) {
        throw new Error(String(json.error || json.message));
    }
    return json;
}

async function sabPause(s) {
    await sabFetchJson(s, { mode: 'pause' });
}

async function sabResume(s) {
    await sabFetchJson(s, { mode: 'resume' });
}

let lastSabAutoConnected = null;
let lastSabAutoActionAtMs = 0;
async function maybeAutoManageSabnzbdOnVpnTransition(connected) {
    const { sabnzbd: s } = getGuiIntegrationConfig();
    if (!s.enabled) {
        lastSabAutoConnected = connected;
        return;
    }
    if (!s.url || !s.apiKey) {
        lastSabAutoConnected = connected;
        return;
    }
    const now = Date.now();
    if (now - lastSabAutoActionAtMs < 5000) {
        lastSabAutoConnected = connected;
        return;
    }
    const prev = lastSabAutoConnected;
    lastSabAutoConnected = connected;
    if (prev === null) return;
    if (prev === connected) return;

    try {
        if (!connected && s.autoPauseOnVpnDown) {
            await sabPause(s);
            lastSabAutoActionAtMs = now;
            console.log('[Integrations][SABnzbd] Auto-paused downloads (VPN down).');
        }
        if (connected && s.autoResumeOnVpnUp) {
            await sabResume(s);
            lastSabAutoActionAtMs = now;
            console.log('[Integrations][SABnzbd] Auto-resumed downloads (VPN recovered).');
        }
    } catch (e) {
        console.warn('[Integrations][SABnzbd] Auto-manage failed:', e.message);
    }
}

function parseEnvImportText(raw) {
    const config = {};
    const lines = String(raw).replace(/\r\n/g, '\n').split('\n');
    for (const line of lines) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const eq = t.indexOf('=');
        if (eq === -1) continue;
        const key = t.slice(0, eq).trim();
        const val = t.slice(eq + 1);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            throw new Error(`Invalid env key: ${key}`);
        }
        config[key] = val;
    }
    if (Object.keys(config).length === 0) {
        throw new Error('No KEY=value pairs found in import.');
    }
    return config;
}

function redactEnvTextForExport(text) {
    const exact = /^(GUI_PASSWORD|PIA_PASSWORD|OPENVPN_PASSWORD|WIREGUARD_PRIVATE_KEY|WIREGUARD_PRESHARED_KEY|OPENVPN_KEY_PASSPHRASE|VPN_PORT_FORWARDING_PASSWORD|HTTPPROXY_PASSWORD|SHADOWSOCKS_PASSWORD|PUBLICIP_API_TOKEN|UPDATER_PROTONVPN_PASSWORD|OPENVPN_KEY|OPENVPN_ENCRYPTED_KEY|OPENVPN_CERT|GLUETUN_CONTROL_SERVER_API_KEY|GLUETUN_CONTROL_SERVER_PASSWORD|HTTP_CONTROL_SERVER_AUTH_DEFAULT_ROLE)$/i;
    const loose = /PASSWORD|_SECRET$|_TOKEN$|PRIVATE_KEY|PRESHARED/i;
    return text.split('\n').map(line => {
        const t = line.trim();
        if (!t || t.startsWith('#')) return line;
        const eq = line.indexOf('=');
        if (eq === -1) return line;
        const key = line.slice(0, eq).trim();
        if (exact.test(key) || loose.test(key)) {
            return `${key}=__REDACTED__`;
        }
        return line;
    }).join('\n');
}

function shouldRedactKeyForDiff(key) {
    const exact = /^(GUI_PASSWORD|PIA_PASSWORD|OPENVPN_PASSWORD|WIREGUARD_PRIVATE_KEY|WIREGUARD_PRESHARED_KEY|OPENVPN_KEY_PASSPHRASE|VPN_PORT_FORWARDING_PASSWORD|HTTPPROXY_PASSWORD|SHADOWSOCKS_PASSWORD|PUBLICIP_API_TOKEN|UPDATER_PROTONVPN_PASSWORD|OPENVPN_KEY|OPENVPN_ENCRYPTED_KEY|OPENVPN_CERT|GUI_NOTIFY_WEBHOOK_SECRET|GLUETUN_CONTROL_SERVER_API_KEY|GLUETUN_CONTROL_SERVER_PASSWORD|HTTP_CONTROL_SERVER_AUTH_DEFAULT_ROLE)$/i;
    const loose = /PASSWORD|_SECRET$|_TOKEN$|PRIVATE_KEY|PRESHARED/i;
    return exact.test(key) || loose.test(key);
}

function parseEnvFileToMap(envPath) {
    const o = {};
    if (!fs.existsSync(envPath)) return o;
    fs.readFileSync(envPath, 'utf8').split('\n').forEach((line) => {
        // BUG 2/3: do NOT .trim() the value — silently strips intentional whitespace (e.g. passwords with spaces)
        const raw = line.replace(/\r$/, ''); // strip CR only
        if (raw && raw.includes('=')) {
            const parts = raw.split('=');
            o[parts[0]] = parts.slice(1).join('=');
        }
    });
    return o;
}

function computeConfigDiff(currentFlat, proposedFlat) {
    const keys = new Set([...Object.keys(currentFlat || {}), ...Object.keys(proposedFlat || {})]);
    const changes = [];
    for (const k of keys) {
        if (k.startsWith('_')) continue;
        const a = currentFlat[k] !== undefined && currentFlat[k] !== null ? String(currentFlat[k]) : '';
        const b = proposedFlat[k] !== undefined && proposedFlat[k] !== null ? String(proposedFlat[k]) : '';
        if (a === b) continue;
        changes.push({
            key: k,
            before: shouldRedactKeyForDiff(k) ? (a ? '__REDACTED__' : '') : a,
            after: shouldRedactKeyForDiff(k) ? (b ? '__REDACTED__' : '') : b,
        });
    }
    changes.sort((x, y) => x.key.localeCompare(y.key));
    return changes;
}

function loadVpnConnectivityState() {
    try {
        if (!fs.existsSync(VPN_CONNECTIVITY_STATE_PATH)) return null;
        return JSON.parse(fs.readFileSync(VPN_CONNECTIVITY_STATE_PATH, 'utf8'));
    } catch (e) {
        return null;
    }
}

function loadHomelabState() {
    try {
        if (!fs.existsSync(HOMELAB_STATE_PATH)) return {};
        const j = JSON.parse(fs.readFileSync(HOMELAB_STATE_PATH, 'utf8'));
        return j && typeof j === 'object' ? j : {};
    } catch {
        return {};
    }
}

function mergeHomelabState(patch) {
    try {
        const cur = loadHomelabState();
        const next = { ...cur, ...patch };
        writeFileAtomic(HOMELAB_STATE_PATH, JSON.stringify(next, null, 2));
    } catch (e) {
        console.error('[Homelab] Failed to persist state:', e.message);
    }
}

function setStartupAutoConnectStatus(patch) {
    const safe = patch && typeof patch === 'object' ? patch : {};
    mergeHomelabState({
        startupAutoConnect: {
            ...(loadHomelabState().startupAutoConnect || {}),
            ...safe,
            at: new Date().toISOString(),
        },
    });
}

function appendConfigDiffHistory(changes) {
    if (!DATA_DIR || !changes || !changes.length) return;
    const gui = readGuiEnv();
    const max = Math.min(200, Math.max(5, parseInt(String(gui.GUI_DIFF_HISTORY_MAX || '30'), 10) || 30));
    let arr = [];
    try {
        if (fs.existsSync(CONFIG_DIFF_HISTORY_PATH)) {
            arr = JSON.parse(fs.readFileSync(CONFIG_DIFF_HISTORY_PATH, 'utf8'));
        }
    } catch {
        arr = [];
    }
    if (!Array.isArray(arr)) arr = [];
    arr.push({
        at: new Date().toISOString(),
        changeCount: changes.length,
        changes,
    });
    arr = arr.slice(-max);
    writeFileAtomic(CONFIG_DIFF_HISTORY_PATH, JSON.stringify(arr, null, 2));
}

function parseHmToMinutes(s) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
    if (!m) return null;
    const h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
}

function isWebhookQuietNow(gui) {
    const raw = String(gui.GUI_NOTIFY_QUIET_ENABLED || '').toLowerCase();
    if (!['on', 'true', '1', 'yes'].includes(raw)) return false;
    const start = parseHmToMinutes(gui.GUI_NOTIFY_QUIET_START || '22:00');
    const end = parseHmToMinutes(gui.GUI_NOTIFY_QUIET_END || '07:00');
    if (start === null || end === null) return false;
    const now = new Date();
    const cur = now.getHours() * 60 + now.getMinutes();
    if (start === end) return false;
    if (start < end) return cur >= start && cur < end;
    return cur >= start || cur < end;
}

function pruneOldBackups(backupsDir, retention) {
    try {
        if (!fs.existsSync(backupsDir)) return;
        const files = fs
            .readdirSync(backupsDir)
            .filter((f) => f.endsWith('.tar.gz'))
            .map((f) => {
                const p = path.join(backupsDir, f);
                const st = fs.statSync(p);
                return { p, f, m: st.mtimeMs };
            })
            .sort((a, b) => b.m - a.m);
        for (let i = retention; i < files.length; i++) {
            fs.unlinkSync(files[i].p);
        }
    } catch (e) {
        console.error('[Backup] Prune failed:', e.message);
    }
}

function runDataBackup() {
    return new Promise((resolve) => {
        if (!DATA_DIR) {
            resolve({ ok: false, error: 'DATA_DIR not set' });
            return;
        }
        const backupsDir = path.join(DATA_DIR, 'backups');
        try {
            if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });
        } catch (e) {
            resolve({ ok: false, error: e.message });
            return;
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
        const filename = `gluetun-gui-backup-${stamp}.tar.gz`;
        const outPath = path.join(backupsDir, filename);
        const members = [];
        for (const rel of ['gui-config.env', 'sessions.json', 'vpn-connectivity-state.json', 'gluetun.env',
            // BUG 25: also back up config change history and homelab state so a full
            // restore doesn't silently lose config diff history or last backup/webhook info.
            'config-diff-history.json', 'homelab-state.json']) {
            if (fs.existsSync(path.join(DATA_DIR, rel))) members.push(rel);
        }
        if (fs.existsSync(path.join(DATA_DIR, 'wireguard'))) members.push('wireguard');
        if (members.length === 0) {
            resolve({ ok: false, error: 'No files to back up' });
            return;
        }
        const gui = readGuiEnv();
        const retention = Math.min(500, Math.max(1, parseInt(String(gui.GUI_BACKUP_RETENTION || '10'), 10) || 10));
        const args = ['-czf', outPath, '-C', DATA_DIR, ...members];
        execFile('tar', args, { timeout: 120000 }, (err) => {
            if (err) {
                mergeHomelabState({ lastBackupError: err.message, lastBackupAt: new Date().toISOString() });
                resolve({ ok: false, error: err.message });
                return;
            }
            pruneOldBackups(backupsDir, retention);
            const at = new Date().toISOString();
            mergeHomelabState({
                lastBackupAt: at,
                lastBackupError: null,
                lastBackupFile: filename,
            });
            resolve({ ok: true, filename, path: outPath, savedAt: at });
        });
    });
}

function saveVpnConnectivityState(obj) {
    try {
        writeFileAtomic(VPN_CONNECTIVITY_STATE_PATH, JSON.stringify(obj, null, 2));
        mergeHomelabState({
            lastVpnConnectivityProbeAt: obj.at || new Date().toISOString(),
        });
    } catch (e) {
        console.error('[VPN-Check] Failed to persist state:', e.message);
    }
}

let imageDigestCache = { at: 0, imageRef: null, remoteDigest: null, error: null };

function extractLocalImageDigest(inspect) {
    const digests = inspect?.RepoDigests || [];
    const cfgImg = inspect?.Config?.Image || '';
    const base = cfgImg.includes(':') && !cfgImg.endsWith(':latest') ? cfgImg.split(':')[0] : cfgImg.replace(/:latest$/, '');
    const match = digests.find((d) => base && d.startsWith(base.split('@')[0])) || digests[0];
    const m = match && match.match(/(sha256:[a-f0-9]{64})/i);
    if (m) return m[1];
    const id = inspect?.Image || '';
    const m2 = typeof id === 'string' && id.includes('sha256:') ? id.match(/(sha256:[a-f0-9]{64})/i) : null;
    return m2 ? m2[1] : null;
}

function parseImageRepoAndTag(imageStr) {
    if (!imageStr || typeof imageStr !== 'string') return null;
    let s = imageStr.replace(/^docker\.io\//, '');
    const at = s.indexOf('@');
    if (at !== -1) s = s.slice(0, at);
    const lastColon = s.lastIndexOf(':');
    const lastSlash = s.lastIndexOf('/');
    const hasTag = lastColon > lastSlash;
    const repo = hasTag ? s.slice(0, lastColon) : s;
    const tag = hasTag ? s.slice(lastColon + 1) : 'latest';
    return { repo, tag };
}

async function fetchDockerHubManifestDigest(imageStr) {
    const parsed = parseImageRepoAndTag(imageStr);
    if (!parsed) return { remoteDigest: null, error: 'bad-image' };
    const { repo, tag } = parsed;
    const scopeRepo = repo.split('/')[0];
    if (scopeRepo.includes('.')) {
        return { remoteDigest: null, error: 'non-docker-hub-registry' };
    }
    const now = Date.now();
    const cacheKey = `${repo}:${tag}`;
    if (
        imageDigestCache.imageRef === cacheKey &&
        now - imageDigestCache.at < 3600000 &&
        imageDigestCache.remoteDigest
    ) {
        return { remoteDigest: imageDigestCache.remoteDigest, error: imageDigestCache.error };
    }
    try {
        const token = await new Promise((resolve, reject) => {
            const scope = encodeURIComponent(`repository:${repo}:pull`);
            const u = `https://auth.docker.io/token?service=registry.docker.io&scope=${scope}`;
            https.get(u, (r) => {
                let d = '';
                r.on('data', (c) => (d += c));
                r.on('end', () => {
                    try {
                        resolve(JSON.parse(d).token);
                    } catch (e) {
                        reject(e);
                    }
                });
            }).on('error', reject);
        });
        const digest = await new Promise((resolve, reject) => {
            const opts = {
                hostname: 'registry-1.docker.io',
                path: `/v2/${repo}/manifests/${encodeURIComponent(tag)}`,
                headers: {
                    Authorization: `Bearer ${token}`,
                    Accept: 'application/vnd.docker.distribution.manifest.v2+json',
                },
            };
            https.get(opts, (r) => {
                let body = '';
                r.on('data', (c) => (body += c));
                r.on('end', () => {
                    const dh = r.headers['docker-content-digest'];
                    if (r.statusCode === 200 && dh) resolve(dh);
                    else reject(new Error(`registry HTTP ${r.statusCode}`));
                });
            }).on('error', reject);
        });
        imageDigestCache = { at: now, imageRef: cacheKey, remoteDigest: digest, error: null };
        return { remoteDigest: digest, error: null };
    } catch (e) {
        imageDigestCache = { at: now, imageRef: cacheKey, remoteDigest: null, error: e.message };
        return { remoteDigest: null, error: e.message };
    }
}

const NOTIFY_THROTTLE_MS = 120000;
let notifyWebhookLastByEvent = {};
let lastMissingContainerWebhookAt = 0;

function notifyWebhook(event, payload) {
    const gui = readGuiEnv();
    const url = String(gui.GUI_NOTIFY_WEBHOOK_URL || '').trim();
    if (!url) return;
    if (isWebhookQuietNow(gui)) {
        console.log('[Notify] Webhook suppressed (quiet hours):', event);
        return;
    }
    const now = Date.now();
    if (event === 'gluetun_container_missing') {
        if (now - lastMissingContainerWebhookAt < 5 * 60 * 1000) return;
        lastMissingContainerWebhookAt = now;
    } else {
        const t = notifyWebhookLastByEvent[event] || 0;
        if (now - t < NOTIFY_THROTTLE_MS) return;
        notifyWebhookLastByEvent[event] = now;
    }
    let u;
    try {
        u = new URL(url);
    } catch (e) {
        console.error('[Notify] Invalid GUI_NOTIFY_WEBHOOK_URL:', e.message);
        return;
    }
    const secret = String(gui.GUI_NOTIFY_WEBHOOK_SECRET || '').trim();
    const body = JSON.stringify({
        event,
        source: 'gluetun-gui',
        timestamp: new Date().toISOString(),
        ...(payload && typeof payload === 'object' ? payload : {}),
    });
    const opts = {
        method: 'POST',
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
        },
    };
    if (secret) opts.headers.Authorization = `Bearer ${secret}`;
    const lib = u.protocol === 'https:' ? https : http;
    const reqOut = lib.request(opts, (resOut) => {
        const code = resOut.statusCode || 0;
        const ok = code >= 200 && code < 300;
        mergeHomelabState({
            lastWebhook: {
                at: new Date().toISOString(),
                ok,
                event,
                statusCode: code,
                error: null,
            },
        });
        // BUG 8: drain the response body and swallow errors so an unexpected stream
        // error doesn't throw an uncaught 'error' event that could crash Node.
        resOut.on('error', () => {});
        resOut.resume();
    });
    reqOut.on('error', (e) => {
        console.error('[Notify] Webhook error:', e.message);
        mergeHomelabState({
            lastWebhook: {
                at: new Date().toISOString(),
                ok: false,
                event,
                statusCode: null,
                error: e.message,
            },
        });
    });
    reqOut.write(body);
    reqOut.end();
    console.log('[Notify] POST webhook:', event);
}

app.post('/api/config/preview-diff', authenticateToken, (req, res) => {
    try {
        const current = parseEnvFileToMap(ENV_PATH);
        const proposed = req.body && typeof req.body === 'object' ? req.body : {};
        const changes = computeConfigDiff(current, proposed);
        res.json({ changes, changeCount: changes.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/config/diff-history', authenticateToken, (req, res) => {
    try {
        if (!fs.existsSync(CONFIG_DIFF_HISTORY_PATH)) {
            return res.json({ entries: [] });
        }
        const raw = JSON.parse(fs.readFileSync(CONFIG_DIFF_HISTORY_PATH, 'utf8'));
        const entries = Array.isArray(raw) ? raw : [];
        res.json({ entries });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/config/export', authenticateToken, (req, res) => {
    try {
        if (!fs.existsSync(ENV_PATH)) {
            return res.status(404).json({ error: 'No saved GUI configuration file yet.' });
        }
        let text = fs.readFileSync(ENV_PATH, 'utf8');
        if (req.query.redact === '1' || req.query.redact === 'true') {
            text = redactEnvTextForExport(text);
        }
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="gluetun-gui-config.env"');
        res.send(text.endsWith('\n') ? text : `${text}\n`);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/config/import', authenticateToken, async (req, res) => {
    try {
        const { envText, dryRun } = req.body || {};
        if (!envText || typeof envText !== 'string') {
            return res.status(400).json({ error: 'Body must include envText (string).' });
        }
        const config = parseEnvImportText(envText);
        if (dryRun) {
            return res.json({ ok: true, keyCount: Object.keys(config).length });
        }
        const out = await applyGuiConfiguration(config);
        res.json({
            message: `Imported and saved. ${out.message}`,
            keyCount: Object.keys(config).length,
            containerDiff: out.containerDiff,
            guiChangeCount: out.guiChangeCount,
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

app.post('/api/config', authenticateToken, async (req, res) => {
    try {
        const out = await applyGuiConfiguration(req.body);
        res.json({
            message: `Settings saved to .env. ${out.message}`,
            containerDiff: out.containerDiff,
            guiChangeCount: out.guiChangeCount,
        });
    } catch (err) {
        const status = err.code === 'LIFECYCLE_BUSY' ? 409 : 500;
        res.status(status).json({ error: err.message });
    }
});

// ── Shared Servers Caching Logic ───────────────────────────────────────────
const GLUETUN_SERVERS_CACHE_TTL_MS = 86400000;
const gluetunProviderServersCache = new Map();
const fetchGluetunProviderInFlight = new Map();

function normalizeGluetunProviderKey(provider) {
    const key = String(provider || '').trim().toLowerCase();
    if (!key) return '';
    return key === 'pia' ? 'private internet access' : key;
}

/**
 * Fetch per-provider server data from qdm12/gluetun-servers (used by Gluetun v3.41+).
 * Returns `{ servers: [...] }` or `null` if the provider file does not exist (404).
 */
async function fetchGluetunProviderServers(provider) {
    const key = normalizeGluetunProviderKey(provider);
    if (!key) return null;

    const cached = gluetunProviderServersCache.get(key);
    if (cached && Date.now() - cached.fetchedAt < GLUETUN_SERVERS_CACHE_TTL_MS) {
        return cached.data;
    }
    if (fetchGluetunProviderInFlight.has(key)) {
        return fetchGluetunProviderInFlight.get(key);
    }

    const promise = new Promise((resolve, reject) => {
        const url = `https://raw.githubusercontent.com/qdm12/gluetun-servers/main/pkg/servers/${encodeURIComponent(key)}.json`;
        const opts = {
            headers: { 'User-Agent': 'gluetun-gui/1.0 (+https://github.com/passteque/gluetun)' },
        };
        const req = https.get(url, opts, (res) => {
            if (res.statusCode === 404) {
                res.resume();
                gluetunProviderServersCache.set(key, { data: null, fetchedAt: Date.now() });
                return resolve(null);
            }
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`Failed to fetch servers for ${key} (HTTP ${res.statusCode})`));
            }
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    if (!parsed || !Array.isArray(parsed.servers)) {
                        return reject(new Error(`Invalid server list payload for ${key}`));
                    }
                    gluetunProviderServersCache.set(key, { data: parsed, fetchedAt: Date.now() });
                    resolve(parsed);
                } catch (e) {
                    reject(e);
                }
            });
        }).on('error', reject);
        req.setTimeout(20000, () => { req.destroy(new Error(`fetchGluetunProviderServers(${key}) timeout after 20s`)); });
    }).finally(() => {
        fetchGluetunProviderInFlight.delete(key);
    });

    fetchGluetunProviderInFlight.set(key, promise);
    return promise;
}

function isPiaProviderName(provider) {
    return String(provider || '').trim().toLowerCase() === 'private internet access';
}

/**
 * Lowercased alias (Gluetun `server_name`, optional `name`, or region label) → canonical PIA OpenVPN **region**
 * string for `SERVER_REGIONS`. Gluetun validates PIA OpenVPN against these region labels, not internal hostnames.
 */
async function getPiaOpenVpnAliasToRegionMap() {
    const providerData = await fetchGluetunProviderServers('private internet access');
    const map = new Map();
    if (!providerData?.servers) return map;
    for (const s of providerData.servers) {
        if (s.vpn && s.vpn !== 'openvpn') continue;
        const region = s.region;
        if (!region || typeof region !== 'string') continue;
        map.set(region.toLowerCase(), region);
        if (s.server_name) map.set(String(s.server_name).toLowerCase(), region);
        if (s.name) map.set(String(s.name).toLowerCase(), region);
    }
    return map;
}

/** Regions that have at least one PIA OpenVPN server with `port_forward: true` in Gluetun's server list (matches Gluetun's PF-only filter). */
async function getPiaOpenVpnPfRegionSet() {
    const providerData = await fetchGluetunProviderServers('private internet access');
    const regions = new Set();
    if (!providerData?.servers) return regions;
    for (const s of providerData.servers) {
        if (s.vpn && s.vpn !== 'openvpn') continue;
        if (s.port_forward === true && s.region) regions.add(s.region);
    }
    return regions;
}

function isPiaOpenVpnPortForwardingEnabled(config) {
    return (
        config.VPN_PORT_FORWARDING === 'on' ||
        config.PIA_PORT_FORWARDING === 'true' ||
        config.PIA_PORT_FORWARDING === 'on'
    );
}

/**
 * Normalize PIA_OPENVPN_REGIONS to Gluetun region labels (deduped). Accepts legacy `server_name` tokens (e.g. berlin422).
 */
async function sanitizePiaOpenVpnServerSelection(config) {
    const raw = (config.PIA_OPENVPN_REGIONS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (raw.length === 0) return;

    let aliasToRegion;
    try {
        aliasToRegion = await getPiaOpenVpnAliasToRegionMap();
    } catch (e) {
        console.error('[Config] PIA OpenVPN sanitize: servers.json fetch failed:', e.message);
        throw new Error(
            'Could not load Gluetun server list to validate PIA OpenVPN servers. Check network, then save again.',
        );
    }
    if (aliasToRegion.size === 0) {
        throw new Error('Gluetun servers.json contained no PIA OpenVPN servers.');
    }

    const normalized = [];
    const seen = new Set();
    for (const r of raw) {
        const canon = aliasToRegion.get(r.toLowerCase());
        if (canon && !seen.has(canon)) {
            seen.add(canon);
            normalized.push(canon);
        }
    }

    const dropped = raw.filter((r) => !aliasToRegion.has(r.toLowerCase()));
    if (dropped.length) {
        console.warn('[Config] Removed invalid PIA OpenVPN token(s) (not in Gluetun list):', dropped.join(', '));
    }

    if (normalized.length === 0) {
        throw new Error(
            'PIA OpenVPN failover list has no valid Gluetun regions. Use labels such as "DE Berlin" or legacy server codes from servers.json. ' +
                'WireGuard region IDs (e.g. montreal427) are not valid for OpenVPN. Fetch the list in Settings and save.',
        );
    }

    if (isPiaOpenVpnPortForwardingEnabled(config)) {
        let pfRegions;
        try {
            pfRegions = await getPiaOpenVpnPfRegionSet();
        } catch (e) {
            console.error('[Config] PIA OpenVPN PF region list failed:', e.message);
            throw new Error('Could not load Gluetun server list for port-forwarding regions. Check network, then save again.');
        }
        const pfFiltered = normalized.filter((r) => pfRegions.has(r));
        const droppedPf = normalized.filter((r) => !pfRegions.has(r));
        if (droppedPf.length) {
            console.warn(
                '[Config] Removed PIA OpenVPN region(s) with no OpenVPN port-forwarding servers in Gluetun data (VPN port forwarding is on):',
                droppedPf.join(', '),
            );
        }
        if (pfFiltered.length === 0) {
            throw new Error(
                'VPN port forwarding is enabled, but none of your selected regions have PIA OpenVPN servers marked for port forwarding in Gluetun. ' +
                    'US state regions are often missing that flag—try CA Montreal, DE Berlin, NL Netherlands, etc., turn off port forwarding, or use PIA WireGuard for US + PF.',
            );
        }
        normalized.length = 0;
        normalized.push(...pfFiltered);
    }

    config.PIA_OPENVPN_REGIONS = normalized.join(',');
    let idx = parseInt(config.PIA_REGION_INDEX || '0', 10);
    if (Number.isNaN(idx) || idx < 0 || idx >= normalized.length) {
        config.PIA_REGION_INDEX = '0';
    }
}

app.get('/api/helpers/servers', authenticateToken, async (req, res) => {
    try {
        const { provider: providerRaw, vpnType, country, region, portForwardOnly } = req.query;
        const provider = typeof providerRaw === 'string' ? providerRaw : Array.isArray(providerRaw) ? providerRaw[0] : '';
        if (!provider) {
            console.warn('[ServerList] /api/helpers/servers: rejected (missing provider)');
            return res.status(400).json({ error: 'Missing provider' });
        }

        console.log(
            '[ServerList] /api/helpers/servers request:',
            JSON.stringify({
                provider,
                vpnType: vpnType || null,
                portForwardOnly: portForwardOnly === '1' || portForwardOnly === 'true' || false,
                country: country || null,
                region: region || null,
            }),
        );

        const result = {
            countries: new Set(),
            regions: new Set(),
            cities: new Set(),
            hostnames: new Set(),
            server_names: new Set()
        };

        // Standardize VPN type if not provided, else filter dynamically
        const targetVpnType = vpnType === 'wireguard' ? 'wireguard' : 'openvpn';

        // PIA WireGuard relies natively on the API since it's dynamic
        if (isPiaProviderName(provider) && targetVpnType === 'wireguard') {
            const data = await new Promise((resolve, reject) => {
                https.get('https://serverlist.piaservers.net/vpninfo/servers/v6', (resp) => {
                    let raw = '';
                    resp.on('data', chunk => raw += chunk);
                    resp.on('end', () => resolve(raw));
                }).on('error', reject);
            });
            const jsonStr = data.split('\n')[0];
            const parsed = JSON.parse(jsonStr);
            const regions = parsed.regions.filter(r => !r.offline);
            const offline = parsed.regions.length - regions.length;
            console.log(
                `[ServerList] /api/helpers/servers: PIA WireGuard → ${regions.length} online regions from PIA API (${offline} offline skipped)`,
            );
            return res.json({
                countries: [],
                regions: regions.map(r => r.name).sort((a, b) => a.localeCompare(b)),
                cities: [],
                hostnames: [],
                server_names: regions.map(r => r.id).sort()
            });
        }

        // Fetch per-provider server list from qdm12/gluetun-servers
        const providerData = await fetchGluetunProviderServers(provider);
        if (!providerData) {
            console.warn(`[ServerList] /api/helpers/servers: unknown provider (no gluetun-servers match): "${provider}"`);
            return res.json({
                countries: [],
                regions: [],
                cities: [],
                hostnames: [],
                server_names: [],
                unknownProvider: true,
            });
        }

        // PIA OpenVPN: Gluetun `SERVER_REGIONS` must be human-readable region labels (e.g. "DE Berlin"), not `server_name` (e.g. berlin422).
        if (isPiaProviderName(provider) && targetVpnType === 'openvpn') {
            const pfOnly = portForwardOnly === '1' || portForwardOnly === 'true';
            const filterCountries = country ? country.split(',').map((c) => c.trim().toLowerCase()) : null;
            const filterRegions = region ? region.split(',').map((r) => r.trim().toLowerCase()) : null;
            const countrySet = new Set();
            const regionSet = new Set();
            for (const s of providerData.servers) {
                if (s.vpn && s.vpn !== 'openvpn') continue;
                if (pfOnly && s.port_forward !== true) continue;
                if (s.country) countrySet.add(s.country);
                const countryMatch =
                    !filterCountries || (s.country && filterCountries.includes(s.country.toLowerCase()));
                const regionMatch =
                    !filterRegions || (s.region && filterRegions.includes(s.region.toLowerCase()));
                if (countryMatch && regionMatch && s.region) regionSet.add(s.region);
            }
            const regionsSorted = Array.from(regionSet).sort((a, b) => a.localeCompare(b));
            console.log(
                `[ServerList] /api/helpers/servers: PIA OpenVPN → ${regionsSorted.length} region labels from Gluetun servers.json` +
                    (pfOnly ? ' (port-forward filter on)' : ''),
            );
            return res.json({
                countries: Array.from(countrySet).sort((a, b) => a.localeCompare(b)),
                regions: regionsSorted,
                cities: [],
                hostnames: [],
                server_names: regionsSorted,
            });
        }

        // Support cascading filters: ?country=X restricts regions/cities/hostnames/names
        // ?region=Y further restricts cities/hostnames/names
        const filterCountries = country ? country.split(',').map(c => c.trim().toLowerCase()) : null;
        const filterRegions = region ? region.split(',').map(r => r.trim().toLowerCase()) : null;

        providerData.servers.forEach(s => {
            if (s.vpn && s.vpn !== targetVpnType) return;

            // Always collect all countries (unfiltered)
            if (s.country) result.countries.add(s.country);

            // Filter regions by selected countries
            const countryMatch = !filterCountries || (s.country && filterCountries.includes(s.country.toLowerCase()));
            if (s.region && countryMatch) result.regions.add(s.region);

            // Filter cities/hostnames/names by selected countries AND regions
            const regionMatch = !filterRegions || (s.region && filterRegions.includes(s.region.toLowerCase()));
            if (countryMatch && regionMatch) {
                if (s.city) result.cities.add(s.city);
                if (s.hostname) result.hostnames.add(s.hostname);
                if (s.server_name) result.server_names.add(s.server_name);
                if (s.name) result.server_names.add(s.name);
            }
        });

        const payload = {
            countries: Array.from(result.countries).sort((a, b) => a.localeCompare(b)),
            regions: Array.from(result.regions).sort((a, b) => a.localeCompare(b)),
            cities: Array.from(result.cities).sort((a, b) => a.localeCompare(b)),
            hostnames: Array.from(result.hostnames).sort((a, b) => a.localeCompare(b)),
            server_names: Array.from(result.server_names).sort((a, b) => a.localeCompare(b))
        };
        console.log(
            `[ServerList] /api/helpers/servers: ${provider} / ${targetVpnType} → countries=${payload.countries.length} regions=${payload.regions.length} cities=${payload.cities.length} hostnames=${payload.hostnames.length} server_names=${payload.server_names.length}`,
        );
        res.json(payload);
    } catch (err) {
        console.error('[ServerList] /api/helpers/servers failed:', err.message, err.stack || '');
        res.status(500).json({ error: 'Failed to fetch server data' });
    }
});

// ── GUI .env helpers (PIA failover / rotation) ───────────────────────────────
function readGuiEnv() {
    const o = {};
    if (!fs.existsSync(ENV_PATH)) return o;
    fs.readFileSync(ENV_PATH, 'utf8').split('\n').forEach(line => {
        // BUG 2/3: do NOT .trim() the value — silently strips intentional whitespace (e.g. passwords with spaces)
        const raw = line.replace(/\r$/, ''); // strip CR only
        if (raw && raw.includes('=')) {
            const parts = raw.split('=');
            o[parts[0]] = parts.slice(1).join('=');
        }
    });
    return o;
}

function writeGuiEnv(obj) {
    let s = '';
    for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined && v !== null && v.toString().trim() !== '') s += `${k}=${v}\n`;
    }
    writeFileAtomic(ENV_PATH, s);
}

/** Integer from `gui-config.env`, else process.env, else default (clamped). */
function getGuiSettingInt(key, def, min, max) {
    const gui = readGuiEnv();
    const g = gui[key];
    if (g !== undefined && g !== null && String(g).trim() !== '') {
        const n = parseInt(String(g), 10);
        if (Number.isFinite(n)) return Math.min(max, Math.max(min, n));
    }
    const e = process.env[key];
    if (e !== undefined && e !== null && String(e).trim() !== '') {
        const n = parseInt(String(e), 10);
        if (Number.isFinite(n)) return Math.min(max, Math.max(min, n));
    }
    return Math.min(max, Math.max(min, def));
}

function getMonitorFailThreshold() {
    return getGuiSettingInt('GUI_MONITOR_FAIL_THRESHOLD', 3, 1, 20);
}

function getMonitorConnectivityFailThreshold() {
    // Backward compatible: GUI_MONITOR_FAIL_THRESHOLD applies to both if the new key is unset.
    const legacy = getGuiSettingInt('GUI_MONITOR_FAIL_THRESHOLD', 3, 1, 20);
    return getGuiSettingInt('GUI_MONITOR_FAIL_THRESHOLD_CONNECTIVITY', legacy, 1, 20);
}

function getMonitorPortForwardFailThreshold() {
    const legacy = getGuiSettingInt('GUI_MONITOR_FAIL_THRESHOLD', 3, 1, 20);
    return getGuiSettingInt('GUI_MONITOR_FAIL_THRESHOLD_PORT_FORWARDING', legacy, 1, 20);
}

function getMonitorIntervalHealthyMs() {
    return getGuiSettingInt('GUI_MONITOR_INTERVAL_MS_HEALTHY', 15 * 60 * 1000, 30_000, 24 * 60 * 60 * 1000);
}

function getMonitorIntervalFailingMs() {
    return getGuiSettingInt('GUI_MONITOR_INTERVAL_MS_FAILING', 60 * 1000, 10_000, 60 * 60 * 1000);
}

function getMonitorWarmupWireguardMs() {
    return getGuiSettingInt('GUI_MONITOR_WARMUP_WIREGUARD_MS', 25_000, 5_000, 600_000);
}

function getMonitorWarmupOpenvpnMs() {
    return getGuiSettingInt('GUI_MONITOR_WARMUP_OPENVPN_MS', 120_000, 15_000, 900_000);
}

function getAutostartDelayMs() {
    return getGuiSettingInt('GUI_AUTOSTART_DELAY_MS', 2500, 0, 300_000);
}

/** `gui-config.env` wins when set; otherwise Docker `GUI_AUTOSTART_GLUETUN` (default on). */
function isAutostartGluetunEnabled() {
    const gui = readGuiEnv();
    const g = gui.GUI_AUTOSTART_GLUETUN;
    if (g !== undefined && g !== null && String(g).trim() !== '') {
        const v = String(g).trim().toLowerCase();
        return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
    }
    const v = String(process.env.GUI_AUTOSTART_GLUETUN || 'on').trim().toLowerCase();
    return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

/**
 * Run pia-wg-config, write Gluetun env + GUI .env, recreate Gluetun container.
 * @param {string} opts.PIA_REGION — region id passed to pia-wg-config -r
 */
async function applyPiaWireguardFromCredentialsCore({
    PIA_USERNAME,
    PIA_PASSWORD,
    PIA_REGION,
    PIA_PORT_FORWARDING = 'false',
    PIA_REGIONS,
    PIA_REGION_INDEX = '0',
}) {
    const pfOn = PIA_PORT_FORWARDING === 'true' || PIA_PORT_FORWARDING === 'on';
    const safeRegion = PIA_REGION.replace(/[^a-zA-Z0-9_-]/g, '');
    const wgConfPath = path.join(WG_CONFIG_DIR, 'wg0.conf');

    // BUG 1: use execFile() with an explicit args array to prevent shell injection.
    // PIA_USERNAME / PIA_PASSWORD are passed as discrete arguments so that any
    // shell-special characters (quotes, backticks, $(), etc.) in the credentials
    // are never interpreted by a shell.
    const execArgs = ['-o', wgConfPath, '-r', safeRegion, '-s', '-v'];
    if (pfOn) execArgs.push('-p');
    execArgs.push(PIA_USERNAME, PIA_PASSWORD);

    console.log('[PIA-WG] Running pia-wg-config with args:', ['-o', wgConfPath, '-r', safeRegion, '-s', '-v', pfOn ? '-p' : null, PIA_USERNAME, '***'].filter(Boolean));

    const cmdOutput = await new Promise((resolve, reject) => {
        execFile('/usr/local/bin/pia-wg-config', execArgs, { timeout: 30000, env: { ...process.env, GODEBUG: 'x509ignoreCN=0' } }, (error, stdout, stderr) => {
            console.log('[PIA-WG] stdout:', stdout);
            console.log('[PIA-WG] stderr:', stderr);
            if (error) reject(new Error(stderr || stdout || error.message));
            else resolve(stdout + stderr);
        });
    });

    let privateKey = '', address = '', endpoint = '', publicKey = '', serverName = null;
    if (fs.existsSync(wgConfPath)) {
        const wgConf = fs.readFileSync(wgConfPath, 'utf8');
        console.log('[PIA-WG] Generated wg0.conf:', wgConf.replace(/^PrivateKey\s*=.*/m, 'PrivateKey = [REDACTED]'));

        const pkMatch = wgConf.match(/PrivateKey\s*=\s*(.+)/);
        if (pkMatch) privateKey = pkMatch[1].trim();

        const addrMatch = wgConf.match(/Address\s*=\s*(.+)/);
        if (addrMatch) {
            const addrs = addrMatch[1].trim().split(',').map(a => a.trim());
            let ipv4 = addrs.find(a => a.includes('.'));
            if (!ipv4) ipv4 = addrs[0];
            address = ipv4.includes('/') ? ipv4 : ipv4 + '/32';
        }

        const epMatch = wgConf.match(/Endpoint\s*=\s*(.+)/);
        if (epMatch) endpoint = epMatch[1].trim();

        const pubMatch = wgConf.match(/PublicKey\s*=\s*(.+)/);
        if (pubMatch) publicKey = pubMatch[1].trim();

        const serverMatch = wgConf.match(/ServerCommonName\s*=\s*(.+)/i);
        if (serverMatch) {
            serverName = serverMatch[1].trim();
        } else {
            const headerMatch = wgConf.match(/#\s*Server:\s*(.+)/);
            if (headerMatch) serverName = headerMatch[1].trim();
        }
        if (!serverName) {
            const hostMatch = wgConf.match(/#\s*(?:Hostname|Host|Server hostname)\s*:\s*(.+)/i);
            if (hostMatch) serverName = hostMatch[1].trim();
        }
    }

    if (!serverName) {
        const out = String(cmdOutput || '');
        const m1 = out.match(/ServerCommonName\s*=\s*([^\s]+)/i);
        const m2 = out.match(/server common name\s*[:=]\s*([^\s]+)/i);
        const m3 = out.match(/\bCN\s*=\s*([a-z0-9_-]{3,})/i);
        const m = m1 || m2 || m3;
        if (m && m[1]) serverName = String(m[1]).trim();
    }

    if (!privateKey) {
        throw new Error('Failed to parse PrivateKey from generated wg0.conf. The file may be corrupted.');
    }

    let endpointIP = '', endpointPort = '1337';
    if (endpoint) {
        const epParts = endpoint.split(':');
        endpointIP = epParts[0];
        if (epParts[1]) endpointPort = epParts[1];
    }

    let envVars = {};
    if (fs.existsSync(ENV_PATH)) {
        // BUG 2/3: use parseEnvFileToMap to avoid duplicating (and silently trimming) env parsing logic
        envVars = parseEnvFileToMap(ENV_PATH);
    }

    if (String(envVars.GUI_AUTO_ENABLE_HTTP_PROXY || '').trim().toLowerCase() === 'on') {
        envVars.HTTPPROXY = 'on';
    }
    if (String(envVars.GUI_AUTO_ENABLE_SHADOWSOCKS || '').trim().toLowerCase() === 'on') {
        envVars.SHADOWSOCKS = 'on';
    }

    const parsedVars = {
        VPN_SERVICE_PROVIDER: 'custom',
        VPN_TYPE: 'wireguard',
        WIREGUARD_PRIVATE_KEY: privateKey,
        WIREGUARD_ADDRESSES: address,
        WIREGUARD_ENDPOINT_IP: endpointIP,
        WIREGUARD_ENDPOINT_PORT: endpointPort,
        WIREGUARD_PUBLIC_KEY: publicKey,
    };
    if (pfOn) {
        // Enable Gluetun's native PIA port forwarding integration (requires username/password).
        parsedVars.VPN_PORT_FORWARDING = 'on';
        parsedVars.VPN_PORT_FORWARDING_PROVIDER = 'private internet access';
        parsedVars.VPN_PORT_FORWARDING_USERNAME = PIA_USERNAME;
        parsedVars.VPN_PORT_FORWARDING_PASSWORD = PIA_PASSWORD;
    }

    const preservedKeys = [
        'HTTPPROXY', 'HTTPPROXY_LOG', 'HTTPPROXY_PORT', 'HTTPPROXY_LISTENING_ADDRESS', 'HTTPPROXY_USER', 'HTTPPROXY_PASSWORD', 'HTTPPROXY_STEALTH',
        'SHADOWSOCKS', 'SHADOWSOCKS_LOG', 'SHADOWSOCKS_PORT', 'SHADOWSOCKS_LISTENING_ADDRESS', 'SHADOWSOCKS_PASSWORD', 'SHADOWSOCKS_METHOD', 'SHADOWSOCKS_CIPHER',
        'HTTP_CONTROL_SERVER_AUTH_DEFAULT_ROLE', 'HTTP_CONTROL_SERVER_LOG', 'HTTP_CONTROL_SERVER_ADDRESS',
        'DNS_SERVER', 'DNS_UPSTREAM_RESOLVER_TYPE', 'DNS_UPSTREAM_RESOLVERS', 'DNS_UPSTREAM_PLAIN_ADDRESSES', 'DNS_CACHING', 'DNS_UPSTREAM_IPV6',
        'BLOCK_MALICIOUS', 'BLOCK_ADS', 'LOG_LEVEL', 'WIREGUARD_MTU',
    ];
    preservedKeys.forEach((pk) => {
        if (envVars[pk]) {
            parsedVars[pk] = envVars[pk];
        }
    });
    if (!parsedVars.HTTP_CONTROL_SERVER_AUTH_DEFAULT_ROLE && envVars.GLUETUN_CONTROL_SERVER_API_KEY && String(envVars.GLUETUN_CONTROL_SERVER_API_KEY).trim()) {
        parsedVars.HTTP_CONTROL_SERVER_AUTH_DEFAULT_ROLE = JSON.stringify({
            auth: 'apikey',
            apikey: String(envVars.GLUETUN_CONTROL_SERVER_API_KEY).trim(),
        });
    }
    if (parsedVars.DNS_UPSTREAM_RESOLVER_TYPE && !parsedVars.DNS_SERVER) {
        parsedVars.DNS_SERVER = 'on';
    }

    const gluetunEnvFile = Object.entries(parsedVars)
        .filter(([_, v]) => v !== undefined && v !== null && v.toString().trim() !== '' && v !== 'undefined')
        .map(([k, v]) => `${k}=${v}`)
        .join('\n') + '\n';

    writeFileAtomic(GLUETUN_ENV_PATH, gluetunEnvFile);
    console.log('[PIA-WG] Wrote gluetun env to:', GLUETUN_ENV_PATH);
    // If PIA PF is enabled and the generator did not produce a server name,
    // keep the last known SERVER_NAMES so Gluetun port-forwarding doesn't panic.
    if (pfOn && !serverName && envVars.SERVER_NAMES) {
        serverName = String(envVars.SERVER_NAMES).trim() || null;
        if (serverName) {
            console.log(`[PIA-WG] Using existing SERVER_NAMES=${serverName} (wg0.conf did not include ServerCommonName).`);
        }
    }
    // As a final fallback, set a non-empty placeholder so Gluetun doesn't panic.
    // If it's wrong, Gluetun will log a TLS verification error that reveals the correct server name.
    if (pfOn && !serverName) {
        serverName = 'invalid';
        console.warn('[PIA-WG] SERVER_NAMES missing; using placeholder "invalid" to avoid Gluetun panic. Check Gluetun logs for correct certificate name.');
    }
    envVars.PIA_USERNAME = PIA_USERNAME;
    envVars.PIA_PASSWORD = PIA_PASSWORD;
    envVars.PIA_REGIONS = PIA_REGIONS;
    envVars.PIA_REGION_INDEX = PIA_REGION_INDEX;
    envVars.PIA_PORT_FORWARDING = PIA_PORT_FORWARDING || 'false';
    // Mirror PF in generic Gluetun var so the monitor + other tooling sees it.
    if (pfOn) envVars.VPN_PORT_FORWARDING = 'on';
    envVars.VPN_SERVICE_PROVIDER = 'private internet access';
    envVars.VPN_TYPE = 'wireguard';
    if (serverName) envVars.SERVER_NAMES = serverName;

    // Sync the freshly-generated WireGuard credentials back into gui-config.env.
    // Without this, any subsequent Settings save or compose restart reads the OLD stale
    // keys from gui-config.env and reverts the container back to dead credentials.
    envVars.WIREGUARD_PRIVATE_KEY = privateKey;
    envVars.WIREGUARD_PUBLIC_KEY = publicKey;
    envVars.WIREGUARD_ADDRESSES = address;
    envVars.WIREGUARD_ENDPOINT_IP = endpointIP;
    envVars.WIREGUARD_ENDPOINT_PORT = endpointPort;

    let newEnv = '';
    for (const [k, v] of Object.entries(envVars)) {
        newEnv += `${k}=${v}\n`;
    }
    writeFileAtomic(ENV_PATH, newEnv);


    const recreateEnv = {
        VPN_SERVICE_PROVIDER: 'custom',
        VPN_TYPE: 'wireguard',
        WIREGUARD_PRIVATE_KEY: privateKey,
        WIREGUARD_ADDRESSES: address,
        WIREGUARD_ENDPOINT_IP: endpointIP,
        WIREGUARD_ENDPOINT_PORT: endpointPort,
        WIREGUARD_PUBLIC_KEY: publicKey,
    };
    if (pfOn) {
        recreateEnv.VPN_PORT_FORWARDING = 'on';
        recreateEnv.VPN_PORT_FORWARDING_PROVIDER = 'private internet access';
        recreateEnv.VPN_PORT_FORWARDING_USERNAME = PIA_USERNAME;
        recreateEnv.VPN_PORT_FORWARDING_PASSWORD = PIA_PASSWORD;
    }
    if (serverName) {
        recreateEnv.SERVER_NAMES = serverName;
        console.log(`[PIA-WG] Syncing SERVER_NAMES=${serverName} for port forwarding support.`);
    }
    preservedKeys.forEach((pk) => {
        if (parsedVars[pk]) {
            recreateEnv[pk] = parsedVars[pk];
        }
    });

    let restartMsg = '';
    try {
        const recreateResult = await recreateGluetunContainerCore(recreateEnv);
        restartMsg = ` ${recreateResult}`;
        console.log('[PIA-WG] Gluetun container recreated successfully');
    } catch (e) {
        // BUG 14: previously set restartMsg then re-threw, making it unreachable.
        // Now embed the warning context directly in the thrown error so callers see it.
        throw new Error(`Container recreate failed: ${e.message}`);
    }

    return { privateKey, serverName, restartMsg };
}

async function applyPiaWireguardFromCredentials(opts) {
    return withLifecycleLock('pia-wireguard', 'queue', () => applyPiaWireguardFromCredentialsCore(opts));
}

// PIA WireGuard Config Generation
let piaRefreshStatus = { state: 'idle', message: 'No generation attempted yet', lastGenerated: null, failCount: 0 };

app.get('/api/pia/status', authenticateToken, (req, res) => {
    res.json(piaRefreshStatus);
});

// Proxy PIA server list to avoid CORS issues in browser
// BUG 16: added authenticateToken — without it any unauthenticated caller could
// force the server to make outbound requests to piaservers.net.
app.get('/api/pia/regions', authenticateToken, async (req, res) => {
    try {
        const portForwardOnly = req.query.portForwardOnly === '1' || req.query.portForwardOnly === 'true';
        const data = await new Promise((resolve, reject) => {
            https.get('https://serverlist.piaservers.net/vpninfo/servers/v6', (resp) => {
                let raw = '';
                resp.on('data', chunk => raw += chunk);
                resp.on('end', () => resolve(raw));
            }).on('error', reject);
        });
        const jsonStr = data.split('\n')[0];
        const parsed = JSON.parse(jsonStr);
        const regions = parsed.regions
            .filter(r => !r.offline)
            .filter(r => (portForwardOnly ? !!r.port_forward : true))
            .map(r => ({ id: r.id, name: r.name, portForward: r.port_forward }))
            .sort((a, b) => a.name.localeCompare(b.name));
        const offline = parsed.regions.length - regions.length;
        console.log(
            `[ServerList] /api/pia/regions: ${regions.length} WireGuard regions from PIA (${offline} offline/PF filtered)`,
        );
        res.json(regions);
    } catch (err) {
        console.error('[ServerList] /api/pia/regions failed:', err.message, err.stack || '');
        res.status(500).json({ error: 'Failed to fetch PIA regions' });
    }
});

app.post('/api/pia/generate', authenticateToken, async (req, res) => {
    const { PIA_USERNAME, PIA_PASSWORD, PIA_REGIONS, PIA_PORT_FORWARDING } = req.body;

    if (!PIA_USERNAME || !PIA_PASSWORD || !PIA_REGIONS) {
        return res.status(400).json({ error: 'PIA_USERNAME, PIA_PASSWORD, and at least one PIA_REGIONS are required.' });
    }

    const PIA_REGION = PIA_REGIONS.split(',')[0];

    piaRefreshStatus = { state: 'generating', message: 'Generating WireGuard config...', lastGenerated: null, failCount: 0 };

    try {
        const { privateKey, serverName, restartMsg } = await applyPiaWireguardFromCredentials({
            PIA_USERNAME,
            PIA_PASSWORD,
            PIA_REGION,
            PIA_PORT_FORWARDING: PIA_PORT_FORWARDING || 'false',
            PIA_REGIONS,
            PIA_REGION_INDEX: '0',
        });

        piaRefreshStatus = {
            state: 'success',
            message: `Config generated (key: ...${privateKey.slice(-8)})${serverName ? ` server: ${serverName}` : ''}.${restartMsg}`,
            lastGenerated: new Date().toISOString(),
            failCount: 0
        };

        res.json({
            message: `WireGuard config generated!${restartMsg} Private key and endpoint written to Gluetun env.`,
            serverName,
            generatedAt: piaRefreshStatus.lastGenerated
        });
    } catch (err) {
        piaRefreshStatus = {
            state: 'error',
            message: err.message,
            lastGenerated: null,
            failCount: piaRefreshStatus.failCount + 1
        };
        res.status(500).json({ error: 'Config generation failed: ' + err.message });
    }
});

// Serve React App in Production
const distPath = path.join(__dirname, 'public');
if (fs.existsSync(distPath)) {
    app.use(express.static(distPath));
    // Important: do not swallow /api routes defined below
    app.use((req, res, next) => {
        if (req.path.startsWith('/api/')) return next();
        return res.sendFile(path.join(distPath, 'index.html'));
    });
}

// ─── Monitoring State ────────────────────────────────────────────────────────
let failCount = 0;
let pfFailCount = 0;
let lastForwardedPort = null;
let lastMonitoringSnapshot = null;
let prevCheckVpnFailCount = 0;
let prevCheckVpnPfFailCount = 0;

/** Docker exec attach returns multiplexed stdout/stderr (8-byte header per frame). Strip to plain text. */
function demuxDockerExecOutput(buf) {
    if (!buf || !buf.length) return '';
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    // Not Docker multiplex (JSON etc. starts with `{` or ASCII text)
    if (b[0] !== 1 && b[0] !== 2) return b.toString('utf8');
    let out = Buffer.alloc(0);
    let offset = 0;
    while (offset < b.length) {
        if (b.length - offset < 8) {
            out = Buffer.concat([out, b.subarray(offset)]);
            break;
        }
        const streamType = b[offset];
        const size = b.readUInt32BE(offset + 4);
        if ((streamType === 1 || streamType === 2) && size > 0 && offset + 8 + size <= b.length) {
            out = Buffer.concat([out, b.subarray(offset + 8, offset + 8 + size)]);
            offset += 8 + size;
        } else {
            out = Buffer.concat([out, b.subarray(offset)]);
            break;
        }
    }
    return out.toString('utf8');
}

async function collectExecOutput(stream, timeoutMs = 7000) {
    const chunks = [];
    await new Promise((resolve, reject) => {
        stream.on('data', (c) => chunks.push(c));
        stream.on('end', resolve);
        // BUG 17: stream errors previously resolved with partial data, silently
        // returning truncated output (e.g. for VPN connectivity checks). Now reject
        // so the error propagates to the caller instead of being masked.
        stream.on('error', reject);
        setTimeout(resolve, timeoutMs);
    });
    return demuxDockerExecOutput(Buffer.concat(chunks));
}

function envArrayToMap(envArr) {
    const o = {};
    for (const e of envArr || []) {
        const s = String(e);
        const i = s.indexOf('=');
        if (i > 0) o[s.slice(0, i)] = s.slice(i + 1);
    }
    return o;
}

function extractIPv4FromExecOutput(text) {
    if (!text) return null;
    const t = text.trim();
    const line = t.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(line)) return line;
    const m = t.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
    return m ? m[1] : null;
}

// State tracking to prevent repeatedly querying an auth-protected Gluetun control server without credentials or with rejected credentials.
let gluetunControlRequiresAuth = false;
let gluetunControlAuthFailed = false;
let gluetunControlAuthStreak = 0;

function resetGluetunControlAuthState() {
    gluetunControlRequiresAuth = false;
    gluetunControlAuthFailed = false;
    gluetunControlAuthStreak = 0;
}

function getGluetunControlAuthHeader(envMap) {
    let sourceMap = envMap && typeof envMap === 'object' ? envMap : {};
    if (fs.existsSync(ENV_PATH)) {
        try {
            const fileEnv = parseEnvFileToMap(ENV_PATH);
            sourceMap = { ...fileEnv, ...sourceMap };
        } catch { /* ignore */ }
    }

    const defaultRole = sourceMap.HTTP_CONTROL_SERVER_AUTH_DEFAULT_ROLE;
    if (defaultRole && typeof defaultRole === 'string') {
        const sanitize = (v) => String(v || '').replace(/[\r\n]/g, '').trim();
        try {
            const roleStr = defaultRole.trim().replace(/^['"]|['"]$/g, '');
            const role = JSON.parse(roleStr);
            if (role.auth === 'none') {
                return null;
            }
            if (role.auth === 'apikey' && role.apikey) {
                return `X-API-Key: ${sanitize(role.apikey)}`;
            }
            if (role.auth === 'basic' && role.username && role.password) {
                const creds = Buffer.from(`${sanitize(role.username)}:${sanitize(role.password)}`).toString('base64');
                return `Authorization: Basic ${creds}`;
            }
        } catch {
            // Ignore malformed JSON
        }
    }

    const sanitize = (v) => String(v || '').replace(/[\r\n]/g, '').trim();
    const apiKey = sourceMap.GLUETUN_CONTROL_SERVER_API_KEY || sourceMap.HTTP_CONTROL_SERVER_API_KEY;
    if (apiKey && typeof apiKey === 'string' && apiKey.trim()) {
        return `X-API-Key: ${sanitize(apiKey)}`;
    }

    const username = sourceMap.GLUETUN_CONTROL_SERVER_USERNAME || sourceMap.HTTP_CONTROL_SERVER_USER || sourceMap.HTTP_CONTROL_SERVER_USERNAME;
    const password = sourceMap.GLUETUN_CONTROL_SERVER_PASSWORD || sourceMap.HTTP_CONTROL_SERVER_PASSWORD;
    if (username && password) {
        const creds = Buffer.from(`${sanitize(username)}:${sanitize(password)}`).toString('base64');
        return `Authorization: Basic ${creds}`;
    }

    return null;
}

function isControlAuthError(text) {
    if (!text || typeof text !== 'string') return false;
    return (
        /Authentication Failed/i.test(text) ||
        /\bUnauthorized\b/i.test(text) ||
        /\bForbidden\b/i.test(text) ||
        /401\s+Unauthorized/i.test(text) ||
        /requires auth/i.test(text) ||
        /authentication/i.test(text)
    );
}

function shellEscapePosix(str) {
    return "'" + String(str).replace(/'/g, "'\\''") + "'";
}

function buildControlWgetCmd(url, timeoutSec, authHeader) {
    const headerOpt = authHeader ? `--header=${shellEscapePosix(authHeader)} ` : '';
    const cleanUrl = String(url).replace(/^["']|["']$/g, '');
    const u = shellEscapePosix(cleanUrl);
    return `{ err=$(wget -O- ${headerOpt}--timeout=${timeoutSec} ${u} 2>&1 1>&3); rc=$?; [ "$rc" -eq 0 ] || printf '%s\\n' "$err"; } 3>&1`;
}

/**
 * Resolve public IP from inside Gluetun: control server → HTTPS JSON → plain HTTP (OpenVPN bring-up often needs the last).
 */
async function execResolvePublicIp(container, vpnTypeMon, envMap = null) {
    const isOv = vpnTypeMon === 'openvpn';
    const ctrlTimeout = isOv ? 10 : 5;
    const httpsTimeout = isOv ? 20 : 10;
    const plainTimeout = isOv ? 22 : 14;
    const collectCtrl = isOv ? 16000 : 11000;
    const collectHttps = isOv ? 25000 : 14000;
    const collectPlain = isOv ? 26000 : 16000;

    let ipOutput = '';
    let isAuthError = false;

    const authHeader = getGluetunControlAuthHeader(envMap);
    // If the control server returned 401 without credentials, or rejected provided credentials,
    // skip probing it to prevent repeatedly spamming "[http server] 401 GET /v1/publicip/ip wrote 13B" in Gluetun's log.
    const shouldProbeControl = (!gluetunControlRequiresAuth || Boolean(authHeader)) && !gluetunControlAuthFailed;

    if (shouldProbeControl) {
        const getIpCmd = buildControlWgetCmd('http://127.0.0.1:8000/v1/publicip/ip', ctrlTimeout, authHeader);
        const ipExec = await container.exec({ Cmd: ['sh', '-c', getIpCmd], AttachStdout: true, AttachStderr: true });
        const ipStream = await ipExec.start();
        ipOutput = await collectExecOutput(ipStream, collectCtrl);

        if (ipOutput.includes('"public_ip"')) {
            const match = ipOutput.match(/"public_ip":"([^"]+)"/);
            if (match) {
                gluetunControlRequiresAuth = false;
                gluetunControlAuthFailed = false;
                gluetunControlAuthStreak = 0;
                return { ok: true, publicIp: match[1], method: 'gluetun-control-server', preview: '' };
            }
        }

        isAuthError = isControlAuthError(ipOutput);
        if (isAuthError) {
            gluetunControlRequiresAuth = true;
            if (authHeader) {
                gluetunControlAuthFailed = true;
                if (gluetunControlAuthStreak === 0) {
                    console.log('[Monitor] Gluetun control server rejected credentials (401 Unauthorized). Skipping control server probe; falling back to external probes.');
                }
            } else if (gluetunControlAuthStreak === 0) {
                console.log('[Monitor] Gluetun control server requires auth (401 Unauthorized). Skipping control server probe; falling back to external probes.');
            }
            gluetunControlAuthStreak++;
        }
    }

    const ipifyCmd = `wget -qO- --timeout=${httpsTimeout} https://api.ipify.org?format=json`;
    const ipifyExec = await container.exec({ Cmd: ['sh', '-c', ipifyCmd], AttachStdout: true, AttachStderr: true });
    const ipifyStream = await ipifyExec.start();
    const ipifyOut = await collectExecOutput(ipifyStream, collectHttps);
    if (ipifyOut.includes('"ip"')) {
        const match = ipifyOut.match(/"ip":"([^"]+)"/);
        return { ok: true, publicIp: match ? match[1] : null, method: 'ipify', preview: '' };
    }

    const plainCmd =
        `wget -qO- --timeout=${plainTimeout} http://ipv4.icanhazip.com 2>/dev/null || wget -qO- --timeout=${plainTimeout} http://checkip.amazonaws.com 2>/dev/null`;
    const plainExec = await container.exec({ Cmd: ['sh', '-c', plainCmd], AttachStdout: true, AttachStderr: true });
    const plainStream = await plainExec.start();
    const plainOut = await collectExecOutput(plainStream, collectPlain);
    const plainIp = extractIPv4FromExecOutput(plainOut);
    if (plainIp) {
        return { ok: true, publicIp: plainIp, method: 'http-plain-ip', preview: '' };
    }

    const preview = (isAuthError ? ipOutput : `${ipifyOut} ${plainOut}`)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180);
    return { ok: false, publicIp: null, method: 'all-probes-failed', preview };
}

/**
 * One-shot outbound check from inside the Gluetun container (does not touch monitor counters).
 */
async function probeOutboundVpn(container) {
    try {
        const insp = await container.inspect();
        const envMap = envArrayToMap(insp.Config.Env);
        const vpnTypeMon = String(envMap.VPN_TYPE || 'wireguard').toLowerCase();
        const r = await execResolvePublicIp(container, vpnTypeMon, envMap);
        if (r.ok) return { ok: true, publicIp: r.publicIp, method: r.method };
        return { ok: false, method: r.method || 'probe', detail: r.preview || 'empty response' };
    } catch (e) {
        return { ok: false, method: 'error', detail: e.message };
    }
}

async function runOutboundConnectivityProbePersist() {
    const persist = (payload) => {
        saveVpnConnectivityState({
            ...payload,
            at: new Date().toISOString(),
        });
    };
    try {
        const containers = await docker.listContainers({ all: true });
        const g = findGluetunEngineContainer(containers);
        if (!g) {
            persist({ ok: false, error: 'Gluetun engine container not found', publicIp: null, method: null, detail: null });
            return { ok: false, error: 'Gluetun engine container not found' };
        }
        const container = docker.getContainer(g.Id);
        const inspectData = await container.inspect();
        if (inspectData.State.Status !== 'running') {
            const errMsg = `Container not running (${inspectData.State.Status})`;
            persist({
                ok: false,
                error: errMsg,
                publicIp: null,
                method: 'inspect',
                detail: inspectData.State.Status,
            });
            return { ok: false, error: errMsg, containerStatus: inspectData.State.Status };
        }
        const result = await probeOutboundVpn(container);
        const out = result.ok ? { ok: true, ...result } : { ok: false, ...result };
        persist({
            ok: !!out.ok,
            publicIp: out.publicIp || null,
            method: out.method || null,
            detail: out.detail || out.error || null,
            error: out.ok ? null : out.error || out.detail || null,
        });
        return out;
    } catch (err) {
        persist({ ok: false, error: err.message, publicIp: null, method: null, detail: err.message });
        return { ok: false, error: err.message };
    }
}

async function maybeAutostartGluetunOnStartup() {
    if (!isAutostartGluetunEnabled()) {
        console.log('[Startup] GUI_AUTOSTART_GLUETUN disabled; skipping autostart.');
        return;
    }
    if (!fs.existsSync(ENV_PATH)) {
        return;
    }

    let engine;
    try {
        engine = await engineContainerRunningState();
    } catch (e) {
        console.warn('[Startup] Autostart skipped (Docker unavailable):', e.message);
        return;
    }

    const merged = readMergedAutostartConfig();
    if (!looksLikeSavedVpnSettings(merged)) {
        console.log(
            `[Startup] Autostart skipped (incomplete VPN profile while engine ${engine.exists ? engine.status || 'down' : 'missing'}): ${describeVpnProfileGap(merged)}`,
        );
        return;
    }

    try {
        if (engine.running) {
            // Compose recreates can start Gluetun with no env_file; if we have a saved profile, re-apply it once.
            try {
                const containers = await docker.listContainers({ all: true });
                const g = findGluetunEngineContainer(containers);
                if (g) {
                    const inspectData = await docker.getContainer(g.Id).inspect();
                    const envMap = envArrayToMap(inspectData?.Config?.Env || []);
                    const vpnIncomplete = !looksLikeSavedVpnSettings(envMap);
                    const proxyCheck = shouldAutoReapplyForProxies(merged, envMap);

                    if (vpnIncomplete || proxyCheck.needsReapply) {
                        const triggerReason = vpnIncomplete
                            ? `profile incomplete (${describeVpnProfileGap(envMap)})`
                            : `proxy out of sync (${proxyCheck.reason})`;
                        console.log(
                            `[Startup] Gluetun running but ${triggerReason}. Applying saved GUI config (save + recreate)…`,
                        );
                        setStartupAutoConnectStatus({ state: 'running', reason: triggerReason });
                        await migrateGuiEnvConfigInPlace(merged);
                        if (String(merged.GUI_AUTO_ENABLE_HTTP_PROXY || '').trim().toLowerCase() === 'on') {
                            merged.HTTPPROXY = 'on';
                        }
                        if (String(merged.GUI_AUTO_ENABLE_SHADOWSOCKS || '').trim().toLowerCase() === 'on') {
                            merged.SHADOWSOCKS = 'on';
                        }
                        const prov = String(merged.VPN_SERVICE_PROVIDER || '').toLowerCase();
                        const vpnType = String(merged.VPN_TYPE || '').toLowerCase();
                        const isPia = prov.includes('private internet access');
                        const isWg = vpnType === 'wireguard';
                        if (vpnIncomplete && isPia && isWg && merged.PIA_USERNAME && merged.PIA_PASSWORD) {
                            const region = selectPiaWireguardRegionFromConfig(merged);
                            const regions = String(merged.PIA_WG_REGIONS || merged.PIA_REGIONS || region || '').trim();
                            if (!region || !regions) {
                                console.warn('[Startup] Auto-reapply skipped PIA WireGuard generate (missing PIA region list).');
                                setStartupAutoConnectStatus({ state: 'skipped', reason: 'missing_pia_regions' });
                            } else {
                                console.log(`[Startup] Auto-generating PIA WireGuard config for region "${region}"…`);
                                await applyPiaWireguardFromCredentials({
                                    PIA_USERNAME: merged.PIA_USERNAME,
                                    PIA_PASSWORD: merged.PIA_PASSWORD,
                                    PIA_REGION: region,
                                    PIA_PORT_FORWARDING: merged.PIA_PORT_FORWARDING || merged.VPN_PORT_FORWARDING || 'false',
                                    PIA_REGIONS: regions,
                                    PIA_REGION_INDEX: String(merged.PIA_REGION_INDEX || '0'),
                                });
                                console.log('[Startup] Auto-generate + connect complete (PIA WireGuard).');
                                setStartupAutoConnectStatus({ state: 'success', mode: 'pia_wireguard_generate', region });
                            }
                        } else {
                            const out = await applyGuiConfiguration(merged);
                            console.log(`[Startup] Auto-reapply complete: ${out.message}`);
                            setStartupAutoConnectStatus({ state: 'success', mode: 'apply', message: out.message });
                        }
                    }
                }
            } catch (e) {
                console.warn('[Startup] Auto-reapply check failed:', e.message);
                setStartupAutoConnectStatus({ state: 'error', error: e.message, reason: 'auto_reapply_check_failed' });
            }
            return;
        }

        console.log(
            `[Startup] Gluetun not running (${engine.exists ? engine.status || 'unknown' : 'missing'}); applying saved GUI config (save + recreate)…`,
        );
        setStartupAutoConnectStatus({ state: 'running', reason: 'engine_not_running' });
        await migrateGuiEnvConfigInPlace(merged);
        if (String(merged.GUI_AUTO_ENABLE_HTTP_PROXY || '').trim().toLowerCase() === 'on') {
            merged.HTTPPROXY = 'on';
        }
        if (String(merged.GUI_AUTO_ENABLE_SHADOWSOCKS || '').trim().toLowerCase() === 'on') {
            merged.SHADOWSOCKS = 'on';
        }
        {
            const prov = String(merged.VPN_SERVICE_PROVIDER || '').toLowerCase();
            const vpnType = String(merged.VPN_TYPE || '').toLowerCase();
            const isPia = prov.includes('private internet access');
            const isWg = vpnType === 'wireguard';
            if (isPia && isWg && merged.PIA_USERNAME && merged.PIA_PASSWORD) {
                const region = selectPiaWireguardRegionFromConfig(merged);
                const regions = String(merged.PIA_WG_REGIONS || merged.PIA_REGIONS || region || '').trim();
                if (!region || !regions) {
                    console.warn('[Startup] Autostart skipped PIA WireGuard generate (missing PIA region list). Falling back to plain apply.');
                    const out = await applyGuiConfiguration(merged);
                    console.log(`[Startup] Autostart apply complete: ${out.message}`);
                    setStartupAutoConnectStatus({ state: 'success', mode: 'apply', message: out.message, reason: 'missing_pia_regions' });
                } else {
                    console.log(`[Startup] Auto-generating PIA WireGuard config for region "${region}"…`);
                    await applyPiaWireguardFromCredentials({
                        PIA_USERNAME: merged.PIA_USERNAME,
                        PIA_PASSWORD: merged.PIA_PASSWORD,
                        PIA_REGION: region,
                        PIA_PORT_FORWARDING: merged.PIA_PORT_FORWARDING || merged.VPN_PORT_FORWARDING || 'false',
                        PIA_REGIONS: regions,
                        PIA_REGION_INDEX: String(merged.PIA_REGION_INDEX || '0'),
                    });
                    console.log('[Startup] Autostart generate + connect complete (PIA WireGuard).');
                    setStartupAutoConnectStatus({ state: 'success', mode: 'pia_wireguard_generate', region });
                }
            } else {
                const out = await applyGuiConfiguration(merged);
                console.log(`[Startup] Autostart apply complete: ${out.message}`);
                setStartupAutoConnectStatus({ state: 'success', mode: 'apply', message: out.message });
            }
        }

        const vpnType = String(merged.VPN_TYPE || 'wireguard').toLowerCase();
        const delayMs = vpnType === 'openvpn' ? 8000 : 3500;
        await new Promise((r) => setTimeout(r, delayMs));
        const probe = await runOutboundConnectivityProbePersist();
        console.log(`[Startup] Post-autostart connectivity probe: ${probe.ok ? 'OK' : 'FAIL'}${probe.publicIp ? ` (${probe.publicIp})` : ''}`);
        setStartupAutoConnectStatus({ postProbeOk: !!probe.ok, postProbePublicIp: probe.publicIp || null });
    } catch (e) {
        console.error('[Startup] Autostart failed:', e.message);
        setStartupAutoConnectStatus({ state: 'error', error: e.message });
    }
}

async function restartGluetunContainerCore() {
    resetGluetunControlAuthState();
    const containers = await docker.listContainers({ all: true });
    const gluetun = findGluetunEngineContainer(containers);
    if (!gluetun) {
        console.log('[Failover] Gluetun container not found for restart.');
        return;
    }
    await docker.getContainer(gluetun.Id).restart();
    console.log('[Failover] Gluetun container restarted.');
    scheduleSessionIpEnrichment(true);
}

async function restartGluetunContainerHelper() {
    return withLifecycleLock('restart', 'queue', () => restartGluetunContainerCore());
}

/**
 * Advance PIA_REGION_INDEX and reconnect (WireGuard: regenerate; OpenVPN PIA: new SERVER_REGIONS).
 */
async function executeFailoverRotationCore() {
    const env = readGuiEnv();
    const vpnType = (env.VPN_TYPE || 'wireguard').toLowerCase();

    const wgRegions = (env.PIA_WG_REGIONS || env.PIA_REGIONS || '').split(',').map(s => s.trim()).filter(Boolean);
    // OpenVPN must use PIA_OPENVPN_REGIONS only — PIA_REGIONS often holds WireGuard ids (e.g. montreal427 vs montreal420)
    const ovRegions = (env.PIA_OPENVPN_REGIONS || '').split(',').map(s => s.trim()).filter(Boolean);
    const regions = vpnType === 'openvpn'
        ? ovRegions
        : (wgRegions.length ? wgRegions : ovRegions);

    if (!regions.length) {
        console.log('[Failover] No regions in GUI env; restarting Gluetun only.');
        await restartGluetunContainerCore();
        return;
    }

    let idx = parseInt(env.PIA_REGION_INDEX || '0', 10);
    if (isNaN(idx) || idx < 0) idx = 0;

    // BUG 13: check single-region BEFORE mutating and persisting the index to avoid
    // an unnecessary disk write when there is nothing to rotate.
    if (regions.length === 1) {
        console.log('[Failover] Only one region configured; restarting Gluetun.');
        await restartGluetunContainerCore();
        return;
    }

    const nextIdx = (idx + 1) % regions.length;
    env.PIA_REGION_INDEX = String(nextIdx);
    writeGuiEnv(env);

    const targetRegion = regions[nextIdx];
    console.log(`[Failover] Rotating to index ${nextIdx}/${regions.length - 1}: ${targetRegion}`);

    if (vpnType === 'wireguard' && env.PIA_USERNAME && env.PIA_PASSWORD) {
        await applyPiaWireguardFromCredentialsCore({
            PIA_USERNAME: env.PIA_USERNAME,
            PIA_PASSWORD: env.PIA_PASSWORD,
            PIA_REGION: targetRegion,
            PIA_PORT_FORWARDING: env.PIA_PORT_FORWARDING || 'false',
            PIA_REGIONS: env.PIA_WG_REGIONS || env.PIA_REGIONS || regions.join(','),
            PIA_REGION_INDEX: String(nextIdx),
        });
        return;
    }

    if (vpnType === 'openvpn' && (env.VPN_SERVICE_PROVIDER || '').toLowerCase().includes('private internet access')) {
        try {
            const aliasToRegion = await getPiaOpenVpnAliasToRegionMap();
            const canon = aliasToRegion.get(String(targetRegion).toLowerCase());
            if (!canon) {
                console.error(
                    `[Failover] Invalid PIA OpenVPN region "${targetRegion}". Update PIA_OPENVPN_REGIONS in Settings (region labels or legacy server codes) and save.`,
                );
                await restartGluetunContainerCore();
                return;
            }
            if (isPiaOpenVpnPortForwardingEnabled(env)) {
                const pfSet = await getPiaOpenVpnPfRegionSet();
                if (!pfSet.has(canon)) {
                    console.error(
                        `[Failover] "${canon}" has no OpenVPN port-forwarding servers in Gluetun data while VPN port forwarding is on. Re-save Settings with PF-capable regions (e.g. CA Montreal).`,
                    );
                    await restartGluetunContainerCore();
                    return;
                }
            }
            await recreateGluetunContainerCore({ SERVER_REGIONS: canon });
        } catch (e) {
            console.error('[Failover] OpenVPN server list check failed:', e.message);
            await restartGluetunContainerCore();
        }
        return;
    }

    console.log('[Failover] No PIA rotation path matched; restarting Gluetun.');
    await restartGluetunContainerCore();
}

async function executeFailoverRotation(options = {}) {
    const mode = options.mode || 'queue';
    return withLifecycleLock('failover', mode, () => executeFailoverRotationCore());
}

async function checkVPN() {
    const connFailTh = getMonitorConnectivityFailThreshold();
    const pfFailTh = getMonitorPortForwardFailThreshold();
    const msFail = getMonitorIntervalFailingMs();
    const msHealthy = getMonitorIntervalHealthyMs();

    mergeHomelabState({ lastMonitorTickAt: new Date().toISOString() });

    let monitoringData = {
        connected: false,
        portForwarding: false,
        publicIp: null,
        port: null,
        timestamp: new Date().toISOString()
    };

    try {
        const containers = await docker.listContainers({ all: true });
        const gluetun = findGluetunEngineContainer(containers);

        if (!gluetun) {
            console.log('[Monitor] Gluetun container not found. Retrying...');
            notifyWebhook('gluetun_container_missing', { message: 'Gluetun engine container not found' });
            return setTimeout(checkVPN, msFail);
        }

        const containerId = gluetun.Id;
        const container = docker.getContainer(containerId);
        const inspectData = await container.inspect();

        const envMap = envArrayToMap(inspectData.Config.Env);
        const vpnTypeMon = String(envMap.VPN_TYPE || 'wireguard').toLowerCase();

        // OpenVPN needs longer than WireGuard before outbound HTTPS is reliable; skip counting failures during bring-up.
        const startedAtMs = inspectData?.State?.StartedAt ? Date.parse(inspectData.State.StartedAt) : 0;
        const ageMs = startedAtMs ? (Date.now() - startedAtMs) : 0;
        const warmupMs = vpnTypeMon === 'openvpn' ? getMonitorWarmupOpenvpnMs() : getMonitorWarmupWireguardMs();
        const isWarmingUp = ageMs > 0 && ageMs < warmupMs;

        if (inspectData.State.Status !== 'running') {
            console.log(`[Monitor] Gluetun is not running (Status: ${inspectData.State.Status}).`);
            failCount++;
        } else {
            if (isWarmingUp) {
                console.log(
                    `[Monitor] Skipping connectivity check during warm-up (${Math.round(ageMs / 1000)}s / ${Math.round(warmupMs / 1000)}s, ${vpnTypeMon}).`,
                );
                // BUG 11: reset fail counters on warm-up so stale counts from before
                // a container restart don't immediately trigger a failover after warm-up ends.
                failCount = 0;
                pfFailCount = 0;
                lastMonitoringSnapshot = { ...monitoringData, timestamp: new Date().toISOString(), warmup: true, vpnType: vpnTypeMon };
                return setTimeout(checkVPN, msFail);
            }

            const ipResult = await execResolvePublicIp(container, vpnTypeMon, envMap);
            if (ipResult.ok) {
                monitoringData.publicIp = ipResult.publicIp || 'unknown';
                monitoringData.connected = true;
                if (prevCheckVpnFailCount >= connFailTh && lastMonitoringSnapshot?.connected === false) {
                    maybeAutoManageQbittorrentOnVpnTransition(true);
                    maybeAutoManageSabnzbdOnVpnTransition(true);
                }
                if (prevCheckVpnFailCount >= connFailTh) {
                    notifyWebhook('vpn_connectivity_recovered', {
                        publicIp: monitoringData.publicIp,
                        method: ipResult.method,
                    });
                }
                failCount = 0;
                console.log(`[Monitor] VPN Connected (${ipResult.method}). Public IP: ${monitoringData.publicIp}`);
            } else {
                failCount++;
                const preview = (ipResult.preview || '').replace(/\s+/g, ' ').slice(0, 160);
                console.log(
                    `[Monitor] Connectivity check failed (${failCount}/${connFailTh}) [${vpnTypeMon}]${preview ? ` — ${preview}` : ''}`,
                );
                if (failCount >= connFailTh && lastMonitoringSnapshot?.connected === true) {
                    maybeAutoManageQbittorrentOnVpnTransition(false);
                    maybeAutoManageSabnzbdOnVpnTransition(false);
                }
            }

            // 2. Check Port Forwarding if enabled
            let envVars = {};
            if (fs.existsSync(ENV_PATH)) {
                // BUG 2/3: use shared parseEnvFileToMap to avoid yet another inline duplicate
                envVars = parseEnvFileToMap(ENV_PATH);
            }

            const piaPfEnabled = envVars.PIA_PORT_FORWARDING === 'true' || envVars.PIA_PORT_FORWARDING === 'on';
            const vpnPfEnabled = String(envVars.VPN_PORT_FORWARDING || '').toLowerCase() === 'on' || String(envVars.VPN_PORT_FORWARDING || '').toLowerCase() === 'true';
            const pfEnabled = piaPfEnabled || vpnPfEnabled;
            if (pfEnabled && monitoringData.connected) {
                // Prefer the status file first (works even when the control server is auth-protected).
                // Default path mirrors Gluetun: /tmp/gluetun/forwarded_port (override via VPN_PORT_FORWARDING_STATUS_FILE).
                const statusFile = String(envVars.VPN_PORT_FORWARDING_STATUS_FILE || '/tmp/gluetun/forwarded_port').trim() || '/tmp/gluetun/forwarded_port';
                let filePort = 0;
                try {
                    // BUG 15: pass statusFile as a positional argument ($1) instead of
                    // interpolating into the shell string. A path containing a single-quote
                    // would break the inner sh -c quoting and potentially cause unexpected behavior.
                    const fileExec = await container.exec({
                        Cmd: ['sh', '-c', 'test -f "$1" && cat "$1" || true', '--', statusFile],
                        AttachStdout: true,
                        AttachStderr: true,
                    });
                    const fileStream = await fileExec.start();
                    const fileOut = (await collectExecOutput(fileStream)).trim();
                    filePort = fileOut.match(/([0-9]{2,6})/) ? parseInt(fileOut.match(/([0-9]{2,6})/)[1], 10) : 0;
                } catch {
                    filePort = 0;
                }

                if (filePort > 0) {
                    monitoringData.port = filePort;
                    monitoringData.portForwarding = true;
                    pfFailCount = 0;
                    if (lastForwardedPort && lastForwardedPort !== filePort) {
                        console.log(`[Monitor] Port changed: ${lastForwardedPort} -> ${filePort}`);
                    }
                    lastForwardedPort = filePort;
                    maybeAutoSyncQbittorrentForwardedPort(filePort);
                    console.log(`[Monitor] Port Forwarding Active (file): ${filePort}`);
                } else {
                    // Secondary: query control server (may be auth protected; treat auth as "skip", not failure).
                    const authHeader = getGluetunControlAuthHeader(envMap);
                    if ((gluetunControlRequiresAuth && !authHeader) || gluetunControlAuthFailed) {
                        pfFailCount = 0;
                        if (!gluetunControlAuthFailed && gluetunControlRequiresAuth) {
                            console.log('[Monitor] Port Forwarding check skipped (control server requires auth).');
                        }
                    } else {
                        const getPortCmd = buildControlWgetCmd('http://127.0.0.1:8000/v1/portforward', 5, authHeader);
                        const portExec = await container.exec({ Cmd: ['sh', '-c', getPortCmd], AttachStdout: true, AttachStderr: true });
                        const portStream = await portExec.start();
                        const portOutput = await collectExecOutput(portStream);

                        if (portOutput.includes('"port"')) {
                            const match = portOutput.match(/"port":([0-9]+)/);
                            const port = match ? parseInt(match[1], 10) : 0;
                            if (port > 0) {
                                monitoringData.port = port;
                                monitoringData.portForwarding = true;
                                pfFailCount = 0;
                                if (lastForwardedPort && lastForwardedPort !== port) {
                                    console.log(`[Monitor] Port changed: ${lastForwardedPort} -> ${port}`);
                                }
                                lastForwardedPort = port;
                                maybeAutoSyncQbittorrentForwardedPort(port);
                                console.log(`[Monitor] Port Forwarding Active: ${port}`);
                            } else {
                                pfFailCount++;
                                console.log(`[Monitor] Port Forwarding reported port 0 (${pfFailCount}/${pfFailTh})`);
                            }
                        } else if (isControlAuthError(portOutput)) {
                            gluetunControlRequiresAuth = true;
                            if (authHeader) gluetunControlAuthFailed = true;
                            pfFailCount = 0;
                            console.log('[Monitor] Port Forwarding check skipped (control server requires auth).');
                        } else {
                            pfFailCount++;
                            console.log(`[Monitor] Port Forwarding check failed (${pfFailCount}/${pfFailTh})`);
                        }
                    }
                }
            }
        }
    } catch (err) {
        console.error('[Monitor] Loop error:', err.message);
        failCount++;
    }

    // Persist last snapshot for UI consumption
    lastMonitoringSnapshot = { ...monitoringData };

    // BUG 12: save prev counts BEFORE the failover branch so that after a failover
    // resets failCount=0, the next successful tick doesn't fire a spurious 'recovered' webhook.
    prevCheckVpnFailCount = failCount;
    prevCheckVpnPfFailCount = pfFailCount;

    // 3. Handle Failures
    if (failCount >= connFailTh || pfFailCount >= pfFailTh) {
        console.log(`[Monitor] Persistent failure detected (Fail: ${failCount}, PF-Fail: ${pfFailCount}). Executing Auto-Failover...`);
        if (failCount >= connFailTh) {
            notifyWebhook('vpn_connectivity_failed', { failCount, pfFailCount, threshold: connFailTh });
        }
        if (pfFailCount >= pfFailTh) {
            notifyWebhook('port_forwarding_failed', { pfFailCount, failCount, threshold: pfFailTh });
        }
        if (getLifecycleState().busy) {
            console.log('[Monitor] Skipping failover — container operation in progress');
            return setTimeout(checkVPN, msFail);
        }
        try {
            await executeFailoverRotation();
            failCount = 0;
            pfFailCount = 0;
        } catch (err) {
            console.error('[Monitor] Failover failed:', err.message);
        }
        return setTimeout(checkVPN, msFail);
    }

    // 4. Schedule next check
    const nextInterval = (failCount > 0 || pfFailCount > 0) ? msFail : msHealthy;
    setTimeout(checkVPN, nextInterval);
}

app.get('/api/pia/monitoring', authenticateToken, (req, res) => {
    const msFail = getMonitorIntervalFailingMs();
    const msHealthy = getMonitorIntervalHealthyMs();
    const connFailTh = getMonitorConnectivityFailThreshold();
    const pfFailTh = getMonitorPortForwardFailThreshold();
    res.json({
        failCount,
        pfFailCount,
        failThresholdConnectivity: connFailTh,
        failThresholdPortForwarding: pfFailTh,
        // Backward compatible alias for older UIs
        failThreshold: connFailTh,
        lastForwardedPort,
        connected: lastMonitoringSnapshot?.connected ?? null,
        publicIp: lastMonitoringSnapshot?.publicIp ?? null,
        portForwarding: lastMonitoringSnapshot?.portForwarding ?? null,
        port: lastMonitoringSnapshot?.port ?? null,
        timestamp: lastMonitoringSnapshot?.timestamp ?? null,
        warmup: lastMonitoringSnapshot?.warmup ?? null,
        vpnType: lastMonitoringSnapshot?.vpnType ?? null,
        checkInterval: (failCount > 0 || pfFailCount > 0) ? msFail : msHealthy,
        checkIntervalHealthyMs: msHealthy,
        checkIntervalFailingMs: msFail,
        warmupWireguardMs: getMonitorWarmupWireguardMs(),
        warmupOpenvpnMs: getMonitorWarmupOpenvpnMs(),
        autostartDelayMs: getAutostartDelayMs(),
        autostartEnabled: isAutostartGluetunEnabled(),
    });
});

app.post('/api/test-failover', authenticateToken, async (req, res) => {
    try {
        await executeFailoverRotation({ mode: 'reject' });
        res.json({ message: 'Failover rotation executed.' });
    } catch (err) {
        console.error('[Test-Failover]', err.message);
        const status = err.code === 'LIFECYCLE_BUSY' ? 409 : 500;
        res.status(status).json({ error: err.message });
    }
});

app.post('/api/vpn/connectivity-test', authenticateToken, async (req, res) => {
    try {
        const out = await runOutboundConnectivityProbePersist();
        if (!out.ok && out.error === 'Gluetun engine container not found') {
            return res.status(404).json({ ok: false, error: out.error });
        }
        if (!out.ok && out.containerStatus) {
            return res.json({
                ok: false,
                error: out.error,
                containerStatus: out.containerStatus,
            });
        }
        res.json(out);
    } catch (err) {
        saveVpnConnectivityState({
            ok: false,
            error: err.message,
            publicIp: null,
            method: null,
            detail: err.message,
            at: new Date().toISOString(),
        });
        res.status(500).json({ ok: false, error: err.message });
    }
});

app.get('/api/gluetun-control/genkey', authenticateToken, (req, res) => {
    const chars = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const maxByte = 256 - (256 % chars.length); // 232
    let key = '';
    while (key.length < 22) {
        const bytes = crypto.randomBytes(32);
        for (let i = 0; i < bytes.length && key.length < 22; i++) {
            if (bytes[i] < maxByte) {
                key += chars[bytes[i] % chars.length];
            }
        }
    }
    res.json({ apiKey: key });
});

app.get('/api/gluetun-control', authenticateToken, async (req, res) => {
    let p = String(req.query.path || '/v1/portforward').trim();
    if (!p.startsWith('/')) p = `/${p}`;
    if (!/^\/v1\/[a-zA-Z0-9/_-]+$/.test(p)) {
        return res.status(400).json({ error: 'path must look like /v1/... (letters, numbers, slash, underscore, hyphen)' });
    }
    try {
        const containers = await docker.listContainers({ all: true });
        const g = findGluetunEngineContainer(containers);
        if (!g) return res.status(404).json({ error: 'Gluetun engine container not found' });
        const container = docker.getContainer(g.Id);
        const inspectData = await container.inspect();
        if (inspectData.State.Status !== 'running') {
            return res.status(503).json({ error: `Gluetun not running (${inspectData.State.Status})` });
        }
        const innerUrl = `http://127.0.0.1:8000${p}`;
        const envMap = envArrayToMap(inspectData?.Config?.Env);
        const authHeader = getGluetunControlAuthHeader(envMap);
        const cmd = buildControlWgetCmd(innerUrl, 8, authHeader);
        const ex = await container.exec({ Cmd: ['sh', '-c', cmd], AttachStdout: true, AttachStderr: true });
        const stream = await ex.start();
        const text = await collectExecOutput(stream, 12000);
        if (isControlAuthError(text)) {
            return res.status(401).json({
                error: 'Gluetun control server returned 401 Unauthorized. Configure an API key in Settings → Proxies & Control → Control Server.',
            });
        }
        const looksJson = /^\s*[\[{]/.test(text);
        if (looksJson) {
            try {
                return res.json(JSON.parse(text));
            } catch {
                return res.type('text/plain; charset=utf-8').send(text);
            }
        }
        res.type('text/plain; charset=utf-8').send(text || '');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/compose-snippet', authenticateToken, async (req, res) => {
    try {
        const containers = await docker.listContainers({ all: true });
        const gluetun = findGluetunEngineContainer(containers);
        if (!gluetun) return res.status(404).json({ error: 'Gluetun engine container not found' });
        const inspect = await docker.getContainer(gluetun.Id).inspect();
        const name = (inspect.Name || '/gluetun').replace(/^\//, '');
        const bindings = inspect.HostConfig?.PortBindings || {};
        const portLines = [];
        for (const [containerPort, hosts] of Object.entries(bindings)) {
            if (!hosts || !hosts.length) continue;
            const h = hosts[0];
            portLines.push(`      - "${(h.HostPort || h.hostPort || '?')}:${containerPort.split('/')[0]}"`);
        }
        const snippet = [
            '# Client service sharing Gluetun network namespace (outbound via VPN).',
            '# Adjust image, env, and volumes for your app.',
            'services:',
            '  myapp:',
            '    image: ghcr.io/your/image:latest',
            `    network_mode: "service:${name}"`,
            '    restart: unless-stopped',
            '',
            `# Published ports must stay on the "${name}" service in your Gluetun compose file.`,
            ...(portLines.length
                ? ['  # Example published ports on Gluetun (from current container):', `  # ${name}:`, '  #   ports:', ...portLines]
                : ['  # No published port bindings detected on this Gluetun container.']),
        ].join('\n');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.send(`${snippet}\n`);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── Integrations: qBittorrent ────────────────────────────────────────────────
app.get('/api/integrations/qbittorrent/status', authenticateToken, async (req, res) => {
    try {
        const { qbittorrent: q } = getGuiIntegrationConfig();
        console.log('[Integrations][qBittorrent] status request');
        if (!q.enabled) return res.json({ enabled: false });
        if (!q.url) return res.json({ enabled: true, configured: false });
        if ((!q.username || !q.password) && !q.apiKey) return res.json({ configured: true, ok: false, error: 'Missing credentials.' });

        const version = await qbittorrentRequest(q, { path: '/api/v2/app/version' });
        let transferInfo = null;
        try {
            const raw = await qbittorrentRequest(q, { path: '/api/v2/transfer/info' });
            transferInfo = JSON.parse(raw);
        } catch {
            transferInfo = null;
        }

        res.json({
            enabled: true,
            configured: true,
            ok: true,
            version: String(version || '').trim(),
            transferInfo,
        });
    } catch (e) {
        console.warn('[Integrations][qBittorrent] status failed:', e.message);
        res.json({ enabled: true, configured: true, ok: false, error: e.message || 'Failed to reach qBittorrent.' });
    }
});

app.post('/api/integrations/qbittorrent/bind-vpn', authenticateToken, async (req, res) => {
    try {
        const { qbittorrent: q } = getGuiIntegrationConfig();
        console.log('[Integrations][qBittorrent] bind-vpn request');
        if (!q.enabled) return res.status(400).json({ error: 'qBittorrent integration is disabled.' });
        if (!q.url) return res.status(400).json({ error: 'qBittorrent URL is not set.' });
        if ((!q.username || !q.password) && !q.apiKey) return res.status(400).json({ error: 'qBittorrent credentials missing.' });

        const netInterface = String(req.body?.net_interface || 'tun0');
        const bindIp = String(req.body?.net_bind_ip || '');

        const prefs = {
            current_network_interface: netInterface,
            current_interface_name: netInterface,
            current_interface_address: bindIp,
            net_interface: netInterface,
            net_bind_ip: bindIp,
        };
        const form = new URLSearchParams();
        form.set('json', JSON.stringify(prefs));

        await qbittorrentRequest(q, { path: '/api/v2/app/setPreferences', method: 'POST', form });

        console.log('[Integrations][qBittorrent] bind-vpn applied:', JSON.stringify(prefs));
        res.json({ ok: true, applied: prefs });
    } catch (e) {
        console.warn('[Integrations][qBittorrent] bind-vpn failed:', e.message);
        res.status(500).json({ ok: false, error: e.message || 'Failed to set qBittorrent preferences.' });
    }
});

app.get('/api/integrations/qbittorrent/details', authenticateToken, async (req, res) => {
    try {
        const { qbittorrent: q } = getGuiIntegrationConfig();
        console.log('[Integrations][qBittorrent] details request');
        if (!q.enabled) return res.json({ enabled: false });
        if (!q.url) return res.json({ enabled: true, configured: false });
        if ((!q.username || !q.password) && !q.apiKey) return res.json({ configured: true, ok: false, error: 'Missing credentials.' });

        const [versionRaw, transferRaw, prefsRaw] = await Promise.all([
            qbittorrentRequest(q, { path: '/api/v2/app/version' }),
            qbittorrentRequest(q, { path: '/api/v2/transfer/info' }),
            qbittorrentRequest(q, { path: '/api/v2/app/preferences' }),
        ]);

        let transferInfo = null;
        let preferences = null;
        try { transferInfo = JSON.parse(transferRaw); } catch { transferInfo = null; }
        try { preferences = JSON.parse(prefsRaw); } catch { preferences = null; }

        // Optional: enforce safe binding when toggle is on.
        try {
            const r = await qbittorrentEnsureBindTun0(q, preferences);
            if (r?.changed) {
                const prefsRaw2 = await qbittorrentRequest(q, { path: '/api/v2/app/preferences' });
                try { preferences = JSON.parse(prefsRaw2); } catch { /* keep old */ }
            }
        } catch (e) {
            console.warn('[Integrations][qBittorrent] auto-bind failed:', e.message);
        }

        res.json({
            enabled: true,
            configured: true,
            ok: true,
            version: String(versionRaw || '').trim(),
            transferInfo,
            preferences: preferences
                ? {
                      net_interface: preferences.current_network_interface ?? preferences.net_interface ?? null,
                      net_bind_ip: preferences.current_interface_address ?? preferences.net_bind_ip ?? null,
                      listen_port: preferences.listen_port ?? null,
                  }
                : null,
            vpn: {
                forwardedPort: Number.isFinite(Number(lastForwardedPort)) ? Number(lastForwardedPort) : null,
            },
        });
    } catch (e) {
        console.warn('[Integrations][qBittorrent] details failed:', e.message);
        res.json({ enabled: true, configured: true, ok: false, error: e.message || 'Failed to reach qBittorrent.' });
    }
});

app.post('/api/integrations/qbittorrent/torrents/pause-all', authenticateToken, async (req, res) => {
    try {
        const { qbittorrent: q } = getGuiIntegrationConfig();
        console.log('[Integrations][qBittorrent] pause-all request');
        if (!q.enabled) return res.status(400).json({ error: 'qBittorrent integration is disabled.' });
        if (!q.url) return res.status(400).json({ error: 'qBittorrent URL is not set.' });
        if ((!q.username || !q.password) && !q.apiKey) return res.status(400).json({ error: 'qBittorrent credentials missing.' });
        
        await qbittorrentPauseAll(q);
        
        console.log('[Integrations][qBittorrent] pause-all applied');
        res.json({ ok: true });
    } catch (e) {
        console.warn('[Integrations][qBittorrent] pause-all failed:', e.message);
        res.status(500).json({ ok: false, error: e.message || 'Failed to pause torrents.' });
    }
});

app.post('/api/integrations/qbittorrent/torrents/resume-all', authenticateToken, async (req, res) => {
    try {
        const { qbittorrent: q } = getGuiIntegrationConfig();
        console.log('[Integrations][qBittorrent] resume-all request');
        if (!q.enabled) return res.status(400).json({ error: 'qBittorrent integration is disabled.' });
        if (!q.url) return res.status(400).json({ error: 'qBittorrent URL is not set.' });
        if ((!q.username || !q.password) && !q.apiKey) return res.status(400).json({ error: 'qBittorrent credentials missing.' });
        
        await qbittorrentResumeAll(q);
        
        console.log('[Integrations][qBittorrent] resume-all applied');
        res.json({ ok: true });
    } catch (e) {
        console.warn('[Integrations][qBittorrent] resume-all failed:', e.message);
        res.status(500).json({ ok: false, error: e.message || 'Failed to resume torrents.' });
    }
});

app.post('/api/integrations/qbittorrent/sync-port-forward', authenticateToken, async (req, res) => {
    try {
        const { qbittorrent: q } = getGuiIntegrationConfig();
        console.log('[Integrations][qBittorrent] sync-port-forward request');
        if (!q.enabled) return res.status(400).json({ error: 'qBittorrent integration is disabled.' });
        if (!q.url) return res.status(400).json({ error: 'qBittorrent URL is not set.' });
        if ((!q.username || !q.password) && !q.apiKey) return res.status(400).json({ error: 'qBittorrent credentials missing.' });
        const port = Number(lastForwardedPort);
        if (!Number.isFinite(port) || port <= 0) {
            return res.status(400).json({ error: 'No forwarded port detected from the VPN monitor.' });
        }
        const prefs = await qbittorrentSetListenPort(q, port);
        console.log('[Integrations][qBittorrent] sync-port-forward applied:', port);
        res.json({ ok: true, applied: prefs, forwardedPort: port });
    } catch (e) {
        console.warn('[Integrations][qBittorrent] sync-port-forward failed:', e.message);
        res.status(500).json({ ok: false, error: e.message || 'Failed to sync port.' });
    }
});

app.post('/api/integrations/qbittorrent/apply-safe-defaults', authenticateToken, async (req, res) => {
    try {
        const { qbittorrent: q } = getGuiIntegrationConfig();
        console.log('[Integrations][qBittorrent] apply-safe-defaults request');
        if (!q.enabled) return res.status(400).json({ error: 'qBittorrent integration is disabled.' });
        if (!q.url) return res.status(400).json({ error: 'qBittorrent URL is not set.' });
        if ((!q.username || !q.password) && !q.apiKey) return res.status(400).json({ error: 'qBittorrent credentials missing.' });
        const applied = await qbittorrentApplySafeDefaults(q);
        console.log('[Integrations][qBittorrent] apply-safe-defaults applied');
        res.json({ ok: true, applied });
    } catch (e) {
        console.warn('[Integrations][qBittorrent] apply-safe-defaults failed:', e.message);
        res.status(500).json({ ok: false, error: e.message || 'Failed to apply safe defaults.' });
    }
});

// ─── Integrations: SABnzbd ────────────────────────────────────────────────────
app.get('/api/integrations/sabnzbd/details', authenticateToken, async (req, res) => {
    try {
        const { sabnzbd: s } = getGuiIntegrationConfig();
        console.log('[Integrations][SABnzbd] details request');
        if (!s.enabled) return res.json({ enabled: false });
        if (!s.url) return res.json({ enabled: true, configured: false });
        if (!s.apiKey) return res.json({ enabled: true, configured: true, ok: false, error: 'Missing API key.' });

        const [queue, server] = await Promise.all([
            sabFetchJson(s, { mode: 'queue' }),
            sabFetchJson(s, { mode: 'server_stats' }),
        ]);

        const q = queue?.queue || null;
        const connected = q ? (q.status || q.state || null) : null;
        const speed = q ? (q.kbpersec ?? q.speed ?? null) : null;
        const slots = Array.isArray(q?.slots) ? q.slots : [];

        res.json({
            enabled: true,
            configured: true,
            ok: true,
            version: server?.version || server?.data?.version || null,
            queue: {
                status: connected,
                kbpersec: speed != null ? Number(speed) : null,
                sizeLeft: q?.mbleft ?? q?.sizeleft ?? null,
                timeLeft: q?.timeleft ?? null,
                paused: q?.paused ?? null,
                nzoCount: q?.noofslots != null ? Number(q.noofslots) : slots.length,
            },
        });
    } catch (e) {
        console.warn('[Integrations][SABnzbd] details failed:', e.message);
        res.json({ enabled: true, configured: true, ok: false, error: e.message || 'Failed to reach SABnzbd.' });
    }
});

app.post('/api/integrations/sabnzbd/pause', authenticateToken, async (req, res) => {
    try {
        const { sabnzbd: s } = getGuiIntegrationConfig();
        console.log('[Integrations][SABnzbd] pause request');
        if (!s.enabled) return res.status(400).json({ error: 'SABnzbd integration is disabled.' });
        if (!s.url) return res.status(400).json({ error: 'SABnzbd URL is not set.' });
        if (!s.apiKey) return res.status(400).json({ error: 'SABnzbd API key missing.' });
        await sabPause(s);
        console.log('[Integrations][SABnzbd] pause applied');
        res.json({ ok: true });
    } catch (e) {
        console.warn('[Integrations][SABnzbd] pause failed:', e.message);
        res.status(500).json({ ok: false, error: e.message || 'Failed to pause SABnzbd.' });
    }
});

app.post('/api/integrations/sabnzbd/resume', authenticateToken, async (req, res) => {
    try {
        const { sabnzbd: s } = getGuiIntegrationConfig();
        console.log('[Integrations][SABnzbd] resume request');
        if (!s.enabled) return res.status(400).json({ error: 'SABnzbd integration is disabled.' });
        if (!s.url) return res.status(400).json({ error: 'SABnzbd URL is not set.' });
        if (!s.apiKey) return res.status(400).json({ error: 'SABnzbd API key missing.' });
        await sabResume(s);
        console.log('[Integrations][SABnzbd] resume applied');
        res.json({ ok: true });
    } catch (e) {
        console.warn('[Integrations][SABnzbd] resume failed:', e.message);
        res.status(500).json({ ok: false, error: e.message || 'Failed to resume SABnzbd.' });
    }
});

app.get('/api/homelab/backups', authenticateToken, (req, res) => {
    try {
        if (!DATA_DIR) return res.json({ backups: [] });
        const dir = path.join(DATA_DIR, 'backups');
        if (!fs.existsSync(dir)) return res.json({ backups: [] });
        const backups = fs
            .readdirSync(dir)
            .filter((f) => f.endsWith('.tar.gz'))
            .map((f) => {
                const fp = path.join(dir, f);
                const st = fs.statSync(fp);
                return { name: f, size: st.size, mtime: st.mtime.toISOString() };
            })
            .sort((a, b) => Date.parse(b.mtime) - Date.parse(a.mtime));
        res.json({ backups });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/homelab/backup-run', authenticateToken, async (req, res) => {
    try {
        const r = await runDataBackup();
        if (!r.ok) return res.status(500).json(r);
        res.json(r);
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

function maybeRunScheduledBackup() {
    const gui = readGuiEnv();
    // BUG 10: parseFloat ignores any argument beyond the first; the '10' radix was
    // a copy-paste from parseInt and was silently ignored. Removed to avoid confusion.
    const hrs = parseFloat(String(gui.GUI_BACKUP_INTERVAL_HOURS || '0'));
    if (!DATA_DIR || !Number.isFinite(hrs) || hrs <= 0) return;
    const st = loadHomelabState();
    const last = st.lastScheduledBackupAt ? Date.parse(st.lastScheduledBackupAt) : 0;
    if (last && Date.now() - last < hrs * 3600000 - 60_000) return;
    runDataBackup().then((r) => {
        if (r.ok) mergeHomelabState({ lastScheduledBackupAt: new Date().toISOString() });
    });
}

// Start checker after a short delay
setTimeout(checkVPN, 15000);
setInterval(maybeRunScheduledBackup, 15 * 60 * 1000);
setInterval(() => {
    enrichCurrentSessionFromLogs(false).catch((e) => {
        console.error('[Sessions] Background IP enrichment failed:', e.message);
    });
}, 45000);

const PORT = parseInt(process.env.PORT || '3000', 10);
const server = app.listen(PORT, () => {
    console.log(`Gluetun GUI API server running on http://localhost:${PORT}`);
    try {
        maybeRunScheduledBackup();
    } catch (e) {
        console.error('[Backup] Initial scheduled check failed:', e.message);
    }
    // If Gluetun is down but we have a persisted GUI VPN config, auto-apply it (same pipeline as Save)
    // and run the same outbound connectivity probe used by "Save & connect".
    setTimeout(() => {
        maybeAutostartGluetunOnStartup().catch((e) => console.error('[Startup] Autostart crashed:', e.message));
    }, getAutostartDelayMs());
});

// ── Graceful Shutdown ────────────────────────────────────────────────────────────────────────────
function gracefulShutdown(signal) {
    console.log(`[Shutdown] ${signal} received — shutting down gracefully.`);
    // Flush session data before exit
    try { saveSessions(); } catch { /* best-effort */ }
    // Destroy any open SSE log streams
    try {
        if (Array.isArray(logStreams)) logStreams.forEach(s => { try { s.destroy(); } catch { /* ignore */ } });
    } catch { /* ignore */ }
    server.close((err) => {
        if (err) console.error('[Shutdown] Error closing server:', err.message);
        console.log('[Shutdown] HTTP server closed. Exiting.');
        process.exit(0);
    });
    // Force exit after 10s if server.close() hangs
    setTimeout(() => {
        console.error('[Shutdown] Forced exit after timeout.');
        process.exit(1);
    }, 10000).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
