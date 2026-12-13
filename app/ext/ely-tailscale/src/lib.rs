//! Embedded mobile Tailscale wrapper: libtailscale node, interactive login, loopback WebSocket forwarder, and `ely-` discovery.
use nsh_core::prelude::*;

pub mod discovery;
mod ffi;
pub mod forwarder;

#[native_module("ely/tailscale")]
fn native(registry: &mut Registry) {
    registry.module::<Tailnet>();
}

/// Mobile embedded Tailscale node and authenticated loopback WebSocket forwarder.
#[module]
pub struct Tailnet;

#[module]
impl Tailnet {
    /// True on iOS and Android where libtailscale is linked into the app.
    pub fn available() -> bool {
        ffi::is_available()
    }

    /// Starts the embedded node and loopback forwarder; returns JSON `TailnetSnapshot`.
    pub async fn start(hostname: String, control_url: Option<String>, auth_key: Option<String>) -> Result<String, String> {
        let dir = nsh_core::data_dir().ok_or("no app data directory")?.join("tailscale");
        let control = control_url.unwrap_or_default();
        let key = auth_key.unwrap_or_default();
        let snap = blocking(move || ffi::start(&dir, &hostname, &control, &key))
            .await
            .map_err(|e| e.to_string())??;
        serde_json::to_string(&snap).map_err(|e| format!("encode tailnet snapshot: {e}"))
    }

    /// Initiates interactive sign-in and returns JSON `LoginSnapshot` with `authUrl` or `online: true`.
    pub async fn login() -> Result<String, String> {
        let snap = blocking(ffi::login).await.map_err(|e| e.to_string())??;
        serde_json::to_string(&snap).map_err(|e| format!("encode login snapshot: {e}"))
    }

    /// Queries live node status and same-login online `ely-` machines; returns JSON `TailnetSnapshot`.
    pub async fn status() -> Result<String, String> {
        let snap = blocking(ffi::status).await.map_err(|e| e.to_string())??;
        serde_json::to_string(&snap).map_err(|e| format!("encode tailnet snapshot: {e}"))
    }

    /// Rebuilds the loopback forwarding port after returning from mobile background; returns JSON `TailnetSnapshot`.
    pub async fn resume() -> Result<String, String> {
        let snap = blocking(ffi::resume).await.map_err(|e| e.to_string())??;
        serde_json::to_string(&snap).map_err(|e| format!("encode tailnet snapshot: {e}"))
    }

    /// Shuts down the loopback forwarder and embedded libtailscale node.
    pub async fn stop() -> Result<(), String> {
        blocking(ffi::stop).await.map_err(|e| e.to_string())?
    }
}
