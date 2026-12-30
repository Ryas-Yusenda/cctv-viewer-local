# Local CCTV Viewer

A self-hosted Windows dashboard for viewing and managing local RTSP cameras,

The application has no recording, playback history, cloud services, or internet-facing access. It uses a single local administrator account and should only be reachable from a trusted LAN or VPN. For protection against network interception, configure HTTPS with a certificate trusted by the host and client devices.

## Requirements

- Windows 10 or 11, 64-bit
- Google Chrome for the Windows desktop installer
- Rust/Cargo and Node.js/npm for manual setup only (Node.js is used only to build the dashboard)
- A trusted local network shared by the Windows host and cameras
- Internet access during manual setup to download Rust crates, frontend npm packages, and the official MediaMTX Windows release. The desktop installer includes the runtime components and needs no internet connection after download.
- An RTSP-enabled camera and its local RTSP URL for live-stream verification

No Docker, Python, Home Assistant, or cloud account is used.

## Installation

### Windows desktop installer

The GitHub Actions workflow builds a standalone per-user Windows installer. It includes a small native system-tray controller, Rust backend, dashboard, and MediaMTX. It does not use Electron; the dashboard opens in Google Chrome.

- Download `Local-CCTV-Setup-<version>-x64.exe` from the repository's **Releases** page, or download the installer artifact from a workflow run.
- Run the installer and launch **Local CCTV** from the desktop or Start menu. It starts the local service and opens the dashboard in Google Chrome.
- The app stays in the Windows system tray. Right-click the tray icon to check or uncheck **Autostart**, and to choose **Start Local CCTV**, **Stop Local CCTV**, **Open Local CCTV** (opens Chrome), **Show Logs**, or **Exit**.
- Camera settings, the administrator account, and the credential-encryption key are stored in `%APPDATA%\Local CCTV\data`. They are kept when the app is uninstalled; back up this folder securely. Uninstall removes the entire installation directory, including MediaMTX-generated files.
- Push a version tag such as `v1.0.0` to build the installer and publish it as a GitHub Release. Pushes to `main`, pull requests, and manual workflow runs also build an installer artifact.

The installer is not code-signed, so Windows SmartScreen may show a warning. Only install releases you trust. LAN access still requires the Windows Firewall rules described below.

### Manual setup

1. Install Rust/Cargo from the official Rust distribution, the Visual Studio C++ Build Tools, and Node.js/npm for the frontend build.
2. Open this project folder.
3. Run `install.bat`. It compiles the Rust backend, installs frontend packages from its lockfile, downloads the pinned MediaMTX Windows amd64 archive and verifies its SHA-256 digest, then builds the dashboard.
4. Run `start.bat` once to initialize `data/cameras.sqlite` and the local credential encryption key.
5. Keep the `data` directory private to the Windows account running the app. It contains the database and the key used to encrypt saved credentials. Back up or move both together; losing the key makes saved camera credentials unreadable.

The installed Rust backend and MediaMTX executable are local after setup. The dashboard does not load external fonts, scripts, or assets at runtime.

## Start and stop (manual setup)

- Run `start.bat`. The Rust backend serves the production React build on port 8000 and starts its own MediaMTX child process.
- Open the URL printed by `start.bat`. On first use, create the administrator password from the host computer; initial setup is restricted to loopback access. Subsequent visits require sign-in.
- Run `stop.bat` to request a graceful shutdown of the backend and the MediaMTX process it started. It does not terminate unrelated processes.
- Backend output appears in the minimized Local CCTV Backend window. Close it only after using `stop.bat`.

The backend binds to `0.0.0.0` so LAN clients can connect. API and dashboard requests from non-private network addresses are rejected, and camera/stream APIs require an administrator session. MediaMTX management, HLS, and WebRTC signaling HTTP listeners are bound to loopback; authenticated HLS and WHEP requests are proxied by the backend. WebRTC media still uses the configured UDP port.

### Optional configuration

Copy `.env.example` to `.env` and adjust ports or paths before starting. Relative paths are resolved from the project root. `MAX_ACTIVE_STREAMS` sets the server-enforced combined viewer limit (1–64, default 16); the layout selector only offers grid sizes up to that limit, and larger camera lists are paginated so off-page players are unmounted. If changing the app or WebRTC UDP port, update the matching firewall rule. The MediaMTX API and browser HTTP listeners are always derived as loopback ports.

| Variable                        | Default                 | Purpose                                                          |
| ------------------------------- | ----------------------- | ---------------------------------------------------------------- |
| `PORT`                          | `8000`                  | LAN-facing dashboard/API TCP port                                |
| `DATA_DIR`                      | `data`                  | Local database, credential-encryption key, and PID directory     |
| `DATABASE_PATH`                 | `data\cameras.sqlite`   | Camera and admin configuration database                          |
| `MEDIAMTX_PATH`                 | `mediamtx\mediamtx.exe` | Local MediaMTX executable                                        |
| `MEDIAMTX_CONFIG`               | `data\mediamtx.yml`     | Generated gateway configuration                                  |
| `MEDIAMTX_API_PORT`             | `9997`                  | Loopback-only MediaMTX management API                            |
| `MEDIAMTX_HLS_PORT`             | `8888`                  | Loopback-only HLS listener, proxied through the app              |
| `MEDIAMTX_WEBRTC_PORT`          | `8889`                  | Loopback-only WHEP listener, proxied through the app             |
| `MEDIAMTX_WEBRTC_UDP_PORT`      | `8189`                  | LAN-facing WebRTC media UDP port                                 |
| `MAX_ACTIVE_STREAMS`            | `16`                    | Maximum combined viewer sessions, from 1 to 64                   |
| `TLS_CERT_PATH`, `TLS_KEY_PATH` | unset                   | Matching certificate/private-key paths; set both to enable HTTPS |

For HTTPS, set both `TLS_CERT_PATH` and `TLS_KEY_PATH` to a certificate and matching private key. The certificate should be trusted by the Windows host and every viewing device, and its subject alternative names must include the hostnames/IP addresses clients use, including `127.0.0.1` for the local start/stop health checks. `start.bat` and `stop.bat` infer the scheme from these settings. Without TLS, use only a trusted network; passwords and session cookies are not encrypted in transit.

## Windows Firewall and LAN access

Allow inbound traffic only from the trusted local subnet. Do not configure router port forwarding or expose these ports to the internet.

Required rules for clients to reach the application:

- TCP 8000: dashboard, authenticated API, HLS proxy, and WebRTC signaling proxy
- UDP 8189: WebRTC media (MediaMTX default)

For example, in an elevated PowerShell window, replace `192.168.1.0/24` with the actual LAN subnet:

```powershell
New-NetFirewallRule -DisplayName "Local CCTV Web" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8000 -RemoteAddress 192.168.1.0/24
New-NetFirewallRule -DisplayName "Local CCTV WebRTC Media" -Direction Inbound -Action Allow -Protocol UDP -LocalPort 8189 -RemoteAddress 192.168.1.0/24
```

WebRTC ICE candidates are generated from the host's active non-loopback IPv4 addresses. If the machine has multiple network adapters or a VPN, verify the advertised/useable interface is the camera/client LAN. MediaMTX settings are generated at `data/mediamtx.yml` when the backend starts.

## RTSP troubleshooting

- **Test connection fails:** verify the camera IP, RTSP port, complete model-specific path, username, password, and that RTSP is enabled. Test from the Windows host's LAN, not a guest Wi-Fi network.
- **Camera Offline:** use the camera card's reconnect button and check camera power/network connectivity. Status is based on MediaMTX's source connection, not a simulated feed.
- **RTSP test succeeds but browser is offline:** confirm firewall access to the app TCP port and WebRTC UDP port. Verify the LAN IP printed by `start.bat` is the address the client uses.
- **HLS fallback does not play:** confirm access to the app TCP port. HLS is proxied through the authenticated backend; WebRTC is generally lower latency.
- **Connection timeouts:** the camera may reject too many streams or use a different main/sub-stream RTSP path. Use the camera's supported stream profile and avoid configuring duplicate paths.
- Use only private LAN IPs or hostnames that resolve exclusively to private LAN addresses. URLs with embedded username/password are disallowed; enter those values in their dedicated fields.

## MediaMTX troubleshooting

- Run `install.bat` again if `mediamtx/mediamtx.exe` is missing. It downloads the pinned official Windows release and verifies its archive checksum.
- Confirm ports 8888/TCP, 8889/TCP, 8189/UDP, and 9997/TCP are not occupied. The MediaMTX HTTP and management ports bind to loopback; only the app TCP and WebRTC UDP ports need LAN firewall access. The RTSP server listener is disabled.
- The MediaMTX API is intentionally bound to `127.0.0.1`. Do not change it to a LAN/public interface. HLS viewer leases expire after 60 seconds without activity; WHEP sessions are released when the player closes and have a 12-hour stale-session expiry.
- Inspect `data/mediamtx.yml` for WebRTC additional LAN hosts and the selected listener ports. It is generated from active network adapters on backend start; restart the app after changing adapters.
- `stop.bat` stops the MediaMTX child launched by the backend. Do not manually kill unrelated MediaMTX instances.

## API

All responses use `{ "success": true, "data": ... }` or `{ "success": false, "error": "..." }`. Request bodies are validated by the Rust backend.

| Method | Route                                 | Purpose                                                   |
| ------ | ------------------------------------- | --------------------------------------------------------- |
| GET    | `/api/health`                         | Backend and MediaMTX health                               |
| GET    | `/api/auth/status`                    | Check initial setup and session state                     |
| POST   | `/api/auth/setup`                     | Create the local administrator (loopback only, first use) |
| POST   | `/api/auth/login`                     | Sign in                                                   |
| POST   | `/api/auth/logout`                    | Revoke the current session                                |
| GET    | `/api/cameras`                        | List cameras (no credentials)                             |
| POST   | `/api/cameras`                        | Add a camera                                              |
| GET    | `/api/cameras/:id`                    | Get a camera (no credentials)                             |
| PUT    | `/api/cameras/:id`                    | Update camera settings                                    |
| DELETE | `/api/cameras/:id`                    | Remove a camera and its MediaMTX path                     |
| POST   | `/api/cameras/test`                   | Test a local RTSP source                                  |
| GET    | `/api/cameras/:id/status`             | Read MediaMTX source status                               |
| GET    | `/api/streams/:id`                    | Get WebRTC/HLS playback endpoints                         |
| GET    | `/api/streams/:id/hls/*`              | Authenticated HLS proxy                                   |
| POST   | `/api/streams/:id/webrtc`             | Authenticated WHEP negotiation                            |
| DELETE | `/api/streams/:id/webrtc/:resourceId` | Close a WHEP viewer session                               |
| DELETE | `/api/streams/:id/hls`                | Release the current viewer's HLS lease                    |

`POST /api/cameras/test` and camera create/update accept `name`, `rtspUrl`, and optional `username`/`password`. Camera API responses never include usernames or passwords. On update, omitted credentials remain unchanged; set `clearCredentials: true` to remove them.

All camera and stream API routes require an authenticated administrator session. Mutating requests require a same-origin `Origin` header. `/api/health` remains unauthenticated and contains only service health state.

## Development and verification

```powershell
npm ci --prefix frontend
npm --prefix frontend run build
cargo run --manifest-path backend\Cargo.toml
```

The tray controller can be compiled with the .NET Framework C# compiler on Windows. The GitHub Actions workflow builds the Rust backend and packages it with the controller, frontend, and MediaMTX.

The Vite development server proxies `/api` to port 8000. For production, `install.bat` builds `frontend/dist`; the Rust backend serves this directory during manual setup. The Windows installer places `index.html` and all dashboard assets directly in `{app}\frontend`, without nested `dist` or `assets` directories.

Live stream playback must be verified with a reachable RTSP camera. Without a physical camera, REST validation, persistence, MediaMTX process/API integration, and the frontend build can be checked, but successful camera streaming cannot be claimed.

The configured viewer cap limits browser delivery sessions, not RTSP source pulls: current MediaMTX paths are not on-demand, so each saved camera can keep one upstream RTSP connection active even when off-page. On-demand sources, substream profiles, automated recovery supervision, performance telemetry, and measured 32–64-camera capacity remain future work.
