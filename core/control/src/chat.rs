use crate::AppState;
use crate::auth::*;
use crate::auth::LiveKitClaims;
use crate::config::*;

use axum::{
    body::Bytes,
    extract::{Json, Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::IntoResponse,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
};
use tracing::info;

// ── Structs ──────────────────────────────────────────────────────────

#[derive(Clone)]
pub(crate) struct ChatState {
    pub(crate) dir: PathBuf,
    pub(crate) uploads_dir: PathBuf,
    pub(crate) max_upload_bytes: usize,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct ChatMessage {
    #[serde(rename = "type")]
    pub(crate) msg_type: String,
    pub(crate) identity: String,
    pub(crate) name: String,
    pub(crate) text: String,
    pub(crate) timestamp: u64,
    pub(crate) room: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) id: Option<String>,
    #[serde(rename = "fileUrl", skip_serializing_if = "Option::is_none")]
    pub(crate) file_url: Option<String>,
    #[serde(rename = "fileName", skip_serializing_if = "Option::is_none")]
    pub(crate) file_name: Option<String>,
    #[serde(rename = "fileType", skip_serializing_if = "Option::is_none")]
    pub(crate) file_type: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct ChatDeleteRequest {
    pub(crate) id: String,
    pub(crate) identity: String,
    pub(crate) room: String,
}

#[derive(Serialize)]
#[derive(Debug)]
pub(crate) struct ChatUploadResponse {
    pub(crate) ok: bool,
    pub(crate) url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
}

#[derive(Deserialize)]
#[allow(dead_code)]
pub(crate) struct ChatUploadQuery {
    pub(crate) room: String,
}

#[derive(Deserialize)]
pub(crate) struct AvatarUploadQuery {
    pub(crate) identity: String,
}

#[derive(Clone)]
pub(crate) struct ChimeEntry {
    pub(crate) file_name: String,
    pub(crate) mime: String,
}

#[derive(Deserialize)]
pub(crate) struct ChimeUploadQuery {
    pub(crate) identity: String,
    pub(crate) kind: String,
}

#[derive(Deserialize)]
pub(crate) struct ChimeDeleteRequest {
    pub(crate) identity: String,
    pub(crate) kind: String,
}

// ── Chat helper functions ────────────────────────────────────────────

fn chat_history_path(dir: &PathBuf, room: &str) -> PathBuf {
    let safe = if crate::is_safe_path_component(room) { room } else { "_invalid" };
    dir.join(format!("{}.json", safe))
}

fn load_chat_history(dir: &PathBuf, room: &str) -> Vec<ChatMessage> {
    let path = chat_history_path(dir, room);
    if !path.exists() {
        return Vec::new();
    }
    match fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_else(|_| Vec::new()),
        Err(_) => Vec::new(),
    }
}

fn save_chat_message_to_disk(dir: &PathBuf, message: &ChatMessage) {
    let _ = fs::create_dir_all(dir);
    let mut history = load_chat_history(dir, &message.room);
    history.push(message.clone());
    // Keep only last 1000 messages per room
    if history.len() > 1000 {
        let skip_count = history.len() - 1000;
        history = history.into_iter().skip(skip_count).collect();
    }
    let path = chat_history_path(dir, &message.room);
    if let Ok(json) = serde_json::to_string_pretty(&history) {
        let _ = fs::write(&path, json);
    }
}

fn delete_chat_message_from_disk(dir: &PathBuf, room: &str, message_id: &str, requester: &str) -> bool {
    let mut history = load_chat_history(dir, room);
    let before = history.len();
    history.retain(|msg| {
        if let Some(ref id) = msg.id {
            if id == message_id {
                return msg.identity != requester;
            }
        }
        true
    });
    if history.len() == before {
        return false;
    }
    let path = chat_history_path(dir, room);
    if let Ok(json) = serde_json::to_string_pretty(&history) {
        let _ = fs::write(&path, json);
    }
    true
}

// ── Chime helper ─────────────────────────────────────────────────────

pub(crate) fn chime_mime_from_ext(fname: &str) -> String {
    if fname.ends_with(".mp3") {
        "audio/mpeg".into()
    } else if fname.ends_with(".wav") {
        "audio/wav".into()
    } else if fname.ends_with(".ogg") {
        "audio/ogg".into()
    } else if fname.ends_with(".webm") {
        "audio/webm".into()
    } else if fname.ends_with(".m4a") {
        "audio/mp4".into()
    } else if fname.ends_with(".aac") {
        "audio/aac".into()
    } else if fname.ends_with(".flac") {
        "audio/flac".into()
    } else {
        "application/octet-stream".into()
    }
}

// ── Chat API handlers ────────────────────────────────────────────────

pub(crate) async fn chat_delete_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<ChatDeleteRequest>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    ensure_admin(&state, &headers)?;
    // The shared login token does not identify the caller, so the deleting
    // identity must match the caller's bound participant token.
    let caller = authenticated_caller(&state, &headers)?;
    if payload.identity != caller.sub {
        return Err(StatusCode::FORBIDDEN);
    }
    let chat = state.chat.lock().unwrap_or_else(|e| e.into_inner());
    let deleted = delete_chat_message_from_disk(&chat.dir, &payload.room, &payload.id, &caller.sub);
    if deleted {
        Ok(Json(serde_json::json!({ "ok": true })))
    } else {
        Ok(Json(serde_json::json!({ "ok": false, "error": "Message not found or not yours" })))
    }
}

pub(crate) async fn chat_save_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(message): Json<ChatMessage>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    ensure_admin(&state, &headers)?;
    // Never persist a message attributed to someone other than the caller.
    let caller = authenticated_caller(&state, &headers)?;
    if message.identity != caller.sub {
        return Err(StatusCode::FORBIDDEN);
    }
    let chat = state.chat.lock().unwrap_or_else(|e| e.into_inner());
    save_chat_message_to_disk(&chat.dir, &message);
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub(crate) async fn chat_get_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(room): Path<String>,
) -> Result<Json<Vec<ChatMessage>>, StatusCode> {
    ensure_admin(&state, &headers)?;
    let chat = state.chat.lock().unwrap_or_else(|e| e.into_inner());
    let history = load_chat_history(&chat.dir, &room);
    Ok(Json(history))
}

pub(crate) async fn chat_upload_file(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(_query): Query<ChatUploadQuery>,
    body: Bytes,
) -> Result<Json<ChatUploadResponse>, StatusCode> {
    ensure_admin(&state, &headers)?;

    if body.is_empty() {
        return Ok(Json(ChatUploadResponse {
            ok: false,
            url: None,
            error: Some("Empty file".into()),
        }));
    }

    let chat = state.chat.lock().unwrap_or_else(|e| e.into_inner());
    if body.len() > chat.max_upload_bytes {
        return Ok(Json(ChatUploadResponse {
            ok: false,
            url: None,
            error: Some("File too large (max 10MB)".into()),
        }));
    }

    // Generate unique filename
    let file_id = format!("{}", now_ts_ms());
    let file_name = format!("upload-{}", file_id);

    let _ = fs::create_dir_all(&chat.uploads_dir);
    let file_path = chat.uploads_dir.join(&file_name);

    match fs::write(&file_path, &body) {
        Ok(_) => {
            let url = format!("/api/chat/uploads/{}", file_name);
            Ok(Json(ChatUploadResponse {
                ok: true,
                url: Some(url),
                error: None,
            }))
        }
        Err(err) => Ok(Json(ChatUploadResponse {
            ok: false,
            url: None,
            error: Some(format!("Upload failed: {}", err)),
        })),
    }
}

pub(crate) async fn chat_get_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(file_name): Path<String>,
) -> Result<impl IntoResponse, StatusCode> {
    ensure_livekit(&state, &headers)?;
    if !crate::is_generated_chat_upload_name(&file_name) {
        return Err(StatusCode::BAD_REQUEST);
    }

    let chat = state.chat.lock().unwrap_or_else(|e| e.into_inner());
    let file_path = chat.uploads_dir.join(&file_name);

    let bytes = fs::read(file_path).map_err(|_| StatusCode::NOT_FOUND)?;
    let mut response = axum::response::Response::new(axum::body::Body::from(bytes));

    // Try to detect content type from file extension
    let content_type = if file_name.ends_with(".png") {
        "image/png"
    } else if file_name.ends_with(".jpg") || file_name.ends_with(".jpeg") {
        "image/jpeg"
    } else if file_name.ends_with(".gif") {
        "image/gif"
    } else if file_name.ends_with(".webp") {
        "image/webp"
    } else if file_name.ends_with(".pdf") {
        "application/pdf"
    } else {
        "application/octet-stream"
    };

    response.headers_mut().insert(
        axum::http::header::CONTENT_TYPE,
        HeaderValue::from_static(content_type),
    );

    Ok(response)
}

// ── Avatar endpoints ─────────────────────────────────────────────────

pub(crate) async fn avatar_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<AvatarUploadQuery>,
    body: Bytes,
) -> Result<Json<ChatUploadResponse>, StatusCode> {
    ensure_admin(&state, &headers)?;
    if !crate::is_safe_path_component(&query.identity) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let caller = authenticated_caller(&state, &headers)?;
    let requested_base = query
        .identity
        .rsplitn(2, '-')
        .last()
        .unwrap_or(&query.identity)
        .to_string();
    if !crate::is_safe_path_component(&requested_base) {
        return Err(StatusCode::BAD_REQUEST);
    }
    authorize_profile_key(&state, &caller, &query.identity, &requested_base)?;

    if body.is_empty() {
        return Ok(Json(ChatUploadResponse {
            ok: false,
            url: None,
            error: Some("Empty file".into()),
        }));
    }

    // 50 MB limit for avatars (animated GIFs can be large)
    if body.len() > 50 * 1024 * 1024 {
        return Ok(Json(ChatUploadResponse {
            ok: false,
            url: None,
            error: Some("Avatar too large (max 50MB)".into()),
        }));
    }

    // Determine extension from content-type
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream");
    let ext = match content_type {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => {
            return Ok(Json(ChatUploadResponse {
                ok: false,
                url: None,
                error: Some("Unsupported image type (use jpeg, png, webp, or gif)".into()),
            }));
        }
    };

    // Strip -XXXX numeric suffix to get identity base (persists across reconnects)
    let identity_base = query
        .identity
        .rsplitn(2, '-')
        .last()
        .unwrap_or(&query.identity)
        .to_string();

    let file_name = format!("avatar-{}.{}", identity_base, ext);
    let file_path = state.avatars_dir.join(&file_name);

    // Remove any old avatar for this identity base (might have a different extension)
    {
        let avatars = state.avatars.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(old_file) = avatars.get(&identity_base) {
            if *old_file != file_name {
                let old_path = state.avatars_dir.join(old_file);
                let _ = fs::remove_file(old_path);
            }
        }
    }

    let _ = fs::create_dir_all(&state.avatars_dir);
    match fs::write(&file_path, &body) {
        Ok(_) => {
            let mut avatars = state.avatars.lock().unwrap_or_else(|e| e.into_inner());
            avatars.insert(identity_base.clone(), file_name);
            let url = format!("/api/avatar/{}", identity_base);
            info!("avatar uploaded for identity_base={}", identity_base);
            Ok(Json(ChatUploadResponse {
                ok: true,
                url: Some(url),
                error: None,
            }))
        }
        Err(err) => Ok(Json(ChatUploadResponse {
            ok: false,
            url: None,
            error: Some(format!("Avatar upload failed: {}", err)),
        })),
    }
}

pub(crate) async fn avatar_get(
    State(state): State<AppState>,
    Path(identity): Path<String>,
) -> Result<impl IntoResponse, StatusCode> {
    // Strip -XXXX suffix in case caller passes full identity
    let identity_base = identity
        .rsplitn(2, '-')
        .last()
        .unwrap_or(&identity)
        .to_string();

    let file_name = {
        let avatars = state.avatars.lock().unwrap_or_else(|e| e.into_inner());
        avatars.get(&identity_base).cloned()
    };

    let file_name = file_name.ok_or(StatusCode::NOT_FOUND)?;
    let file_path = state.avatars_dir.join(&file_name);
    let bytes = fs::read(&file_path).map_err(|_| StatusCode::NOT_FOUND)?;

    let content_type = if file_name.ends_with(".png") {
        "image/png"
    } else if file_name.ends_with(".jpg") || file_name.ends_with(".jpeg") {
        "image/jpeg"
    } else if file_name.ends_with(".gif") {
        "image/gif"
    } else if file_name.ends_with(".webp") {
        "image/webp"
    } else {
        "application/octet-stream"
    };

    let mut response = axum::response::Response::new(axum::body::Body::from(bytes));
    response.headers_mut().insert(
        axum::http::header::CONTENT_TYPE,
        HeaderValue::from_str(content_type)
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    // Cache avatars for 5 minutes
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=300"),
    );

    Ok(response)
}

// ── Chime endpoints ──────────────────────────────────────────────────

pub(crate) async fn chime_upload(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ChimeUploadQuery>,
    body: Bytes,
) -> Result<Json<ChatUploadResponse>, StatusCode> {
    ensure_admin(&state, &headers)?;
    if !crate::is_safe_path_component(&query.identity) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let caller = authenticated_caller(&state, &headers)?;
    let requested_base = query
        .identity
        .rsplitn(2, '-')
        .last()
        .unwrap_or(&query.identity)
        .to_string();
    if !crate::is_safe_path_component(&requested_base) {
        return Err(StatusCode::BAD_REQUEST);
    }
    authorize_profile_key(&state, &caller, &query.identity, &requested_base)?;

    if body.is_empty() {
        return Ok(Json(ChatUploadResponse {
            ok: false,
            url: None,
            error: Some("Empty file".into()),
        }));
    }

    // 2 MB limit for chimes
    if body.len() > 2 * 1024 * 1024 {
        return Ok(Json(ChatUploadResponse {
            ok: false,
            url: None,
            error: Some("Chime too large (max 2MB)".into()),
        }));
    }

    // Validate kind
    if query.kind != "enter" && query.kind != "exit" {
        return Ok(Json(ChatUploadResponse {
            ok: false,
            url: None,
            error: Some("kind must be 'enter' or 'exit'".into()),
        }));
    }

    // Determine extension from content-type
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream");
    let ext = match content_type {
        "audio/mpeg" | "audio/mp3" => "mp3",
        "audio/wav" | "audio/x-wav" | "audio/wave" => "wav",
        "audio/ogg" | "audio/vorbis" => "ogg",
        "audio/webm" => "webm",
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" | "audio/aac" => "m4a",
        "audio/flac" | "audio/x-flac" => "flac",
        ct if ct.starts_with("audio/") => {
            // Accept any audio/* type, guess extension from the content-type.
            // The extension becomes part of a file name, so keep it alphanumeric.
            let guessed = ct.strip_prefix("audio/").unwrap_or("bin");
            if guessed.is_empty()
                || guessed.len() > 16
                || !guessed.bytes().all(|b| b.is_ascii_alphanumeric())
            {
                return Err(StatusCode::BAD_REQUEST);
            }
            guessed
        }
        _ => {
            return Ok(Json(ChatUploadResponse {
                ok: false,
                url: None,
                error: Some(format!(
                    "Unsupported type: {}. Upload an audio file (mp3, wav, ogg, m4a, etc.)",
                    content_type
                )),
            }));
        }
    };

    // Strip -XXXX numeric suffix to get identity base
    let identity_base = query
        .identity
        .rsplitn(2, '-')
        .last()
        .unwrap_or(&query.identity)
        .to_string();

    let key = format!("{}-{}", identity_base, query.kind);
    let file_name = format!("chime-{}.{}", key, ext);
    let file_path = state.chimes_dir.join(&file_name);

    // Remove any old chime for this key (might have a different extension)
    {
        let chimes = state.chimes.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(old_entry) = chimes.get(&key) {
            if old_entry.file_name != file_name {
                let old_path = state.chimes_dir.join(&old_entry.file_name);
                let _ = fs::remove_file(old_path);
            }
        }
    }

    let _ = fs::create_dir_all(&state.chimes_dir);
    match fs::write(&file_path, &body) {
        Ok(_) => {
            let mime = chime_mime_from_ext(&file_name);
            let mut chimes = state.chimes.lock().unwrap_or_else(|e| e.into_inner());
            chimes.insert(key.clone(), ChimeEntry { file_name, mime });
            let url = format!("/api/chime/{}/{}", identity_base, query.kind);
            info!("chime uploaded: key={}", key);
            Ok(Json(ChatUploadResponse {
                ok: true,
                url: Some(url),
                error: None,
            }))
        }
        Err(err) => Ok(Json(ChatUploadResponse {
            ok: false,
            url: None,
            error: Some(format!("Chime upload failed: {}", err)),
        })),
    }
}

pub(crate) async fn chime_get(
    State(state): State<AppState>,
    Path((identity, kind)): Path<(String, String)>,
) -> Result<impl IntoResponse, StatusCode> {
    // Strip -XXXX suffix in case caller passes full identity
    let identity_base = identity
        .rsplitn(2, '-')
        .last()
        .unwrap_or(&identity)
        .to_string();

    let key = format!("{}-{}", identity_base, kind);

    let entry = {
        let chimes = state.chimes.lock().unwrap_or_else(|e| e.into_inner());
        chimes.get(&key).cloned()
    };

    let entry = entry.ok_or(StatusCode::NOT_FOUND)?;
    let file_path = state.chimes_dir.join(&entry.file_name);
    let bytes = fs::read(&file_path).map_err(|_| StatusCode::NOT_FOUND)?;

    let mut response = axum::response::Response::new(axum::body::Body::from(bytes));
    response.headers_mut().insert(
        axum::http::header::CONTENT_TYPE,
        HeaderValue::from_str(&entry.mime)
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    // Don't cache chimes — users can update them at any time
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache"),
    );

    Ok(response)
}

pub(crate) async fn chime_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ChimeDeleteRequest>,
) -> Result<Json<serde_json::Value>, StatusCode> {
    ensure_admin(&state, &headers)?;
    if !crate::is_safe_path_component(&body.identity) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let caller = authenticated_caller(&state, &headers)?;

    // Strip -XXXX suffix
    let identity_base = body
        .identity
        .rsplitn(2, '-')
        .last()
        .unwrap_or(&body.identity)
        .to_string();

    if !crate::is_safe_path_component(&identity_base) {
        return Err(StatusCode::BAD_REQUEST);
    }
    authorize_profile_key(&state, &caller, &body.identity, &identity_base)?;

    let key = format!("{}-{}", identity_base, body.kind);

    let removed = {
        let mut chimes = state.chimes.lock().unwrap_or_else(|e| e.into_inner());
        chimes.remove(&key)
    };

    if let Some(entry) = removed {
        let file_path = state.chimes_dir.join(&entry.file_name);
        let _ = fs::remove_file(file_path);
        info!("chime deleted: key={}", key);
    }

    Ok(Json(serde_json::json!({ "ok": true })))
}

// ── Caller identity binding ──────────────────────────────────────────
//
// Every signed-in friend holds the same shared login ("admin") token, so that
// token proves membership but not identity. Routes that write data attributed
// to, or owned by, a participant additionally require the caller's LiveKit
// participant token in the X-Echo-Participant-Token header (the same header Jam
// uses), and check it against the current installation binding.

pub(crate) fn authenticated_caller(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<LiveKitClaims, StatusCode> {
    ensure_jam_participant(state, headers, None)
}

/// Strip the trailing "-suffix" exactly like the avatar/chime storage keys do.
fn profile_identity_base(identity: &str) -> &str {
    identity.rsplitn(2, '-').last().unwrap_or(identity)
}

fn is_hex_groups(value: &str, lengths: &[usize]) -> bool {
    let groups: Vec<&str> = value.split('-').collect();
    groups.len() == lengths.len()
        && groups
            .iter()
            .zip(lengths)
            .all(|(group, len)| group.len() == *len && group.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Viewer device IDs are UUID v4 strings. Storage strips the last "-group",
/// leaving an 8-4-4-4 hex key.
fn is_device_profile_key(raw_identity: &str, key: &str) -> bool {
    is_hex_groups(raw_identity, &[8, 4, 4, 4, 12]) || is_hex_groups(key, &[8, 4, 4, 4])
}

fn profile_owner_id(claims: &LiveKitClaims) -> Option<String> {
    claims
        .echo_actor_id
        .clone()
        .filter(|id| !id.trim().is_empty())
        .or_else(|| {
            claims
                .echo_participant_auth_id
                .clone()
                .filter(|id| !id.trim().is_empty())
        })
}

pub(crate) fn load_profile_owners(path: &std::path::Path) -> HashMap<String, String> {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn save_profile_owners(path: &std::path::Path, owners: &HashMap<String, String>) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(owners)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json)?;
    fs::rename(&tmp, path)
}

/// Name-based profile keys must belong to the caller. Device-keyed profiles
/// (UUID device IDs) are not derivable from the participant identity, so the
/// first authenticated installation to write a device key claims it, and later
/// writes or deletes from a different installation are rejected.
fn authorize_profile_key(
    state: &AppState,
    caller: &LiveKitClaims,
    raw_identity: &str,
    key: &str,
) -> Result<(), StatusCode> {
    let caller_base = profile_identity_base(&caller.sub);
    if key == caller.sub || key == caller_base || raw_identity == caller.sub {
        return Ok(());
    }
    if !is_device_profile_key(raw_identity, key) {
        info!(
            "profile write rejected: caller {} does not own key {}",
            caller.sub, key
        );
        return Err(StatusCode::FORBIDDEN);
    }
    let owner = profile_owner_id(caller).ok_or(StatusCode::UNAUTHORIZED)?;
    let mut owners = state
        .profile_owners
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    match owners.get(key) {
        Some(existing) if *existing == owner => Ok(()),
        Some(_) => {
            info!("profile write rejected: device key {} is owned by another installation", key);
            Err(StatusCode::FORBIDDEN)
        }
        None => {
            owners.insert(key.to_string(), owner);
            if let Err(error) = save_profile_owners(&state.profile_owners_path, &owners) {
                owners.remove(key);
                tracing::warn!("failed to persist profile ownership: {}", error);
                return Err(StatusCode::INTERNAL_SERVER_ERROR);
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod identity_binding_tests {
    use super::*;
    use crate::auth::{livekit_video_grant, AdminClaims, LiveKitClaims};
    use axum::extract::{Query, State};
    use jsonwebtoken::{encode, EncodingKey, Header};
    use std::sync::{Arc, Mutex, RwLock};

    struct Fixture {
        state: AppState,
        dir: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("echo-chat-auth-{}", crate::config::random_secret()));
            let chat_dir = dir.join("chat");
            let uploads_dir = dir.join("uploads");
            let avatars_dir = dir.join("avatars");
            let chimes_dir = dir.join("chimes");
            for d in [&chat_dir, &uploads_dir, &avatars_dir, &chimes_dir] {
                fs::create_dir_all(d).unwrap();
            }
            let config = Config {
                host: "127.0.0.1".into(),
                port: 0,
                admin_password_hash: None,
                admin_password: Some("pw".into()),
                admin_jwt_secret: "admin-secret".into(),
                admin_token_ttl_secs: 3600,
                diagnostics_owner_secret: None,
                livekit_api_key: "lk-key".into(),
                livekit_api_secret: "lk-secret".into(),
                livekit_token_ttl_secs: 3600,
                soundboard_dir: dir.join("soundboard"),
                soundboard_max_bytes: 1024,
                soundboard_max_sounds_per_room: 4,
                chat_dir: chat_dir.clone(),
                chat_uploads_dir: uploads_dir.clone(),
                chat_max_upload_bytes: 1024 * 1024,
                turn_user: None,
                turn_pass: None,
                turn_host: None,
                turn_port: 3478,
                github_pat: None,
                github_repo: None,
                jam_source_id: None,
                jam_source_token: None,
                spotify_device_id: None,
                spotify_device_name: None,
            };
            let mut bindings = HashMap::new();
            bindings.insert(
                "sam-1111".to_string(),
                crate::ParticipantBinding { auth_key: "a".repeat(64), auth_id: "auth-sam".into() },
            );
            bindings.insert(
                "alex-2222".to_string(),
                crate::ParticipantBinding { auth_key: "b".repeat(64), auth_id: "auth-alex".into() },
            );
            let state = AppState {
                transcripts: None,
                config: Arc::new(config),
                rooms: Arc::new(Mutex::new(HashMap::new())),
                participants: Arc::new(Mutex::new(HashMap::new())),
                participant_bindings: Arc::new(Mutex::new(bindings)),
                soundboard: Arc::new(Mutex::new(crate::soundboard::SoundboardState {
                    dir: dir.join("soundboard"),
                    max_bytes: 1024,
                    max_sounds_per_room: 4,
                    rooms: HashMap::new(),
                    index: HashMap::new(),
                })),
                chat: Arc::new(Mutex::new(ChatState {
                    dir: chat_dir,
                    uploads_dir,
                    max_upload_bytes: 1024 * 1024,
                })),
                avatars: Arc::new(Mutex::new(HashMap::new())),
                avatars_dir,
                chimes: Arc::new(Mutex::new(HashMap::new())),
                chimes_dir,
                profile_owners: Arc::new(Mutex::new(HashMap::new())),
                profile_owners_path: dir.join("profile-owners.json"),
                client_stats: Arc::new(Mutex::new(HashMap::new())),
                joined_at: Arc::new(Mutex::new(HashMap::new())),
                session_log_dir: dir.join("sessions"),
                stats_history: Arc::new(Mutex::new(Vec::new())),
                bug_reports: Arc::new(Mutex::new(Vec::new())),
                bug_log_dir: dir.join("bugs"),
                spotify_client_id: String::new(),
                spotify_pending: Arc::new(Mutex::new(None)),
                jam: Arc::new(Mutex::new(crate::jam_session::JamState::default())),
                jam_bot: Arc::new(tokio::sync::Mutex::new(None)),
                jam_source: crate::jam_source::JamSourceRegistry::new(false),
                jam_lifecycle: Arc::new(tokio::sync::Mutex::new(())),
                jam_queue_lifecycle: Arc::new(tokio::sync::Mutex::new(())),
                jam_state_refresh: Arc::new(tokio::sync::Mutex::new(())),
                spotify_token_file: dir.join("spotify.json"),
                spotify_token_storage_enabled: false,
                jam_actor_secret: Arc::new(None),
                jam_favorites: Arc::new(crate::jam_library::FavoriteStore::disabled(dir.join("favorites.json"))),
                jam_playlist_cache: Arc::new(crate::jam_playlist_cache::PlaylistItemsCache::disabled(dir.join("playlist.json"))),
                jam_playlist_cache_refresh: Arc::new(tokio::sync::Mutex::new(())),
                jam_history: Arc::new(crate::jam_history::JamHistoryStore::disabled(dir.join("history"))),
                spotify_request_limit: Arc::new(tokio::sync::Semaphore::new(4)),
                spotify_refresh_lock: Arc::new(tokio::sync::Mutex::new(())),
                spotify_rate_limit_until: Arc::new(Mutex::new(None)),
                http_client: reqwest::Client::new(),
                viewer_stamp: Arc::new(RwLock::new("test".into())),
                login_attempts: Arc::new(Mutex::new(HashMap::new())),
                owner_login_attempts: Arc::new(Mutex::new(crate::diagnostics_auth::OwnerLoginLimiter::default())),
                diagnostics: None,
            };
            Self { state, dir }
        }

        fn admin_header(&self) -> String {
            let now = crate::config::now_ts();
            let token = encode(
                &Header::default(),
                &AdminClaims { sub: "admin".into(), role: "admin".into(), iat: now as usize, exp: (now + 3600) as usize },
                &EncodingKey::from_secret(b"admin-secret"),
            ).unwrap();
            format!("Bearer {token}")
        }

        fn participant_token(&self, identity: &str, auth_id: &str, actor: &str) -> String {
            let now = crate::config::now_ts();
            let claims = LiveKitClaims {
                iss: "lk-key".into(),
                sub: identity.into(),
                iat: now as usize,
                exp: (now + 3600) as usize,
                echo_participant_auth_id: Some(auth_id.into()),
                echo_actor_id: Some(actor.into()),
                name: Some(identity.into()),
                video: livekit_video_grant("main".into(), None),
            };
            encode(&Header::default(), &claims, &EncodingKey::from_secret(b"lk-secret")).unwrap()
        }

        fn headers(&self, participant: Option<String>) -> HeaderMap {
            let mut headers = HeaderMap::new();
            headers.insert("authorization", self.admin_header().parse().unwrap());
            if let Some(token) = participant {
                headers.insert("x-echo-participant-token", token.parse().unwrap());
            }
            headers
        }

        fn sam(&self) -> HeaderMap {
            self.headers(Some(self.participant_token("sam-1111", "auth-sam", "actor-sam")))
        }

        fn chat_file(&self) -> PathBuf {
            self.dir.join("chat").join("main.json")
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn message(identity: &str) -> ChatMessage {
        ChatMessage {
            msg_type: "chat".into(),
            identity: identity.into(),
            name: identity.into(),
            text: "hello".into(),
            timestamp: 1,
            room: "main".into(),
            id: Some(format!("{identity}-1")),
            file_url: None,
            file_name: None,
            file_type: None,
        }
    }

    #[tokio::test]
    async fn chat_save_rejects_forged_identity_and_missing_participant_token() {
        let f = Fixture::new();
        let forged = chat_save_message(State(f.state.clone()), f.sam(), Json(message("alex-2222"))).await;
        assert_eq!(forged.unwrap_err(), StatusCode::FORBIDDEN);
        assert!(!f.chat_file().exists());

        let missing = chat_save_message(State(f.state.clone()), f.headers(None), Json(message("sam-1111"))).await;
        assert_eq!(missing.unwrap_err(), StatusCode::UNAUTHORIZED);

        let ok = chat_save_message(State(f.state.clone()), f.sam(), Json(message("sam-1111"))).await;
        assert!(ok.is_ok());
        let saved = fs::read_to_string(f.chat_file()).unwrap();
        assert!(saved.contains("sam-1111"));
        assert!(!saved.contains("alex-2222"));
    }

    #[tokio::test]
    async fn chat_delete_rejects_forged_identity() {
        let f = Fixture::new();
        let _ = chat_save_message(State(f.state.clone()), f.sam(), Json(message("sam-1111"))).await.unwrap();

        let forged = chat_delete_message(
            State(f.state.clone()),
            f.headers(Some(f.participant_token("alex-2222", "auth-alex", "actor-alex"))),
            Json(ChatDeleteRequest { id: "sam-1111-1".into(), identity: "sam-1111".into(), room: "main".into() }),
        ).await;
        assert_eq!(forged.unwrap_err(), StatusCode::FORBIDDEN);
        assert!(fs::read_to_string(f.chat_file()).unwrap().contains("sam-1111-1"));

        let ok = chat_delete_message(
            State(f.state.clone()),
            f.sam(),
            Json(ChatDeleteRequest { id: "sam-1111-1".into(), identity: "sam-1111".into(), room: "main".into() }),
        ).await.unwrap();
        assert_eq!(ok.0["ok"], true);
    }

    #[tokio::test]
    async fn avatar_and_chime_uploads_reject_another_participants_name_key() {
        let f = Fixture::new();
        let avatar = avatar_upload(
            State(f.state.clone()),
            f.sam(),
            Query(AvatarUploadQuery { identity: "alex".into() }),
            Bytes::from_static(b"img"),
        ).await;
        assert_eq!(avatar.unwrap_err(), StatusCode::FORBIDDEN);

        let chime = chime_upload(
            State(f.state.clone()),
            f.sam(),
            Query(ChimeUploadQuery { identity: "alex-2222".into(), kind: "enter".into() }),
            Bytes::from_static(b"audio"),
        ).await;
        assert_eq!(chime.unwrap_err(), StatusCode::FORBIDDEN);

        let mut headers = f.sam();
        headers.insert("content-type", "image/png".parse().unwrap());
        let own = avatar_upload(
            State(f.state.clone()),
            headers,
            Query(AvatarUploadQuery { identity: "sam".into() }),
            Bytes::from_static(b"img"),
        ).await.unwrap();
        assert!(own.0.ok);
    }

    #[tokio::test]
    async fn device_profile_keys_are_claimed_by_first_writer_and_reject_others() {
        let f = Fixture::new();
        let device = "123e4567-e89b-42d3-a456-426614174000";
        let mut sam = f.sam();
        sam.insert("content-type", "image/png".parse().unwrap());
        let first = avatar_upload(
            State(f.state.clone()),
            sam,
            Query(AvatarUploadQuery { identity: device.into() }),
            Bytes::from_static(b"img"),
        ).await.unwrap();
        assert!(first.0.ok);

        let mut alex = f.headers(Some(f.participant_token("alex-2222", "auth-alex", "actor-alex")));
        alex.insert("content-type", "image/png".parse().unwrap());
        let stolen = avatar_upload(
            State(f.state.clone()),
            alex,
            Query(AvatarUploadQuery { identity: device.into() }),
            Bytes::from_static(b"evil"),
        ).await;
        assert_eq!(stolen.unwrap_err(), StatusCode::FORBIDDEN);

        let mut alex_chime = f.headers(Some(f.participant_token("alex-2222", "auth-alex", "actor-alex")));
        alex_chime.insert("content-type", "audio/mpeg".parse().unwrap());
        let stolen_chime = chime_upload(
            State(f.state.clone()),
            alex_chime,
            Query(ChimeUploadQuery { identity: device.into(), kind: "enter".into() }),
            Bytes::from_static(b"evil"),
        ).await;
        assert_eq!(stolen_chime.unwrap_err(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn avatar_and_chime_uploads_reject_path_traversal() {
        let f = Fixture::new();
        for bad in ["../escape", "..\\escape", "folder/name", "C:evil", ".."] {
            let avatar = avatar_upload(
                State(f.state.clone()),
                f.sam(),
                Query(AvatarUploadQuery { identity: bad.into() }),
                Bytes::from_static(b"img"),
            ).await;
            assert_eq!(avatar.unwrap_err(), StatusCode::BAD_REQUEST, "avatar {bad}");

            let chime = chime_upload(
                State(f.state.clone()),
                f.sam(),
                Query(ChimeUploadQuery { identity: bad.into(), kind: "exit".into() }),
                Bytes::from_static(b"audio"),
            ).await;
            assert_eq!(chime.unwrap_err(), StatusCode::BAD_REQUEST, "chime {bad}");
        }
    }
}
