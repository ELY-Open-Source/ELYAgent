//! The app's crate: links `ely-ui` / `ely-tailscale`, auto-starts bundled Core on desktop, and exposes `ely-base` theme swatches via `ely/app`.
mod core_launcher;

use nsh_core::prelude::*;
pub use ely_tailscale;
pub use ely_ui;

/// Light and dark preview colors of one built-in `ely-base` theme.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct ThemeSwatch {
    pub id: SharedString,
    pub light_bg: SharedString,
    pub light_card: SharedString,
    pub light_fg: SharedString,
    pub light_accent: SharedString,
    pub dark_bg: SharedString,
    pub dark_card: SharedString,
    pub dark_fg: SharedString,
    pub dark_accent: SharedString,
}

fn hex(hsla: nsh_core::color::Hsla) -> SharedString {
    format!("#{:08x}", nsh_core::Color::from(hsla).0).into()
}

/// Native theme helpers reading directly from `ely-base` so swatches share one source of truth.
#[module]
pub struct AppThemes;

#[module]
impl AppThemes {
    /// Returns authentic light and dark preview swatches for every built-in theme.
    pub fn swatches() -> Result<Vec<ThemeSwatch>, String> {
        ely_base::Themes::list()
            .into_iter()
            .map(|info| {
                let id = info.id.as_ref();
                let tokens = ely_base::theme::tokens(id)?;
                let pick = |name: &str| tokens.color(name).ok_or_else(|| format!("theme `{id}` lacks color token `{name}`"));
                let (bg, card, fg, accent) = (pick("background")?, pick("card")?, pick("foreground")?, pick("accent")?);
                Ok(ThemeSwatch {
                    id: info.id,
                    light_bg: hex(bg.light),
                    light_card: hex(card.light),
                    light_fg: hex(fg.light),
                    light_accent: hex(accent.light),
                    dark_bg: hex(bg.dark),
                    dark_card: hex(card.dark),
                    dark_fg: hex(fg.dark),
                    dark_accent: hex(accent.dark),
                })
            })
            .collect()
    }
}

/// Desktop Core auto-launcher exposed to JS so packaged apps start Core silently without CLI commands.
#[module]
pub struct DesktopCore;

#[module]
impl DesktopCore {
    /// Launches bundled `ely up` silently if Core is not already running; returns `true` when bundled Core is live or started.
    pub fn ensure_started() -> Result<bool, String> {
        core_launcher::ensure_started()
    }

    /// Replaces a Core an in-app update left running with the bundled one: `current`, `busy` (a session or Worker runs) or `restarted`.
    pub async fn realign() -> Result<String, String> {
        let done = blocking(core_launcher::realign).await.map_err(|e| e.to_string())??;
        Ok(match done {
            core_launcher::Realign::Current => "current",
            core_launcher::Realign::Busy => "busy",
            core_launcher::Realign::Restarted => "restarted",
        }
        .to_owned())
    }
}

#[native_module("ely/app")]
fn native(registry: &mut Registry) {
    registry.module::<AppThemes>();
    registry.module::<DesktopCore>();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn swatches_cover_every_builtin_theme_with_valid_hex() {
        let list = AppThemes::swatches().expect("swatches");
        let themes = ely_base::Themes::list();
        assert_eq!(list.len(), themes.len());
        assert!(list.len() >= 10);
        for (swatch, info) in list.iter().zip(themes.iter()) {
            assert_eq!(swatch.id, info.id);
            for c in [
                &swatch.light_bg,
                &swatch.light_card,
                &swatch.light_fg,
                &swatch.light_accent,
                &swatch.dark_bg,
                &swatch.dark_card,
                &swatch.dark_fg,
                &swatch.dark_accent,
            ] {
                assert!(c.starts_with('#') && c.len() == 9, "bad color {c} for {}", swatch.id);
            }
        }
    }
}
