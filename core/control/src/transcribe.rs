//! Private, single-session room transcription. Only the pinned installation
//! can launch a subscriber or retrieve text, even with a shared admin password.
use crate::{auth::*, config::now_ts, AppState};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use jsonwebtoken::{encode, EncodingKey, Header};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{fs, io::AsyncWriteExt, process::Command, sync::oneshot, time};

pub const RECORDER: &str = "echo$transcriber";
const PRIVATE: [(&str, &str); 1] = [("cache-control", "private, no-store")];

pub struct Runtime {
    dir: PathBuf,
    python: PathBuf,
    model: PathBuf,
    fingerprint: String,
    active: Mutex<Option<Session>>,
}

struct Session {
    id: String,
    stop: Option<oneshot::Sender<()>>,
}

impl Runtime {
    pub fn configured(dir: PathBuf) -> Option<Arc<Self>> {
        let home = PathBuf::from(std::env::var_os("CORE_TRANSCRIBE_HOME")?);
        let python = home.join("python/speech/python.exe");
        let model = home.join("model");
        let fingerprint = std::env::var("CORE_TRANSCRIBE_OWNER_SHA256")
            .ok()?
            .to_ascii_lowercase();
        if !home.is_absolute()
            || !python.is_file()
            || !model.join("model.bin").is_file()
            || fingerprint.len() != 64
            || !fingerprint.bytes().all(|b| b.is_ascii_hexdigit())
        {
            tracing::warn!("Transcription disabled: invalid runtime or owner fingerprint");
            return None;
        }
        Some(Arc::new(Self {
            dir,
            python,
            model,
            fingerprint,
            active: Mutex::new(None),
        }))
    }
}

fn matches_owner(key: &str, fingerprint: &str) -> bool {
    key.len() == 64 && format!("{:x}", Sha256::digest(key.as_bytes())) == fingerprint
}

pub fn is_owner(state: &AppState, identity: &str) -> bool {
    state.transcripts.as_ref().is_some_and(|rt| {
        state
            .participant_bindings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(identity)
            .is_some_and(|b| matches_owner(&b.auth_key, &rt.fingerprint))
    })
}

fn authorized(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(Arc<Runtime>, LiveKitClaims), StatusCode> {
    let rt = state.transcripts.clone().ok_or(StatusCode::NOT_FOUND)?;
    let claims = ensure_livekit(state, headers)?;
    if !current_owner(state, &claims, &rt) {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok((rt, claims))
}

fn current_owner(state: &AppState, claims: &LiveKitClaims, rt: &Runtime) -> bool {
    let people = state.participants.lock().unwrap_or_else(|e| e.into_inner());
    let bindings = state
        .participant_bindings
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    active_participant_from_maps(claims, &people, &bindings, now_ts()).is_some()
        && bindings
            .get(&claims.sub)
            .is_some_and(|b| matches_owner(&b.auth_key, &rt.fingerprint))
}

fn valid_id(id: &str) -> bool {
    id.len() == 27
        && id.as_bytes()[10] == b'-'
        && id.bytes().take(10).all(|b| b.is_ascii_digit())
        && id.bytes().skip(11).all(|b| b.is_ascii_hexdigit())
}

pub async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, StatusCode> {
    let (rt, _) = authorized(&state, &headers)?;
    let mut ids = vec![];
    match fs::read_dir(&rt.dir).await {
        Ok(mut entries) => {
            while let Some(entry) = entries.next_entry().await.map_err(unavailable)? {
                let name = entry.file_name();
                if let Some(id) = name
                    .to_str()
                    .and_then(|s| s.strip_suffix(".jsonl"))
                    .filter(|s| valid_id(s))
                {
                    ids.push(id.to_owned());
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(unavailable(e)),
    }
    ids.sort_unstable_by(|a, b| b.cmp(a));
    let active = rt.active.lock().unwrap_or_else(|e| e.into_inner());
    Ok((
        PRIVATE,
        Json(json!({"ids":ids, "active":active.as_ref().map(|s| &s.id)})),
    ))
}

pub async fn read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, StatusCode> {
    let (rt, _) = authorized(&state, &headers)?;
    if !valid_id(&id) {
        return Err(StatusCode::BAD_REQUEST);
    }
    // Snapshot first. If the worker exits during the read, the viewer will
    // poll once more and receive its final flushed lines.
    let (active, stopping) = {
        let guard = rt.active.lock().unwrap_or_else(|e| e.into_inner());
        let session = guard.as_ref().filter(|s| s.id == id);
        (session.is_some(), session.is_some_and(|s| s.stop.is_none()))
    };
    let text = fs::read(rt.dir.join(format!("{id}.jsonl")))
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;
    // Ignore a partially written last line until the next poll.
    let events: Vec<serde_json::Value> = text
        .split_inclusive(|&b| b == b'\n')
        .filter(|line| line.ends_with(b"\n"))
        .filter_map(|line| serde_json::from_slice(line).ok())
        .collect();
    Ok((
        PRIVATE,
        Json(json!({"events":events,"active":active,"stopping":stopping})),
    ))
}

pub async fn stop(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode, StatusCode> {
    let (rt, _) = authorized(&state, &headers)?;
    let mut active = rt.active.lock().unwrap_or_else(|e| e.into_inner());
    let session = active
        .as_mut()
        .filter(|s| s.id == id)
        .ok_or(StatusCode::CONFLICT)?;
    if let Some(tx) = session.stop.take() {
        let _ = tx.send(());
    }
    Ok(StatusCode::ACCEPTED)
}

fn unavailable(e: std::io::Error) -> StatusCode {
    tracing::warn!("Transcription I/O unavailable: {e}");
    StatusCode::SERVICE_UNAVAILABLE
}

pub async fn start(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, StatusCode> {
    let (rt, claims) = authorized(&state, &headers)?;
    let now = now_ts();
    let token = encode(&Header::default(), &json!({
        "iss":state.config.livekit_api_key, "sub":RECORDER, "name":"Transcription active",
        "iat":now, "exp":now+120,
        "video":{"room":claims.video.room,"roomJoin":true,"canPublish":false,"canSubscribe":true,"canPublishData":false}
    }), &EncodingKey::from_secret(state.config.livekit_api_secret.as_bytes())).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let config = json!({
        "url": std::env::var("CORE_SFU_PROXY").unwrap_or_else(|_| "ws://127.0.0.1:7880".into()),
        "token":token,"owner":claims.sub,"room":claims.video.room,"model":rt.model
    });
    fs::create_dir_all(&rt.dir).await.map_err(unavailable)?;
    let id = format!("{now}-{:016x}", rand::random::<u64>());
    let (tx, mut rx) = oneshot::channel();
    let mut active = rt.active.lock().unwrap_or_else(|e| e.into_inner());
    if active.is_some() {
        return Err(StatusCode::CONFLICT);
    }
    let output =
        std::fs::File::create_new(rt.dir.join(format!("{id}.jsonl"))).map_err(unavailable)?;
    let mut command = Command::new(&rt.python);
    command.env_clear();
    for key in ["SystemRoot", "TEMP", "TMP", "WINDIR", "SystemDrive"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    let mut child = command
        .args(["-I", "-u", "-c", include_str!("../../transcribe/worker.py")])
        .current_dir(&rt.dir)
        .stdin(Stdio::piped())
        .stdout(output)
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(unavailable)?;
    let mut input = child.stdin.take().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    *active = Some(Session {
        id: id.clone(),
        stop: Some(tx),
    });
    drop(active);
    tokio::spawn(async move {
        // EOF stops capture even if control exits unexpectedly. Give the worker
        // time to finish speech already received, then reap it before reuse.
        let result = async {
            input.write_all(format!("{config}\n").as_bytes()).await?;
            loop {
                tokio::select! {
                    result = child.wait() => return result,
                    _ = &mut rx => break,
                    _ = time::sleep(Duration::from_secs(1)) => {
                        if !current_owner(&state, &claims, &rt) { break; }
                    }
                }
            }
            drop(input);
            match time::timeout(Duration::from_secs(45), child.wait()).await {
                Ok(result) => result,
                Err(_) => {
                    child.kill().await?;
                    child.wait().await
                }
            }
        }
        .await;
        if !matches!(result, Ok(exit) if exit.success()) {
            tracing::warn!("Transcription worker ended unexpectedly");
        }
        *rt.active.lock().unwrap_or_else(|e| e.into_inner()) = None;
    });
    Ok((StatusCode::ACCEPTED, PRIVATE, Json(json!({"id":id}))))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_pinned_installation_matches() {
        let key = "a".repeat(64);
        let hash = format!("{:x}", Sha256::digest(&key));
        assert!(matches_owner(&key, &hash));
        for other in ["Sam", "admin", &hash, &"b".repeat(64)] {
            assert!(!matches_owner(other, &hash));
        }
    }

    #[test]
    fn only_session_filenames_are_accepted() {
        assert!(valid_id("1798425579-0123456789abcdef"));
        for id in [
            "..",
            "1798425579-0123456789abcde/",
            "1798425579-0123456789abcdef.jsonl",
            "jam-library/actor-key-v1",
        ] {
            assert!(!valid_id(id));
        }
    }
}
