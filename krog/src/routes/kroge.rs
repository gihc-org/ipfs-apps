//! `/v1/kroge` og `/v1/ws/:krog_id` — link-rum med gæsteadgang.

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, State,
    },
    http::{HeaderMap, StatusCode},
    response::Response,
    Json,
};
use futures::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::PgPool;
use tokio::sync::broadcast::error::RecvError;
use uuid::Uuid;

use crate::{
    models::{Krog, Participant},
    state, AppState,
};

type ApiError = (StatusCode, Json<serde_json::Value>);

fn err(status: StatusCode, msg: &str) -> ApiError {
    (status, Json(serde_json::json!({"detail": msg})))
}

const MAX_NAME_LEN: usize = 50;

/// `POST /v1/kroge` — opretter en krog og returnerer `{ id, name, url }`.
///
/// `url` er relativ (`/krog.html?id=…`) og skal prefixes med frontend-origin
/// af klienten — Krog bruger ét origin pr. miljø.
pub async fn create(
    State(state): State<AppState>,
    Json(body): Json<CreateKrog>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let name = match body.name.as_deref() {
        None => "Krog".to_string(),
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                "Krog".to_string()
            } else if trimmed.chars().count() > MAX_NAME_LEN
                || trimmed.chars().any(|c| c.is_control())
            {
                return Err(err(
                    StatusCode::BAD_REQUEST,
                    "Krognavn skal være 1–50 tegn uden kontroltegn",
                ));
            } else {
                trimmed.to_string()
            }
        }
    };

    let owner_token = Uuid::new_v4();
    let krog = sqlx::query_as::<_, Krog>(
        "INSERT INTO kroge (name, owner_token) VALUES ($1, $2) RETURNING *",
    )
    .bind(&name)
    .bind(owner_token)
    .fetch_one(&state.db)
    .await
    .map_err(|_| err(StatusCode::INTERNAL_SERVER_ERROR, "Kunne ikke oprette krog"))?;

    let url = format!("/krog.html?id={}", krog.id);
    tracing::info!(krog_id = %krog.id, name = %krog.name, "krog created");

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "id": krog.id,
            "name": krog.name,
            "url": url,
            "owner_token": krog.owner_token,
        })),
    ))
}

#[derive(Deserialize)]
pub struct CreateKrog {
    #[serde(default)]
    name: Option<String>,
}

/// `GET /v1/kroge/:id` — returnerer metadata for en krog (link-åbning).
pub async fn get(
    State(state): State<AppState>,
    Path(krog_id): Path<Uuid>,
) -> Result<Json<Krog>, ApiError> {
    let krog = sqlx::query_as::<_, Krog>("SELECT * FROM kroge WHERE id = $1")
        .bind(krog_id)
        .fetch_optional(&state.db)
        .await
        .map_err(|_| err(StatusCode::INTERNAL_SERVER_ERROR, "Database error"))?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "Krogen findes ikke"))?;
    Ok(Json(krog))
}

/// `DELETE /v1/kroge/:id` — lukker krogen permanent (kun med ejer-nøgle).
///
/// Nøglen sendes i `X-Owner-Token`-headeren og returneres kun ved oprettelse.
/// Aktivt forbundne klienter får broadcastet `{"type":"closed"}` og forlader
/// selv krogen.
pub async fn close(
    State(state): State<AppState>,
    Path(krog_id): Path<Uuid>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let Some(token_str) = headers.get("x-owner-token").and_then(|v| v.to_str().ok()) else {
        return Err(err(StatusCode::FORBIDDEN, "Ugyldig ejer-nøgle"));
    };
    let Ok(token) = Uuid::parse_str(token_str) else {
        return Err(err(StatusCode::FORBIDDEN, "Ugyldig ejer-nøgle"));
    };

    let krog = sqlx::query_as::<_, Krog>("SELECT * FROM kroge WHERE id = $1")
        .bind(krog_id)
        .fetch_optional(&state.db)
        .await
        .map_err(|_| err(StatusCode::INTERNAL_SERVER_ERROR, "Database error"))?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "Krogen findes ikke"))?;

    if krog.owner_token != Some(token) {
        return Err(err(StatusCode::FORBIDDEN, "Ugyldig ejer-nøgle"));
    }

    let deleted = sqlx::query("DELETE FROM kroge WHERE id = $1")
        .bind(krog_id)
        .execute(&state.db)
        .await
        .map_err(|_| err(StatusCode::INTERNAL_SERVER_ERROR, "Kunne ikke lukke krogen"))?;
    if deleted.rows_affected() == 0 {
        return Err(err(StatusCode::NOT_FOUND, "Krogen findes ikke"));
    }

    // Giv aktive deltagere besked om at krogen er lukket.
    let channel = state::get_or_create_channel(&state.krog_channels, krog_id).await;
    let _ = channel.send(json!({"type": "closed"}).to_string());

    tracing::info!(krog_id = %krog_id, "krog closed by owner");
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /v1/ws/:krog_id` — WebSocket-håndtryk for en krog.
///
/// Ingen JWT/auth — selve krog-id'et (tilfældig UUID) er adgangsnøglen.
/// Klienten sender `{"type":"join","name":"…"}` som første besked; serveren
/// tildeler deltager-id og svarer med `roster`.
pub async fn ws_handler(
    State(state): State<AppState>,
    Path(krog_id): Path<Uuid>,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let _krog = sqlx::query_as::<_, Krog>("SELECT * FROM kroge WHERE id = $1")
        .bind(krog_id)
        .fetch_optional(&state.db)
        .await
        .map_err(|_| err(StatusCode::INTERNAL_SERVER_ERROR, "Database error"))?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "Krogen findes ikke"))?;

    Ok(ws.on_upgrade(move |socket| handle_socket(socket, state, krog_id)))
}

async fn handle_socket(socket: WebSocket, state: AppState, krog_id: Uuid) {
    let channel = state::get_or_create_channel(&state.krog_channels, krog_id).await;
    let mut rx = channel.subscribe();
    let (mut sender, mut receiver) = socket.split();

    // Én deltager pr. forbindelse. Ved reconnect får klienten en ny id —
    // roster er kilden til sandheden, og gamle deltagere fjernes via leave.
    let mut me: Option<Participant> = None;

    loop {
        tokio::select! {
            incoming = receiver.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let Ok(data) = serde_json::from_str::<Value>(&text) else {
                            continue;
                        };
                        match data["type"].as_str() {
                            Some("join") => {
                                if me.is_some() {
                                    continue; // duplikerede join-beskeder ignoreres
                                }
                                let Some(raw_name) = data["name"].as_str() else {
                                    continue;
                                };
                                let Some(name) = valid_name(raw_name) else {
                                    continue;
                                };

                                let participant = Participant {
                                    id: Uuid::new_v4(),
                                    name,
                                };
                                state::add_participant(
                                    &state.krog_registry,
                                    krog_id,
                                    participant.clone(),
                                )
                                .await;
                                touch_krog(&state.db, krog_id);

                                let roster = state::roster(&state.krog_registry, krog_id).await;
                                let _ = sender
                                    .send(Message::Text(
                                        json!({
                                            "type": "roster",
                                            "self": participant,
                                            "participants": roster
                                        })
                                        .to_string(),
                                    ))
                                    .await;
                                let _ = channel.send(
                                    json!({"type": "join", "participant": participant})
                                        .to_string(),
                                );
                                me = Some(participant);
                            }
                            Some("signal") => {
                                let Some(participant) = me.clone() else {
                                    continue; // skal joine først
                                };
                                let Some(to) = data["to"]
                                    .as_str()
                                    .and_then(|s| Uuid::parse_str(s).ok())
                                else {
                                    continue;
                                };
                                if !state::participant_exists(
                                    &state.krog_registry,
                                    krog_id,
                                    to,
                                )
                                .await
                                {
                                    continue; // ukendt modtager — droppes
                                }
                                let mut fwd = data;
                                fwd["from"] =
                                    json!({"id": participant.id, "name": participant.name});
                                let _ = channel.send(fwd.to_string());
                            }
                            _ if me.is_some() => {
                                // Øvrige beskedtyper (fx media-state) relayes med
                                // server-stemplet afsender.
                                let participant = me.clone().unwrap();
                                let mut fwd = data;
                                fwd["from"] =
                                    json!({"id": participant.id, "name": participant.name});
                                let _ = channel.send(fwd.to_string());
                            }
                            _ => {}
                        }
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => break,
                }
            }
            msg = rx.recv() => {
                match msg {
                    Ok(text) => {
                        if sender.send(Message::Text(text)).await.is_err() {
                            break;
                        }
                    }
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => break,
                }
            }
        }
    }

    // Forbindelsen lukket — fjern deltageren og annoncér leave.
    if let Some(participant) = me {
        if state::remove_participant(&state.krog_registry, krog_id, participant.id)
            .await
            .is_some()
        {
            touch_krog(&state.db, krog_id);
            let _ = channel.send(json!({"type": "leave", "participant": participant}).to_string());
        }
    }
}

fn valid_name(raw: &str) -> Option<String> {
    let name = raw.trim();
    let len = name.chars().count();
    if len == 0 || len > MAX_NAME_LEN || name.chars().any(|c| c.is_control()) {
        None
    } else {
        Some(name.to_string())
    }
}

/// Opdaterer `last_active` ild-og-glem: fejl må ikke koble en deltager af.
fn touch_krog(db: &PgPool, krog_id: Uuid) {
    let db = db.clone();
    tokio::spawn(async move {
        if let Err(e) = sqlx::query("UPDATE kroge SET last_active = NOW() WHERE id = $1")
            .bind(krog_id)
            .execute(&db)
            .await
        {
            tracing::warn!(krog_id = %krog_id, error = %e, "failed to touch krog");
        }
    });
}
