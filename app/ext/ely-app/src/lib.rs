//! The app's crate: NSH needs one module at its root; it links the ELY-NSH library the app imports as `ely/ui`.
use nsh_core::prelude::*;
pub use ely_tailscale;
pub use ely_ui;

#[native_module("ely/app")]
fn native(_registry: &mut Registry) {}
