# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
where version tags exist.

## [Unreleased]

## [0.5.3] — 2026-12-02

### Fixed

- **Gluetun `:latest` (v3.41+/Alpine 3.24/OpenVPN 2.7) Compatibility**: Updated OpenVPN version options and automatic config/container env migration from removed `2.6` to `2.7`; stopped emitting legacy `DOT=on/off` (which disabled Gluetun's built-in `DNS_SERVER`) and removed obsolete `BLOCK_SURVEILLANCE`.
- **Per-Provider Server Lists (`gluetun-servers`)**: Migrated server and PIA OpenVPN region lookups from the removed `qdm12/gluetun/.../servers.json` URL to per-provider JSON files in `qdm12/gluetun-servers`.
- **PIA WireGuard Config Generation**: Patched `pia-wg-config` to prefer PIA's public `/api/client/v2/token` endpoint with 15s HTTP timeouts and direct IP dialing with TLS SNI (preventing 30s timeouts on regional metadata servers and mixed-case CN mismatches), and preserved control server/DNS/MTU settings across WireGuard regeneration.
- **Control Server 401 Detection**: Updated GNU `wget` invocation inside Gluetun to capture `401 Unauthorized` errors cleanly without silencing output, preventing repeated 401 log spam, false port-forwarding failures, and blank `/api/gluetun-control` responses.
- **Dashboard Widgets**: Updated DNS/Firewall and Proxy/Ports widgets to read current Gluetun env vars (`DNS_SERVER`, `DNS_UPSTREAM_RESOLVER_TYPE`, `DNS_UPSTREAM_PLAIN_ADDRESSES`, `HTTP_CONTROL_SERVER_ADDRESS`) with legacy fallbacks.

## [0.5.2] — 2026-11-01

### Added

- **Proxy Auto-Turn-On on Startup & Rebuild**: Added dedicated toggles (`GUI_AUTO_ENABLE_HTTP_PROXY` and `GUI_AUTO_ENABLE_SHADOWSOCKS`) under Local Proxies settings to automatically enforce HTTP Proxy and Shadowsocks across reboots, rebuilds, and image repulls.
- **Engine Proxy State Reconciliation**: Startup health checks now inspect running Gluetun engine container flags and automatically re-apply saved proxy configuration if the container is running without expected proxies.
- **PIA WireGuard Proxy Preservation**: Preserved HTTP Proxy and Shadowsocks parameters across PIA WireGuard configuration regeneration and key rotation.

## [0.5.1] — 2026-10-20

### Added

- **Keyboard Save Shortcut (`⌘S` / `Ctrl+S`)**: instant configuration saving from anywhere within Settings without requiring manual scrolling.
- **Contextual Settings Category Headers**: compact `.settings-tab-intro` cards providing concise visual summaries and icons for each configuration domain.
- **Subtab Deep-Linking**: full navigation and state support for all subtabs (`generalSubTab`, `dnsSubTab`, `networkSubTab`, `proxiesSubTab`, `advancedSubTab`, `appSubTab`) via Command Palette and internal links.

### Changed

- **Balanced Settings Navigation Grid**: restructured main settings tabs into a symmetrical 6-column desktop / 2-column mobile grid (`.settings-tabs-grid`), eliminating lopsided flex wrapping.
- **Segmented Control Subtab Bar**: modernized subtab navigation into cohesive segmented pill bars (`.settings-subtab-bar`) across all configuration sections.
- **Sidebar & Layout Stability**: resolved flex distribution bug in main layout, enforced 240px desktop expanded / 68px rail collapsed dimensions, and added solid backdrop/opacity styling for mobile off-canvas drawer navigation.
- **Topbar Notifications Bell & Clipboard Hardening**: converted notifications trigger into a compact icon action button with badge counter and added plain HTTP LAN fallback for public IP copying.

## [0.5.0] — 2026-10-20

### Added

- **Persistent Global Topbar**: sticky telemetry header displaying live connection status, public IP with copy-to-clipboard, quick container restart button, notifications bell, quick theme selector dropdown (all 11 themes), and `⌘K` command palette launcher.
- **Global Command Palette (`⌘K` / `Ctrl+K`)**: keyboard-first launcher supporting instant page navigation, deep links to settings tabs, quick engine actions (Restart, Probe, Failover), and live theme switching.
- **Hero Connection Status Center**: glanceable dashboard overview card featuring active connection state, provider & protocol badges, public IP with copy-to-clipboard, live uptime, inline primary action buttons, and a 4-column telemetry strip (Incoming Speed, Outgoing Speed, Port Forwarding, and Tunnel Health).
- **Settings Omni-Search & Cross-Tab Navigator**: interactive search indexing all 6 settings categories with live matched tab badges, 1-click jump chips, and sub-tab synchronization.
- **Logs Diagnostic Severity Chips**: real-time error, warning, and total count badges in the log viewer with 1-click filtering to quickly isolate issues.
- **Gluetun v3.39.1+ Control Server Authentication**: native support for `GLUETUN_CONTROL_SERVER_API_KEY`, `HTTP_CONTROL_SERVER_AUTH_DEFAULT_ROLE`, Base58 key generation, automatic 401 error detection, and CRLF injection sanitization.

### Changed

- **Dual-Mode Desktop Sidebar**: upgraded desktop sidebar to collapse into a clean 68px icon rail (preserving accessible 1-click navigation without obscuring main content) with persistent state stored in `localStorage`.
- **Centralized Status Polling**: unified telemetry polling into `VpnStatusContext` with non-overlapping sequential request tracking to eliminate race conditions, duplicate network requests, and stale state overwrites.

## [0.4.4] — 2026-07-06

### Added

- **Environment customizability**: added `GLUETUN_CONTAINER_NAME` variable to override the target container name, and `PORT` variable to customize the HTTP API port.

### Changed

- **Persistent JWT Secret**: if `DATA_DIR` is set, a random JWT secret is generated and persisted in `jwt-secret` so logins persist across container restarts.
- **Graceful Shutdown**: the server now cleanly flushes sessions and terminates SSE connections on `SIGTERM` / `SIGINT`.

### Fixed

- **Docker Compose entrypoint binary**: corrected the `gluetun` entrypoint wrapper to run `/gluetun-entrypoint` instead of the `/gluetun` directory.
- **Bootstrap Seeding**: automatically seeds a safe placeholder `gluetun.env` both in Docker Compose and at server initialization to prevent immediate container exits during fresh setup.
- **Password edge cases**: parsed `GUI_PASSWORD` allowing passwords containing `=` characters (fixes audit finding SEC-8).
- **Security Hardening**: added `Helmet` HTTP headers middleware and configured login rate limiting via `express-rate-limit`.

## [0.4.3] — 2026-04-24

### Added

- **WireGuard `.conf` import** for non-PIA providers: import a standard WireGuard config file (e.g. Privado) and populate `WIREGUARD_*` fields directly in Settings.
- **Integrations system (initial)** under **Settings → This app → Integrations** with per-integration enable toggles and optional dashboard widgets.
- **qBittorrent integration**: connection test, live details, bind-to-VPN action, port-forward sync, pause/resume, “safe defaults”, optional auto-pause/resume on VPN transitions, and a dashboard widget with compact quick actions.
- **SABnzbd integration**: live details (queue/speed), pause/resume, optional auto-pause/resume on VPN transitions, and a dashboard widget with compact quick actions.
- **New dashboard widgets**: qBittorrent and SABnzbd (both gated by integration enabled + “Enable dashboard widget” toggle).

### Changed

- **Dashboard widgets**: add optional qBittorrent and SABnzbd tiles (gated by integration settings) and reuse a single widget component for each integration’s UI + dashboard.

## [0.4.2] — 2026-04-20

### Added

- **Startup autostart:** if persisted `gui-config.env` looks like a full VPN profile and the Gluetun engine container is **not running**, the GUI server applies that config (same pipeline as **Save**) and runs the **Save & connect** outbound probe. Opt out with **`GUI_AUTOSTART_GLUETUN=off`** on the GUI container.

### Changed

- Moved Gluetun engine **image / digest / update hint** out of the Dashboard VPN status widget into **Settings → This app** and **About**.

### Documentation

- `docs/FEATURES.md` updated to reflect where engine image details are shown.
- `docs/OPERATIONS.md`: document startup autostart and `GUI_AUTOSTART_GLUETUN`.

## [0.4.1] — 2026-04-20

### Added

- About page: link the latest changelog line to GitHub `CHANGELOG.md`.
- `patches/README.md` documenting the `pia-wg-config` TLS fallback patch; root README links to it.

### Changed

- Port-forward monitoring treats **`VPN_PORT_FORWARDING=on`** like PIA’s toggle for health checks (native Gluetun PF integrations for supported providers).
- Dashboard VPN status widget shows a **server** label when available (e.g. pinned `SERVER_NAMES` for PIA WireGuard).

### Fixed

- `/api/about` reads `CHANGELOG.md` from the runtime image path so the About page shows the latest release line in Docker builds.
- Ignore `gui-homelab-state.json` in git (runtime/homelab timestamps should not be committed).

### Documentation

- `docs/MONITORING.md`, `docs/FEATURES.md`, `docs/ARCHITECTURE.md`, `docs/DOCKER.md` updated for `/api/about`, VPN port-forward monitoring semantics, and local image build notes (`build.sh`).

## [0.4.0] — 2026-04-20

This release focuses on day-to-day usability: dashboard customization, better notifications, richer network/log tooling, and hardening the PIA automation path.

### Added

- Dashboard widgets system with per-widget visibility, persistence, and a dedicated Settings section.
- Drag/resize dashboard layout with **Edit/Lock** mode (layout saved in the browser).
- Network Monitor UX improvements (live/pause, refresh interval, history controls) and per-interface visibility toggles.
- System Logs page enhancements including multi-select filters for **Sources** and **Level**, pause/buffer, and performance controls.
- About page version panel showing app version, latest changelog release, and build/commit metadata.
- `build.sh` helper to build (and optionally push) images with commit metadata baked in.

### Changed

- Notifications and toast system deduplication to prevent repeated popups for the same underlying event.
- Notification bell popover rendering to use a portal so it stays on top of widgets/sidebar and isn’t clipped.
- Sidebar navigation layout and styling for clearer grouping and active-route visibility.
- PIA WireGuard region list loading can be filtered to PF-capable regions when port forwarding is enabled.

### Fixed

- PIA WireGuard token generation: on legacy-CN TLS failures, automatically retry via `https://www.privateinternetaccess.com/api/client/v2/token`.
- PIA WireGuard token fallback TLS trust: use system roots (and ensure runtime image includes `ca-certificates`) to avoid `unknown authority`.
- Network metrics interface completeness: include tunnel interfaces (e.g. `tun0`) by enriching Docker stats with `/proc/net/dev`.
- Port-forward monitoring false negatives when Gluetun control server endpoints return auth errors (avoid counting as failures when PF status cannot be read).

### Documentation

- Expanded PIA docs (PF-only region filtering, `SERVER_NAMES` pinning, token TLS fallback) and troubleshooting for PF gateway timeouts.

## [0.1.0] — 2026-04-19

Initial public documentation snapshot for the Docker-published stack.

### Documentation

- Added operator guides: troubleshooting, reverse proxy, PIA notes, environment reference, client stack patterns.
- Added `CONTRIBUTING.md`, `SECURITY.md`, and root `LICENSE` (ISC).

### Highlights

- React + Vite UI with JWT auth; Express API and Docker socket orchestration.
- Settings aligned with Gluetun env; save-with-diff; PIA WireGuard / OpenVPN flows including region failover.
- Dashboard, network/session views, multiplexed logs (SSE), themes and notifications.
- Background VPN monitor, webhooks, optional `DATA_DIR` backups, config diff history, homelab status fields on `/api/status`.
