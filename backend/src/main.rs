use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use axum::{
    body::Body,
    extract::{ConnectInfo, Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{SecondsFormat, Utc};
use futures_util::TryStreamExt;
use rand::{rngs::OsRng, RngCore};
use reqwest::Client;
use rusqlite::{params, Connection, OptionalExtension};
use scrypt::{scrypt, Params as ScryptParams};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env, fs, io,
    io::Write,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::{Path as FsPath, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{net::TcpListener, sync::Notify, time::sleep};
use url::Url;

const SESSION_COOKIE: &str = "local_cctv_session";
const SESSION_LIFETIME: Duration = Duration::from_secs(12 * 60 * 60);
const LOGIN_WINDOW: Duration = Duration::from_secs(15 * 60);

#[derive(Clone)]
struct Config {
    root: PathBuf,
    data_dir: PathBuf,
    db_path: PathBuf,
    media_exe: PathBuf,
    media_config: PathBuf,
    host: String,
    port: u16,
    media_api_port: u16,
    hls_port: u16,
    webrtc_port: u16,
    webrtc_udp_port: u16,
    max_streams: usize,
    tls_cert: Option<PathBuf>,
    tls_key: Option<PathBuf>,
}

impl Config {
    fn load() -> Result<Self, String> {
        let root = env::var_os("APP_ROOT")
            .map(PathBuf::from)
            .unwrap_or(env::current_dir().map_err(|error| error.to_string())?);
        let config_path = root.join(".env");
        if config_path.is_file() {
            dotenvy::from_path(&config_path)
                .map_err(|error| format!("Could not read .env: {error}"))?;
        }
        let resolve = |key: &str, fallback: &str| {
            let value = env::var_os(key)
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(fallback));
            if value.is_absolute() {
                value
            } else {
                root.join(value)
            }
        };
        let port = env_port("PORT", 8000)?;
        let media_api_port = env_port("MEDIAMTX_API_PORT", 9997)?;
        let hls_port = env_port("MEDIAMTX_HLS_PORT", 8888)?;
        let webrtc_port = env_port("MEDIAMTX_WEBRTC_PORT", 8889)?;
        let webrtc_udp_port = env_port("MEDIAMTX_WEBRTC_UDP_PORT", 8189)?;
        let max_streams = env::var("MAX_ACTIVE_STREAMS")
            .unwrap_or_else(|_| "16".into())
            .parse::<usize>()
            .map_err(|_| "MAX_ACTIVE_STREAMS must be an integer between 1 and 64.".to_string())?;
        if !(1..=64).contains(&max_streams) {
            return Err("MAX_ACTIVE_STREAMS must be an integer between 1 and 64.".into());
        }
        let tls_cert = env::var_os("TLS_CERT_PATH")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        let tls_key = env::var_os("TLS_KEY_PATH")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        if tls_cert.is_some() != tls_key.is_some() {
            return Err("TLS_CERT_PATH and TLS_KEY_PATH must be configured together.".into());
        }
        let resolve_optional =
            |path: Option<PathBuf>| path.map(|p| if p.is_absolute() { p } else { root.join(p) });
        Ok(Self {
            data_dir: resolve("DATA_DIR", "data"),
            db_path: resolve("DATABASE_PATH", "data/cameras.sqlite"),
            media_exe: resolve("MEDIAMTX_PATH", "mediamtx/mediamtx.exe"),
            media_config: resolve("MEDIAMTX_CONFIG", "data/mediamtx.yml"),
            host: "0.0.0.0".into(),
            port,
            media_api_port,
            hls_port,
            webrtc_port,
            webrtc_udp_port,
            max_streams,
            tls_cert: resolve_optional(tls_cert),
            tls_key: resolve_optional(tls_key),
            root,
        })
    }

    fn media_api_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.media_api_port)
    }
}

fn env_port(name: &str, default: u16) -> Result<u16, String> {
    let value = env::var(name).unwrap_or_else(|_| default.to_string());
    value
        .parse::<u16>()
        .ok()
        .filter(|port| *port > 0)
        .ok_or_else(|| format!("{name} must be a valid port."))
}

#[derive(Clone)]
struct AppState {
    config: Arc<Config>,
    db: Arc<Mutex<Connection>>,
    key: Arc<[u8; 32]>,
    media: Arc<MediaState>,
    http: Client,
    sessions: Arc<Mutex<HashMap<String, Instant>>>,
    login_failures: Arc<Mutex<HashMap<String, Vec<Instant>>>>,
    rates: Arc<Mutex<HashMap<String, (Instant, u32)>>>,
    hls_viewers: Arc<Mutex<HashMap<String, Instant>>>,
    whep_sessions: Arc<Mutex<HashMap<String, Instant>>>,
    pending_whep: Arc<Mutex<usize>>,
    stream_gate: Arc<Mutex<()>>,
    shutdown: Arc<Notify>,
}

struct MediaState {
    child: Mutex<Option<Child>>,
    error: Mutex<String>,
}

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
    fn internal(error: impl std::fmt::Display) -> Self {
        eprintln!("Request failed: {error}");
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "An unexpected server error occurred.",
        )
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({ "success": false, "error": self.message })),
        )
            .into_response()
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Camera {
    id: i64,
    name: String,
    rtsp_url: String,
    username: Option<String>,
    password: Option<String>,
    credentials_configured: bool,
    created_at: String,
    updated_at: String,
}

impl Camera {
    fn public(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "rtspUrl": self.rtsp_url,
            "credentialsConfigured": self.credentials_configured,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at
        })
    }
}

fn json_ok<T: Serialize>(data: T) -> Response {
    (
        StatusCode::OK,
        Json(json!({ "success": true, "data": data })),
    )
        .into_response()
}

fn json_error(status: StatusCode, error: &str) -> Response {
    (status, Json(json!({ "success": false, "error": error }))).into_response()
}

fn db_error(error: rusqlite::Error) -> ApiError {
    ApiError::internal(error)
}

fn db_lock(state: &AppState) -> Result<std::sync::MutexGuard<'_, Connection>, ApiError> {
    state.db.lock().map_err(ApiError::internal)
}

fn encrypt(key: &[u8; 32], value: Option<&str>) -> Result<Option<String>, ApiError> {
    let value = match value.filter(|value| !value.is_empty()) {
        Some(value) => value,
        None => return Ok(None),
    };
    let cipher = Aes256Gcm::new_from_slice(key).map_err(ApiError::internal)?;
    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let mut encrypted = cipher
        .encrypt(Nonce::from_slice(&nonce), value.as_bytes())
        .map_err(ApiError::internal)?;
    Ok(Some(format!(
        "{}.{}.{}",
        base64::engine::general_purpose::STANDARD.encode(nonce),
        base64::engine::general_purpose::STANDARD
            .encode(encrypted.split_off(encrypted.len().saturating_sub(16))),
        base64::engine::general_purpose::STANDARD.encode(encrypted)
    )))
}

fn decrypt(key: &[u8; 32], value: Option<String>) -> Result<Option<String>, ApiError> {
    let value = match value {
        Some(value) => value,
        None => return Ok(None),
    };
    let mut parts = value.split('.');
    let nonce = parts
        .next()
        .and_then(|v| base64::engine::general_purpose::STANDARD.decode(v).ok());
    let tag = parts
        .next()
        .and_then(|v| base64::engine::general_purpose::STANDARD.decode(v).ok());
    let encrypted = parts
        .next()
        .and_then(|v| base64::engine::general_purpose::STANDARD.decode(v).ok());
    if parts.next().is_some() {
        return Err(ApiError::internal("Invalid encrypted credential format."));
    }
    let (Some(nonce), Some(tag), Some(mut encrypted)) = (nonce, tag, encrypted) else {
        return Err(ApiError::internal("Invalid encrypted credential format."));
    };
    if nonce.len() != 12 || tag.len() != 16 {
        return Err(ApiError::internal("Invalid encrypted credential format."));
    }
    encrypted.extend(tag);
    let cipher = Aes256Gcm::new_from_slice(key).map_err(ApiError::internal)?;
    let clear = cipher
        .decrypt(Nonce::from_slice(&nonce), encrypted.as_ref())
        .map_err(ApiError::internal)?;
    String::from_utf8(clear)
        .map(Some)
        .map_err(ApiError::internal)
}

fn camera_from_row(row: &rusqlite::Row<'_>, key: &[u8; 32]) -> rusqlite::Result<Camera> {
    let id: i64 = row.get("id")?;
    let name: String = row.get("name")?;
    let rtsp_url: String = row.get("rtsp_url")?;
    let username_cipher: Option<String> = row.get("username")?;
    let password_cipher: Option<String> = row.get("password")?;
    let credentials_configured = username_cipher.is_some() || password_cipher.is_some();
    let created_at: String = row.get("created_at")?;
    let updated_at: String = row.get("updated_at")?;
    let username = decrypt(key, username_cipher).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let password = decrypt(key, password_cipher).map_err(|_| rusqlite::Error::InvalidQuery)?;
    Ok(Camera {
        id,
        name,
        rtsp_url,
        username,
        password,
        credentials_configured,
        created_at,
        updated_at,
    })
}

fn get_camera(state: &AppState, id: i64) -> Result<Option<Camera>, ApiError> {
    let db = db_lock(state)?;
    db.query_row("SELECT * FROM cameras WHERE id = ?1", [id], |row| {
        camera_from_row(row, &state.key)
    })
    .optional()
    .map_err(db_error)
}

fn list_cameras(state: &AppState) -> Result<Vec<Camera>, ApiError> {
    let db = db_lock(state)?;
    let mut statement = db
        .prepare("SELECT * FROM cameras ORDER BY id")
        .map_err(db_error)?;
    let rows = statement
        .query_map([], |row| camera_from_row(row, &state.key))
        .map_err(db_error)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db_error)
}

fn setup_schema(db: &Connection) -> Result<(), rusqlite::Error> {
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS cameras (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL, rtsp_url TEXT NOT NULL, username TEXT, password TEXT,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS app_auth (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            password_salt TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL
        );",
    )
}

fn timestamp() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_camera_body(body: &Value, update: bool) -> Result<HashMap<String, Value>, ApiError> {
    let object = body
        .as_object()
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "Invalid request data."))?;
    let allowed = [
        "name",
        "rtspUrl",
        "username",
        "password",
        "clearCredentials",
    ];
    if object.keys().any(|key| !allowed.contains(&key.as_str())) || object.is_empty() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Invalid request data.",
        ));
    }
    if !update && (!object.contains_key("name") || !object.contains_key("rtspUrl")) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Invalid request data.",
        ));
    }
    let mut fields = HashMap::new();
    for (key, value) in object {
        let valid = match key.as_str() {
            "name" => value
                .as_str()
                .is_some_and(|s| !s.trim().is_empty() && s.trim().len() <= 100),
            "rtspUrl" => value
                .as_str()
                .is_some_and(|s| !s.trim().is_empty() && s.trim().len() <= 2048),
            "username" | "password" => value.as_str().is_some_and(|s| s.len() <= 255),
            "clearCredentials" => update && value.is_boolean(),
            _ => false,
        };
        if !valid {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "Invalid request data.",
            ));
        }
        fields.insert(key.clone(), value.clone());
    }
    Ok(fields)
}

fn camera_input(
    fields: &HashMap<String, Value>,
) -> (Option<String>, Option<String>, Option<String>, bool) {
    let string = |key: &str| fields.get(key).and_then(Value::as_str).map(str::to_string);
    (
        string("name"),
        string("rtspUrl"),
        string("username"),
        fields
            .get("clearCredentials")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    )
}

fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, _, _] = v4.octets();
            a == 10
                || a == 127
                || (a == 192 && b == 168)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 169 && b == 254)
        }
        IpAddr::V6(v6) => {
            let segments = v6.segments();
            v6.is_loopback()
                || (segments[0] & 0xfe00) == 0xfc00
                || (segments[0] & 0xffc0) == 0xfe80
                || v6
                    .to_ipv4_mapped()
                    .is_some_and(|mapped| is_private(IpAddr::V4(mapped)))
        }
    }
}

fn is_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private(IpAddr::V4(v4)),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6
                    .to_ipv4_mapped()
                    .is_some_and(|mapped| is_private(IpAddr::V4(mapped)))
        }
    }
}

fn is_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6
                    .to_ipv4_mapped()
                    .is_some_and(|mapped| mapped.is_loopback())
        }
    }
}

async fn validate_rtsp(value: &str) -> Result<Url, ApiError> {
    let mut url = Url::parse(value.trim())
        .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "Enter a valid RTSP URL."))?;
    if !["rtsp", "rtsps"].contains(&url.scheme())
        || !url.username().is_empty()
        || url.password().is_some()
        || url.host_str().is_none()
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Use an RTSP URL without embedded credentials.",
        ));
    }
    if url.fragment().is_some()
        || url.query_pairs().any(|(key, _)| {
            ["user", "username", "pass", "password"].contains(&key.to_ascii_lowercase().as_str())
        })
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Keep credentials out of the RTSP URL and enter them in the separate fields.",
        ));
    }
    let host = url
        .host_str()
        .unwrap_or_default()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let addresses: Vec<IpAddr> = if let Ok(ip) = host.parse::<IpAddr>() {
        vec![ip]
    } else {
        let port = url
            .port()
            .unwrap_or(if url.scheme() == "rtsps" { 322 } else { 554 });
        tokio::time::timeout(
            Duration::from_secs(3),
            tokio::net::lookup_host((host.as_str(), port)),
        )
        .await
        .map_err(|_| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "The camera host could not be resolved on this network.",
            )
        })?
        .map_err(|_| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "The camera host could not be resolved on this network.",
            )
        })?
        .map(|address| address.ip())
        .collect()
    };
    if addresses.is_empty() || addresses.iter().any(|address| !is_private(*address)) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Camera addresses must resolve to a private local-network IP.",
        ));
    }
    if host.parse::<IpAddr>().is_err() {
        let address = match addresses[0] {
            IpAddr::V4(address) => address.to_string(),
            IpAddr::V6(address) => format!("[{address}]"),
        };
        url.set_host(Some(&address)).map_err(|_| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                "The camera host could not be resolved on this network.",
            )
        })?;
    }
    Ok(url)
}

fn cookie_token(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .map(str::trim)
        .find_map(|part| {
            part.strip_prefix(&format!("{SESSION_COOKIE}="))
                .map(str::to_string)
        })
}

fn token_key(token: &str) -> String {
    hex_digest(token.as_bytes())
}

fn hex_digest(value: &[u8]) -> String {
    Sha256::digest(value)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn hex_encode(value: &[u8]) -> String {
    value.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn session_valid(state: &AppState, token: Option<&str>) -> bool {
    let Some(token) = token else { return false };
    let key = token_key(token);
    let Ok(mut sessions) = state.sessions.lock() else {
        return false;
    };
    let now = Instant::now();
    sessions.retain(|_, expires| *expires > now);
    sessions.get(&key).is_some_and(|expires| *expires > now)
}

fn create_session(state: &AppState) -> Result<String, ApiError> {
    let mut token_bytes = [0u8; 32];
    OsRng.fill_bytes(&mut token_bytes);
    let token = URL_SAFE_NO_PAD.encode(token_bytes);
    state
        .sessions
        .lock()
        .map_err(ApiError::internal)?
        .insert(token_key(&token), Instant::now() + SESSION_LIFETIME);
    Ok(token)
}

fn is_auth_route(path: &str) -> bool {
    path == "/api/health"
        || path == "/api/auth/status"
        || path == "/api/auth/setup"
        || path == "/api/auth/login"
}

async fn request_guard(
    State(state): State<AppState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path().to_string();
    if !is_local(address.ip()) {
        return json_error(StatusCode::FORBIDDEN, "Local network access only.");
    }
    if path == "/api/internal/shutdown" && !is_loopback(address.ip()) {
        return json_error(StatusCode::NOT_FOUND, "Route not found.");
    }
    if path.starts_with("/api") {
        let rate_name = if path == "/api/cameras/test" {
            "camera-test"
        } else {
            "api"
        };
        let limit = if rate_name == "camera-test" { 10 } else { 1200 };
        let key = format!("{rate_name}:{}", address.ip());
        let mut rates = match state.rates.lock() {
            Ok(rates) => rates,
            Err(error) => return ApiError::internal(error).into_response(),
        };
        let now = Instant::now();
        rates.retain(|_, (started, _)| now.duration_since(*started) < Duration::from_secs(60));
        let bucket = rates.entry(key).or_insert((now, 0));
        if now.duration_since(bucket.0) >= Duration::from_secs(60) {
            *bucket = (now, 0);
        }
        bucket.1 += 1;
        if bucket.1 > limit {
            let retry = 60u64
                .saturating_sub(now.duration_since(bucket.0).as_secs())
                .max(1);
            let mut response = json_error(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many requests. Try again shortly.",
            );
            if let Ok(value) = HeaderValue::from_str(&retry.to_string()) {
                response.headers_mut().insert(header::RETRY_AFTER, value);
            }
            return response;
        }
        let is_mutating = request.method() != Method::GET
            && request.method() != Method::HEAD
            && request.method() != Method::OPTIONS;
        if is_mutating && path != "/api/internal/shutdown" {
            let origin = request
                .headers()
                .get(header::ORIGIN)
                .and_then(|value| value.to_str().ok());
            let host = request
                .headers()
                .get(header::HOST)
                .and_then(|value| value.to_str().ok());
            let scheme = if state.config.tls_cert.is_some() {
                "https"
            } else {
                "http"
            };
            let expected = host.map(|host| format!("{scheme}://{host}"));
            if origin.is_none() || expected.as_deref() != origin {
                return json_error(
                    StatusCode::FORBIDDEN,
                    "Requests must originate from this application.",
                );
            }
        }
        if (path.starts_with("/api/cameras")
            || path.starts_with("/api/streams")
            || path == "/api/auth/logout")
            && !is_auth_route(&path)
        {
            let authenticated = session_valid(&state, cookie_token(request.headers()).as_deref());
            if !authenticated {
                let mut response = json_error(StatusCode::UNAUTHORIZED, "Authentication required.");
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                return response;
            }
        }
    }
    next.run(request).await
}

async fn health(State(state): State<AppState>) -> Response {
    check_media_process(&state);
    let media_error = state
        .media
        .error
        .lock()
        .map(|value| value.clone())
        .unwrap_or_else(|_| "MediaMTX state unavailable.".into());
    json_ok(json!({
        "status": "ok",
        "mediaMtx": if media_error.is_empty() { "online" } else { "offline" },
        "maxActiveStreams": state.config.max_streams
    }))
}

async fn auth_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let configured = db_lock(&state)?
        .query_row("SELECT 1 FROM app_auth WHERE id = 1", [], |_| Ok(()))
        .optional()
        .map_err(db_error)?
        .is_some();
    let authenticated = session_valid(&state, cookie_token(&headers).as_deref());
    let mut response = json_ok(json!({ "configured": configured, "authenticated": authenticated }));
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

fn password_hash(password: &str, salt: &[u8]) -> Result<Vec<u8>, ApiError> {
    let params = ScryptParams::new(15, 8, 1, 64).map_err(ApiError::internal)?;
    let mut output = vec![0u8; 64];
    scrypt(password.as_bytes(), salt, &params, &mut output).map_err(ApiError::internal)?;
    Ok(output)
}

fn password_field(body: &Value, min: usize) -> Result<&str, ApiError> {
    let object = body
        .as_object()
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "Invalid request data."))?;
    if object.len() != 1 || !object.contains_key("password") {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Invalid request data.",
        ));
    }
    let password = object
        .get("password")
        .and_then(Value::as_str)
        .filter(|value| value.len() >= min && value.len() <= 1024)
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "Invalid request data."))?;
    Ok(password)
}

fn set_session_cookie(mut response: Response, token: &str, secure: bool) -> Response {
    let secure_part = if secure { "; Secure" } else { "" };
    let cookie = format!(
        "{SESSION_COOKIE}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200{secure_part}"
    );
    if let Ok(value) = HeaderValue::from_str(&cookie) {
        response.headers_mut().insert(header::SET_COOKIE, value);
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn auth_setup(
    State(state): State<AppState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    if !is_loopback(address.ip()) {
        return Ok(json_error(
            StatusCode::FORBIDDEN,
            "Initial administrator setup is available from this PC only.",
        ));
    }
    let password = password_field(&body, 12)?;
    let salt = {
        let mut salt = [0u8; 16];
        OsRng.fill_bytes(&mut salt);
        salt
    };
    let hash = password_hash(password, &salt)?;
    let inserted = db_lock(&state)?.execute(
        "INSERT OR IGNORE INTO app_auth (id, password_salt, password_hash, created_at) VALUES (1, ?1, ?2, ?3)",
        params![hex_encode(&salt), hex_encode(&hash), timestamp()],
    ).map_err(db_error)?;
    if inserted == 0 {
        return Ok(json_error(
            StatusCode::CONFLICT,
            "Administrator setup is already complete.",
        ));
    }
    let token = create_session(&state)?;
    let response = (
        StatusCode::CREATED,
        Json(json!({ "success": true, "data": { "authenticated": true } })),
    )
        .into_response();
    let secure = state.config.tls_cert.is_some()
        || headers
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|origin| origin.starts_with("https://"));
    Ok(set_session_cookie(response, &token, secure))
}

fn from_hex(value: &str) -> Option<Vec<u8>> {
    if value.len() % 2 != 0 {
        return None;
    }
    (0..value.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&value[i..i + 2], 16).ok())
        .collect()
}

async fn auth_login(
    State(state): State<AppState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let password = password_field(&body, 1)?;
    let address_key = address.ip().to_string();
    let now = Instant::now();
    {
        let mut failures = state.login_failures.lock().map_err(ApiError::internal)?;
        let list = failures.entry(address_key.clone()).or_default();
        list.retain(|at| now.duration_since(*at) < LOGIN_WINDOW);
        if list.len() >= 5 {
            return Err(ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many login attempts. Try again later.",
            ));
        }
    }
    let record = db_lock(&state)?
        .query_row(
            "SELECT password_salt, password_hash FROM app_auth WHERE id = 1",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(db_error)?;
    let mut dummy_salt = [0u8; 16];
    OsRng.fill_bytes(&mut dummy_salt);
    let salt = record
        .as_ref()
        .and_then(|(salt, _)| from_hex(salt))
        .unwrap_or_else(|| dummy_salt.to_vec());
    let candidate = password_hash(password, &salt)?;
    let expected = record
        .as_ref()
        .and_then(|(_, hash)| from_hex(hash))
        .unwrap_or_else(|| {
            let mut random = vec![0u8; 64];
            OsRng.fill_bytes(&mut random);
            random
        });
    let valid = expected.len() == candidate.len()
        && subtle::ConstantTimeEq::ct_eq(candidate.as_slice(), expected.as_slice()).into();
    if record.is_none() || !valid {
        let mut failures = state.login_failures.lock().map_err(ApiError::internal)?;
        let entries = failures.entry(address_key).or_default();
        entries.retain(|at| now.duration_since(*at) < LOGIN_WINDOW);
        entries.push(now);
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "Incorrect password.",
        ));
    }
    state
        .login_failures
        .lock()
        .map_err(ApiError::internal)?
        .remove(&address.ip().to_string());
    let token = create_session(&state)?;
    let response = json_ok(json!({ "authenticated": true }));
    let secure = state.config.tls_cert.is_some()
        || headers
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|origin| origin.starts_with("https://"));
    Ok(set_session_cookie(response, &token, secure))
}

async fn auth_logout(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    if let Some(token) = cookie_token(&headers) {
        state
            .sessions
            .lock()
            .map_err(ApiError::internal)?
            .remove(&token_key(&token));
    }
    let mut response = json_ok(json!({ "authenticated": false }));
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_static(
            "local_cctv_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
        ),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

async fn get_cameras(State(state): State<AppState>) -> Result<Response, ApiError> {
    Ok(json_ok(
        list_cameras(&state)?
            .iter()
            .map(Camera::public)
            .collect::<Vec<_>>(),
    ))
}

async fn get_camera_handler(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let id = parse_id(&id)?;
    match get_camera(&state, id)? {
        Some(camera) => Ok(json_ok(camera.public())),
        None => Ok(json_error(StatusCode::NOT_FOUND, "Camera not found.")),
    }
}

fn parse_id(value: &str) -> Result<i64, ApiError> {
    value
        .parse::<i64>()
        .ok()
        .filter(|id| *id > 0)
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Camera not found."))
}

async fn create_camera(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let fields = parse_camera_body(&body, false)?;
    let (name, rtsp_url, username, _) = camera_input(&fields);
    let url = validate_rtsp(rtsp_url.as_deref().unwrap_or_default()).await?;
    let password = fields.get("password").and_then(Value::as_str);
    let now = timestamp();
    let id = {
        let db = db_lock(&state)?;
        db.execute(
            "INSERT INTO cameras (name, rtsp_url, username, password, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![
                name.unwrap_or_default().trim(),
                url.as_str(),
                encrypt(&state.key, username.as_deref())?,
                encrypt(&state.key, password)?,
                now,
            ],
        ).map_err(db_error)?;
        db.last_insert_rowid()
    };
    let camera = get_camera(&state, id)?
        .ok_or_else(|| ApiError::internal("Inserted camera could not be read."))?;
    media_add_path(&state, &format!("camera-{id}"), &source_url(&camera)?).await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "success": true, "data": camera.public() })),
    )
        .into_response())
}

async fn update_camera(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let id = parse_id(&id)?;
    let fields = parse_camera_body(&body, true)?;
    let existing = match get_camera(&state, id)? {
        Some(camera) => camera,
        None => return Ok(json_error(StatusCode::NOT_FOUND, "Camera not found.")),
    };
    let (new_name, rtsp_url, new_username, clear_credentials) = camera_input(&fields);
    let new_url = match rtsp_url {
        Some(value) => validate_rtsp(&value).await?.to_string(),
        None => existing.rtsp_url.clone(),
    };
    let username = if clear_credentials {
        None
    } else {
        new_username.or(existing.username.clone())
    };
    let password = if clear_credentials {
        None
    } else {
        fields
            .get("password")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or(existing.password.clone())
    };
    let name = new_name.unwrap_or(existing.name.clone());
    let updated = timestamp();
    {
        let db = db_lock(&state)?;
        db.execute(
            "UPDATE cameras SET name = ?1, rtsp_url = ?2, username = ?3, password = ?4, updated_at = ?5 WHERE id = ?6",
            params![name.trim(), new_url, encrypt(&state.key, username.as_deref())?, encrypt(&state.key, password.as_deref())?, updated, id],
        ).map_err(db_error)?;
    }
    let camera = get_camera(&state, id)?
        .ok_or_else(|| ApiError::internal("Updated camera could not be read."))?;
    media_remove_path(&state, &format!("camera-{id}")).await?;
    media_add_path(&state, &format!("camera-{id}"), &source_url(&camera)?).await?;
    Ok(json_ok(camera.public()))
}

async fn delete_camera(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let id = parse_id(&id)?;
    if get_camera(&state, id)?.is_none() {
        return Ok(json_error(StatusCode::NOT_FOUND, "Camera not found."));
    }
    media_remove_path(&state, &format!("camera-{id}")).await?;
    db_lock(&state)?
        .execute("DELETE FROM cameras WHERE id = ?1", [id])
        .map_err(db_error)?;
    Ok(json_ok(json!({ "id": id })))
}

fn source_url(camera: &Camera) -> Result<String, ApiError> {
    let mut url = Url::parse(&camera.rtsp_url)
        .map_err(|_| ApiError::internal("Saved camera URL is invalid."))?;
    if let Some(username) = &camera.username {
        url.set_username(username)
            .map_err(|_| ApiError::internal("Could not encode camera username."))?;
    }
    if let Some(password) = &camera.password {
        url.set_password(Some(password))
            .map_err(|_| ApiError::internal("Could not encode camera password."))?;
    }
    Ok(url.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TestInput {
    rtsp_url: String,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    password: Option<String>,
}

async fn test_camera(
    State(state): State<AppState>,
    Json(input): Json<Value>,
) -> Result<Response, ApiError> {
    let object = input
        .as_object()
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "Invalid request data."))?;
    if object
        .keys()
        .any(|key| !["rtspUrl", "username", "password"].contains(&key.as_str()))
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Invalid request data.",
        ));
    }
    if object
        .get("username")
        .is_some_and(|value| !value.is_string())
        || object
            .get("password")
            .is_some_and(|value| !value.is_string())
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Invalid request data.",
        ));
    }
    let test: TestInput = serde_json::from_value(input)
        .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "Invalid request data."))?;
    if test.rtsp_url.trim().is_empty()
        || test.rtsp_url.trim().len() > 2048
        || test.username.as_ref().is_some_and(|v| v.len() > 255)
        || test.password.as_ref().is_some_and(|v| v.len() > 255)
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "Invalid request data.",
        ));
    }
    let url = validate_rtsp(&test.rtsp_url).await?;
    let mut temp = Camera {
        id: 0,
        name: "test".into(),
        rtsp_url: url.to_string(),
        username: test.username,
        password: test.password,
        credentials_configured: false,
        created_at: String::new(),
        updated_at: String::new(),
    };
    temp.credentials_configured = temp.username.is_some() || temp.password.is_some();
    let mut random_path = [0u8; 16];
    OsRng.fill_bytes(&mut random_path);
    let path = format!("test-{}", URL_SAFE_NO_PAD.encode(random_path));
    media_add_path(&state, &path, &source_url(&temp)?).await?;
    let deadline = Instant::now() + Duration::from_secs(10);
    let result = loop {
        let (online, error) = media_path_status(&state, &path).await;
        if online {
            break json!({ "online": true, "message": "RTSP connection succeeded." });
        }
        if let Some(error) = error {
            break json!({ "online": false, "message": error });
        }
        if Instant::now() >= deadline {
            break json!({ "online": false, "message": "Could not connect to the camera. Check its RTSP URL, credentials, and network access." });
        }
        sleep(Duration::from_millis(500)).await;
    };
    let remove_result = media_remove_path(&state, &path).await;
    remove_result?;
    Ok(json_ok(result))
}

async fn camera_status(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let id = parse_id(&id)?;
    if get_camera(&state, id)?.is_none() {
        return Ok(json_error(StatusCode::NOT_FOUND, "Camera not found."));
    }
    let (online, error) = media_path_status(&state, &format!("camera-{id}")).await;
    Ok(json_ok(json!({ "online": online, "error": error })))
}

async fn get_stream(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let id = parse_id(&id)?;
    if get_camera(&state, id)?.is_none() {
        return Ok(json_error(StatusCode::NOT_FOUND, "Camera not found."));
    }
    Ok(json_ok(json!({
        "id": id,
        "path": format!("camera-{id}"),
        "webrtcUrl": format!("/api/streams/{id}/webrtc"),
        "hlsUrl": format!("/api/streams/{id}/hls/index.m3u8"),
        "statusUrl": format!("/api/cameras/{id}/status")
    })))
}

async fn api_request(
    state: &AppState,
    route: &str,
    method: Method,
    body: Option<Value>,
) -> Result<reqwest::Response, reqwest::Error> {
    let mut request = state
        .http
        .request(method, format!("{}{route}", state.config.media_api_url()));
    if let Some(body) = body {
        request = request.json(&body);
    }
    request.timeout(Duration::from_millis(2500)).send().await
}

async fn media_add_path(state: &AppState, name: &str, source: &str) -> Result<(), ApiError> {
    check_media_process(state);
    let error = state
        .media
        .error
        .lock()
        .map_err(ApiError::internal)?
        .clone();
    if !error.is_empty() {
        return Err(ApiError::new(StatusCode::SERVICE_UNAVAILABLE, error));
    }
    let route = format!("/v3/config/paths/add/{}", urlencoding(name));
    let response = api_request(
        state,
        &route,
        Method::POST,
        Some(json!({ "source": source, "sourceOnDemand": false })),
    )
    .await
    .map_err(|error| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, error.to_string()))?;
    if !response.status().is_success() {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            format!("MediaMTX API returned HTTP {}.", response.status()),
        ));
    }
    Ok(())
}

fn urlencoding(value: &str) -> String {
    value
        .bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

async fn media_remove_path(state: &AppState, name: &str) -> Result<(), ApiError> {
    check_media_process(state);
    if !state
        .media
        .error
        .lock()
        .map_err(ApiError::internal)?
        .is_empty()
    {
        return Ok(());
    }
    let route = format!("/v3/config/paths/delete/{}", urlencoding(name));
    let response = api_request(state, &route, Method::DELETE, None)
        .await
        .map_err(|error| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, error.to_string()))?;
    if !response.status().is_success() && response.status() != StatusCode::NOT_FOUND {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            format!("MediaMTX API returned HTTP {}.", response.status()),
        ));
    }
    Ok(())
}

async fn media_path_status(state: &AppState, name: &str) -> (bool, Option<String>) {
    check_media_process(state);
    let error = state
        .media
        .error
        .lock()
        .map(|value| value.clone())
        .unwrap_or_else(|_| "MediaMTX state unavailable.".into());
    if !error.is_empty() {
        return (false, Some(error));
    }
    let route = format!("/v3/paths/get/{}", urlencoding(name));
    match api_request(state, &route, Method::GET, None).await {
        Ok(response) if response.status() == StatusCode::NOT_FOUND => (false, None),
        Ok(response) if response.status().is_success() => {
            let result: Value = match response.json().await {
                Ok(result) => result,
                Err(error) => return (false, Some(error.to_string())),
            };
            (
                result
                    .get("online")
                    .or_else(|| result.get("ready"))
                    .or_else(|| result.get("sourceReady"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                None,
            )
        }
        Ok(response) => (
            false,
            Some(format!("MediaMTX API returned HTTP {}.", response.status())),
        ),
        Err(error) => (false, Some(error.to_string())),
    }
}

async fn release_hls(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let id = parse_id(&id)?;
    if get_camera(&state, id)?.is_none() {
        return Ok(json_error(StatusCode::NOT_FOUND, "Camera not found."));
    }
    let session = cookie_token(&headers)
        .map(|token| token_key(&token))
        .unwrap_or_default();
    state
        .hls_viewers
        .lock()
        .map_err(ApiError::internal)?
        .remove(&format!("{session}:{id}"));
    Ok(StatusCode::NO_CONTENT.into_response())
}

fn active_stream_count(state: &AppState) -> Result<usize, ApiError> {
    let now = Instant::now();
    let mut viewers = state.hls_viewers.lock().map_err(ApiError::internal)?;
    viewers.retain(|_, last_seen| now.duration_since(*last_seen) <= Duration::from_secs(60));
    let hls = viewers.len();
    drop(viewers);
    let mut sessions = state.whep_sessions.lock().map_err(ApiError::internal)?;
    sessions.retain(|_, created| now.duration_since(*created) <= SESSION_LIFETIME);
    let whep = sessions.len();
    drop(sessions);
    let pending = *state.pending_whep.lock().map_err(ApiError::internal)?;
    Ok(hls + whep + pending)
}

async fn proxy_media(
    state: &AppState,
    upstream_url: String,
    method: Method,
    upstream_headers: Vec<(header::HeaderName, HeaderValue)>,
    body: Option<Body>,
    whep_camera: Option<i64>,
) -> Result<Response, ApiError> {
    let mut builder = state
        .http
        .request(method.clone(), &upstream_url)
        .timeout(Duration::from_secs(30));
    for (name, value) in upstream_headers {
        builder = builder.header(name, value);
    }
    if let Some(body) = body {
        let bytes = axum::body::to_bytes(body, 64 * 1024)
            .await
            .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "Invalid request body."))?;
        builder = builder.body(bytes);
    }
    let upstream = builder
        .send()
        .await
        .map_err(|error| ApiError::new(StatusCode::BAD_GATEWAY, error.to_string()))?;
    let status = upstream.status();
    let content_type = upstream.headers().get(header::CONTENT_TYPE).cloned();
    let location = upstream
        .headers()
        .get(header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let mut response = Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, "private, no-store");
    if let Some(content_type) = content_type {
        response = response.header(header::CONTENT_TYPE, content_type);
    }
    if let (Some(camera_id), Some(location)) = (whep_camera, location) {
        let upstream_url = Url::parse(&upstream_url).map_err(ApiError::internal)?;
        let upstream_location = upstream_url.join(&location).map_err(ApiError::internal)?;
        let prefix = format!("/camera-{camera_id}/whep/");
        let resource = upstream_location
            .path()
            .strip_prefix(&prefix)
            .unwrap_or_default();
        if !valid_resource(resource) {
            return Err(ApiError::new(
                StatusCode::BAD_GATEWAY,
                "Media gateway returned an invalid WebRTC resource.",
            ));
        }
        if status.is_success() && whep_camera.is_some() {
            state
                .whep_sessions
                .lock()
                .map_err(ApiError::internal)?
                .insert(format!("{camera_id}:{resource}"), Instant::now());
        }
        response = response.header(
            header::LOCATION,
            format!("/api/streams/{camera_id}/webrtc/{}", urlencoding(resource)),
        );
    }
    let stream = upstream
        .bytes_stream()
        .map_err(|error| io::Error::new(io::ErrorKind::Other, error));
    response
        .body(Body::from_stream(stream))
        .map_err(ApiError::internal)
}

fn valid_resource(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

async fn proxy_hls(
    State(state): State<AppState>,
    Path((id_text, resource)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    request: Request,
) -> Result<Response, ApiError> {
    let id = parse_id(&id_text)?;
    if get_camera(&state, id)?.is_none() {
        return Ok(json_error(StatusCode::NOT_FOUND, "Camera not found."));
    }
    if resource.split('/').any(|segment| {
        segment.is_empty()
            || segment == "."
            || segment == ".."
            || !segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    }) {
        return Ok(json_error(
            StatusCode::BAD_REQUEST,
            "Invalid media resource path.",
        ));
    }
    for (key, value) in &query {
        let valid = (key == "session"
            && value.len() <= 128
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)))
            || (["_HLS_msn", "_HLS_part"].contains(&key.as_str())
                && value.len() <= 12
                && value.bytes().all(|b| b.is_ascii_digit()))
            || (key == "_HLS_skip" && ["YES", "v2"].contains(&value.as_str()));
        if !valid {
            return Ok(json_error(
                StatusCode::BAD_REQUEST,
                "Invalid HLS query parameter.",
            ));
        }
    }
    let token = cookie_token(&headers).unwrap_or_default();
    let key = format!("{}:{id}", token_key(&token));
    let _stream_guard = state.stream_gate.lock().map_err(ApiError::internal)?;
    let active_count = active_stream_count(&state)?;
    let existing = state
        .hls_viewers
        .lock()
        .map_err(ApiError::internal)?
        .contains_key(&key);
    if !existing && active_count >= state.config.max_streams {
        return Ok(json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "The active stream limit has been reached.",
        ));
    }
    state
        .hls_viewers
        .lock()
        .map_err(ApiError::internal)?
        .insert(key, Instant::now());
    drop(_stream_guard);
    let query_string = if query.is_empty() {
        String::new()
    } else {
        format!(
            "?{}",
            query
                .iter()
                .map(|(key, value)| format!("{}={}", urlencoding(key), urlencoding(value)))
                .collect::<Vec<_>>()
                .join("&")
        )
    };
    let url = format!(
        "http://127.0.0.1:{}/{}/{}{}",
        state.config.hls_port,
        format!("camera-{id}"),
        resource,
        query_string
    );
    let method = request.method().clone();
    proxy_media(&state, url, method, Vec::new(), None, None).await
}

async fn proxy_webrtc(
    State(state): State<AppState>,
    Path(id_text): Path<String>,
    request: Request,
) -> Result<Response, ApiError> {
    let id = parse_id(&id_text)?;
    if get_camera(&state, id)?.is_none() {
        return Ok(json_error(StatusCode::NOT_FOUND, "Camera not found."));
    }
    let stream_guard = state.stream_gate.lock().map_err(ApiError::internal)?;
    if active_stream_count(&state)? >= state.config.max_streams {
        return Ok(json_error(
            StatusCode::TOO_MANY_REQUESTS,
            "The active stream limit has been reached.",
        ));
    }
    *state.pending_whep.lock().map_err(ApiError::internal)? += 1;
    drop(stream_guard);
    let body = request.into_body();
    let content_type = HeaderValue::from_static("application/sdp");
    let accept = HeaderValue::from_static("application/sdp");
    let url = format!(
        "http://127.0.0.1:{}/{}/whep",
        state.config.webrtc_port,
        format!("camera-{id}")
    );
    let result = proxy_media(
        &state,
        url,
        Method::POST,
        vec![
            (header::CONTENT_TYPE, content_type),
            (header::ACCEPT, accept),
        ],
        Some(body),
        Some(id),
    )
    .await;
    if let Ok(mut pending) = state.pending_whep.lock() {
        *pending = pending.saturating_sub(1);
    }
    result
}

async fn proxy_webrtc_delete(
    State(state): State<AppState>,
    Path((id_text, resource)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let id = parse_id(&id_text)?;
    if get_camera(&state, id)?.is_none() {
        return Ok(json_error(StatusCode::NOT_FOUND, "Camera not found."));
    }
    if !valid_resource(&resource) {
        return Ok(json_error(
            StatusCode::BAD_REQUEST,
            "Invalid WebRTC resource.",
        ));
    }
    let url = format!(
        "http://127.0.0.1:{}/camera-{id}/whep/{}",
        state.config.webrtc_port,
        urlencoding(&resource)
    );
    let response = proxy_media(&state, url, Method::DELETE, Vec::new(), None, None).await?;
    if response.status().is_success() {
        if let Ok(mut sessions) = state.whep_sessions.lock() {
            sessions.remove(&format!("{id}:{resource}"));
        }
    }
    Ok(response)
}

async fn shutdown_handler(State(state): State<AppState>) -> Response {
    state.shutdown.notify_one();
    json_ok(json!({ "stopping": true }))
}

fn local_addresses() -> Vec<Ipv4Addr> {
    let mut result = Vec::new();
    if let Ok(output) = Command::new(if cfg!(windows) { "ipconfig" } else { "ip" }).output() {
        let text = String::from_utf8_lossy(&output.stdout);
        for token in text.split_whitespace() {
            let candidate = token.trim_matches(|c: char| !c.is_ascii_digit() && c != '.');
            if let Ok(address) = candidate.parse::<Ipv4Addr>() {
                if !address.is_loopback() && is_private(IpAddr::V4(address)) {
                    result.push(address);
                }
            }
        }
    }
    result.sort();
    result.dedup();
    result
}

async fn write_media_config(config: &Config) -> Result<(), String> {
    if let Some(parent) = config.media_config.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let hosts = local_addresses()
        .iter()
        .map(|ip| format!("  - {ip}"))
        .collect::<Vec<_>>()
        .join("\n");
    let text = format!(
        "logLevel: error\nlogDestinations: [stdout]\napi: yes\napiAddress: 127.0.0.1:{}\nrtsp: no\nhls: yes\nhlsAddress: 127.0.0.1:{}\nhlsAllowOrigins: []\nwebrtc: yes\nwebrtcAddress: 127.0.0.1:{}\nwebrtcLocalUDPAddress: :{}\nwebrtcAllowOrigins: []\nwebrtcAdditionalHosts:\n{}\npaths:\n  all_others:\n    source: publisher\n",
        config.media_api_port, config.hls_port, config.webrtc_port, config.webrtc_udp_port,
        if hosts.is_empty() { "  - 127.0.0.1" } else { &hosts }
    );
    fs::write(&config.media_config, text).map_err(|e| e.to_string())
}

async fn start_media(state: &AppState) {
    let config = &state.config;
    if let Err(error) = write_media_config(config).await {
        if let Ok(mut slot) = state.media.error.lock() {
            *slot = error;
        }
        return;
    }
    let child = Command::new(&config.media_exe)
        .arg(&config.media_config)
        .current_dir(config.media_exe.parent().unwrap_or(&config.root))
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn();
    match child {
        Ok(child) => {
            if let Ok(mut slot) = state.media.child.lock() {
                *slot = Some(child);
            }
            let mut ready = false;
            for _ in 0..30 {
                if let Ok(response) = api_request(state, "/v3/paths/list", Method::GET, None).await
                {
                    if response.status().is_success() {
                        ready = true;
                        break;
                    }
                }
                sleep(Duration::from_millis(500)).await;
            }
            if ready {
                if let Ok(mut error) = state.media.error.lock() {
                    error.clear();
                }
                match list_cameras(state) {
                    Ok(cameras) => {
                        for camera in cameras {
                            match source_url(&camera) {
                                Ok(source) => {
                                    if let Err(error) = media_add_path(
                                        state,
                                        &format!("camera-{}", camera.id),
                                        &source,
                                    )
                                    .await
                                    {
                                        eprintln!(
                                            "Could not restore MediaMTX path for camera {}: {}",
                                            camera.id, error.message
                                        );
                                    }
                                }
                                Err(error) => eprintln!(
                                    "Could not restore camera {}: {}",
                                    camera.id, error.message
                                ),
                            }
                        }
                    }
                    Err(error) => {
                        eprintln!("Could not restore saved camera paths: {}", error.message)
                    }
                }
            } else if let Ok(mut error) = state.media.error.lock() {
                *error =
                    "MediaMTX did not become ready. Check that its ports are available.".into();
            }
        }
        Err(error) => {
            if let Ok(mut slot) = state.media.error.lock() {
                *slot = format!(
                    "Could not start MediaMTX. Verify the MediaMTX executable path: {error}"
                );
            }
        }
    }
}

fn stop_media(state: &AppState) {
    if let Ok(mut slot) = state.media.child.lock() {
        if let Some(mut child) = slot.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    if let Ok(mut error) = state.media.error.lock() {
        *error = "MediaMTX is stopped.".into();
    }
}

fn check_media_process(state: &AppState) {
    let process_result = match state.media.child.lock() {
        Ok(mut slot) => match slot.as_mut().map(Child::try_wait) {
            Some(Ok(Some(status))) => {
                *slot = None;
                Some(Ok(status.code()))
            }
            Some(Ok(None)) | None => None,
            Some(Err(error)) => {
                *slot = None;
                Some(Err(error.to_string()))
            }
        },
        Err(_) => Some(Err("MediaMTX process state is unavailable.".to_string())),
    };
    match process_result {
        Some(Ok(code)) => {
            if let Ok(mut error) = state.media.error.lock() {
                *error = format!(
                    "MediaMTX exited unexpectedly{}.",
                    code.map(|code| format!(" with code {code}"))
                        .unwrap_or_default()
                );
            }
        }
        Some(Err(error)) => {
            if let Ok(mut slot) = state.media.error.lock() {
                *slot = format!("Could not verify MediaMTX process: {error}");
            }
        }
        None => {}
    }
}

fn load_key(data_dir: &FsPath) -> Result<[u8; 32], String> {
    fs::create_dir_all(data_dir).map_err(|error| error.to_string())?;
    let path = data_dir.join("credentials.key");
    match fs::read(&path) {
        Ok(bytes) => bytes
            .try_into()
            .map_err(|_| "The saved credential encryption key is invalid.".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let mut key = [0u8; 32];
            OsRng.fill_bytes(&mut key);
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(mut file) => file.write_all(&key).map_err(|error| error.to_string())?,
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                    return fs::read(&path)
                        .map_err(|error| error.to_string())?
                        .try_into()
                        .map_err(|_| "The saved credential encryption key is invalid.".into());
                }
                Err(error) => return Err(error.to_string()),
            }
            Ok(key)
        }
        Err(error) => Err(error.to_string()),
    }
}

fn build_app(state: AppState) -> Router {
    let api = Router::new()
        .route("/health", get(health))
        .route("/internal/shutdown", post(shutdown_handler))
        .route("/auth/status", get(auth_status))
        .route("/auth/setup", post(auth_setup))
        .route("/auth/login", post(auth_login))
        .route("/auth/logout", post(auth_logout))
        .route("/cameras", get(get_cameras).post(create_camera))
        .route("/cameras/test", post(test_camera))
        .route(
            "/cameras/{id}",
            get(get_camera_handler)
                .put(update_camera)
                .delete(delete_camera),
        )
        .route("/cameras/{id}/status", get(camera_status))
        .route("/streams/{id}", get(get_stream))
        .route("/streams/{id}/hls", delete(release_hls))
        .route("/streams/{id}/hls/{*resource}", get(proxy_hls))
        .route("/streams/{id}/webrtc", post(proxy_webrtc))
        .route(
            "/streams/{id}/webrtc/{resource}",
            delete(proxy_webrtc_delete),
        )
        .fallback(|| async { json_error(StatusCode::NOT_FOUND, "Route not found.") })
        .with_state(state.clone())
        .layer(tower_http::limit::RequestBodyLimitLayer::new(64 * 1024));

    let frontend_root = state.config.root.join("frontend");
    let frontend_dist = frontend_root.join("dist");
    let frontend = if frontend_dist.join("index.html").is_file() {
        frontend_dist
    } else {
        frontend_root
    };
    let index = frontend.join("index.html");
    let static_service = tower_http::services::ServeDir::new(frontend)
        .not_found_service(tower_http::services::ServeFile::new(index));
    Router::new()
        .nest("/api", api)
        .fallback_service(static_service)
        .layer(middleware::from_fn_with_state(state.clone(), request_guard))
        .with_state(state)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let config = Config::load().map_err(io::Error::other)?;
    fs::create_dir_all(config.data_dir.parent().unwrap_or(&config.data_dir))?;
    fs::create_dir_all(&config.data_dir)?;
    if let Some(parent) = config.db_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let key = load_key(&config.data_dir)?;
    let db = Connection::open(&config.db_path)?;
    setup_schema(&db)?;
    let state = AppState {
        config: Arc::new(config.clone()),
        db: Arc::new(Mutex::new(db)),
        key: Arc::new(key),
        media: Arc::new(MediaState {
            child: Mutex::new(None),
            error: Mutex::new("MediaMTX has not started.".into()),
        }),
        http: Client::builder().build()?,
        sessions: Arc::new(Mutex::new(HashMap::new())),
        login_failures: Arc::new(Mutex::new(HashMap::new())),
        rates: Arc::new(Mutex::new(HashMap::new())),
        hls_viewers: Arc::new(Mutex::new(HashMap::new())),
        whep_sessions: Arc::new(Mutex::new(HashMap::new())),
        pending_whep: Arc::new(Mutex::new(0)),
        stream_gate: Arc::new(Mutex::new(())),
        shutdown: Arc::new(Notify::new()),
    };
    let address: SocketAddr = format!("{}:{}", config.host, config.port).parse()?;
    let tls_config = if let (Some(cert), Some(key)) = (&config.tls_cert, &config.tls_key) {
        Some(axum_server::tls_rustls::RustlsConfig::from_pem_file(cert, key).await?)
    } else {
        None
    };
    let listener = if config.tls_cert.is_none() {
        Some(TcpListener::bind(address).await?)
    } else {
        None
    };
    let local_address = listener
        .as_ref()
        .map(TcpListener::local_addr)
        .transpose()?
        .unwrap_or(address);
    let pid_path = config.data_dir.join("backend.pid");
    fs::write(&pid_path, std::process::id().to_string())?;
    let app = build_app(state.clone());

    start_media(&state).await;
    eprintln!(
        "Local CCTV Rust backend listening on {}://localhost:{}",
        if config.tls_cert.is_some() {
            "https"
        } else {
            "http"
        },
        local_address.port()
    );

    if let Some(tls) = tls_config {
        let server_state = state.clone();
        tokio::select! {
            result = axum_server::bind_rustls(local_address, tls).serve(app.into_make_service_with_connect_info::<SocketAddr>()) => result?,
            _ = state.shutdown.notified() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
        stop_media(&server_state);
    } else {
        let shutdown = state.shutdown.clone();
        let server_state = state.clone();
        axum::serve(
            listener.ok_or_else(|| io::Error::other("HTTP listener was not initialized."))?,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            tokio::select! { _ = shutdown.notified() => {}, _ = tokio::signal::ctrl_c() => {} }
        })
        .await?;
        stop_media(&server_state);
    }
    let _ = fs::remove_file(pid_path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_local_network_access() {
        assert!(is_local("127.0.0.1".parse().unwrap()));
        assert!(is_local("192.168.1.20".parse().unwrap()));
        assert!(!is_local("8.8.8.8".parse().unwrap()));
    }

    #[test]
    fn rejects_unknown_camera_fields() {
        let body = serde_json::json!({ "name": "Office", "rtspUrl": "rtsp://192.168.1.10/live", "unexpected": true });
        assert!(parse_camera_body(&body, false).is_err());
    }

    #[test]
    fn encrypted_credentials_round_trip() {
        let key = [7u8; 32];
        let encrypted = encrypt(&key, Some("secret")).unwrap().unwrap();
        assert_eq!(
            decrypt(&key, Some(encrypted)).unwrap().as_deref(),
            Some("secret")
        );
    }
}
