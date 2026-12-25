//! The app's crate: links `ely-ui` / `ely-tailscale`, auto-starts bundled Core on desktop, and exposes `ely-base` theme swatches via `ely/app`.
mod fonts;
mod core_launcher;
mod export_file;

use std::path::PathBuf;

use nsh_core::prelude::*;
pub use ely_tailscale;
pub use ely_ui;

/// Light and dark preview colors of one built-in `ely-base` theme.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct ThemeSwatch {
    pub id: SharedString,
    pub light_bg: SharedString,
    pub light_accent: SharedString,
    pub dark_bg: SharedString,
    pub dark_accent: SharedString,
}

fn hex(hsla: nsh_core::color::Hsla) -> SharedString {
    format!("#{:08x}", nsh_core::Color::from(hsla).0).into()
}

/// The theme `nsh.json` builds in; its swatch comes from this file, not from the library's copy of the same id.
const APP_THEME: (&str, &str) = ("orthographic", include_str!("../../../themes/orthographic.json"));

/// One `#rrggbb` color of the built-in theme, as `hex` writes colors.
fn app_color(theme: &serde_json::Value, scheme: &str, name: &str) -> Result<SharedString, String> {
    let color = theme["cssVars"][scheme][name].as_str().filter(|c| c.len() == 7 && c.starts_with('#')).ok_or_else(|| format!("themes/orthographic.json lacks a #rrggbb {scheme} `{name}`"))?;
    Ok(format!("{}ff", color.to_ascii_lowercase()).into())
}

/// The app's font families: `font-sans` and `font-mono` of its theme file, kept over whichever theme is shown.
fn app_fonts() -> Result<[(&'static str, String); 2], String> {
    let theme: serde_json::Value = serde_json::from_str(APP_THEME.1).map_err(|e| format!("themes/orthographic.json: {e}"))?;
    let font = |name: &'static str| theme["cssVars"]["theme"][name].as_str().map(|f| (name, f.to_owned())).ok_or_else(|| format!("themes/orthographic.json lacks `{name}`"));
    Ok([font("font-sans")?, font("font-mono")?])
}

/// Native theme helpers reading directly from `ely-base` so swatches share one source of truth.
#[module]
pub struct AppThemes;

#[module]
impl AppThemes {
    /// Puts the app's font families back over the theme shown, which the library's themes set to their own; `true` when it changed them.
    pub async fn keep_fonts() -> Result<bool, String> {
        let shown = tokens();
        let fonts = app_fonts()?;
        if fonts.iter().all(|(name, family)| shown.font(name).is_some_and(|f| f.as_ref() == family)) {
            return Ok(false);
        }
        let mut next = (*shown).clone();
        for (name, family) in fonts {
            next.set_font(name, family);
        }
        eprintln!("ely-app: app fonts kept over the theme shown");
        set_tokens(next);
        Ok(true)
    }

    /// Returns authentic light and dark preview swatches for every built-in theme, the app's own for its built-in one.
    pub fn swatches() -> Result<Vec<ThemeSwatch>, String> {
        ely_base::Themes::list()
            .into_iter()
            .map(|info| {
                let id = info.id.as_ref();
                if id == APP_THEME.0 {
                    let theme: serde_json::Value = serde_json::from_str(APP_THEME.1).map_err(|e| format!("themes/orthographic.json: {e}"))?;
                    let pick = |scheme, name| app_color(&theme, scheme, name);
                    return Ok(ThemeSwatch {
                        id: info.id,
                        light_bg: pick("light", "background")?,
                        light_accent: pick("light", "accent")?,
                        dark_bg: pick("dark", "background")?,
                        dark_accent: pick("dark", "accent")?,
                    });
                }
                let tokens = ely_base::theme::tokens(id)?;
                let pick = |name: &str| tokens.color(name).ok_or_else(|| format!("theme `{id}` lacks color token `{name}`"));
                let (bg, accent) = (pick("background")?, pick("accent")?);
                Ok(ThemeSwatch {
                    id: info.id,
                    light_bg: hex(bg.light),
                    light_accent: hex(accent.light),
                    dark_bg: hex(bg.dark),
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
    /// Launches bundled `ely up` silently unless a process holds Core's lock: `none` (no bundled Core), `held` or `spawned`.
    pub async fn ensure_started() -> Result<String, String> {
        Ok(match blocking(core_launcher::ensure_started).await.map_err(|e| e.to_string())?? {
            core_launcher::Start::None => "none",
            core_launcher::Start::Held => "held",
            core_launcher::Start::Spawned => "spawned",
        }
        .to_owned())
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

/// A file written piece by piece, in place only once whole.
#[module]
pub struct ExportFile;

#[module]
impl ExportFile {
    /// Makes the unfinished file for `path` beside it and returns its own path, which the others take.
    pub async fn begin(path: String) -> Result<String, String> {
        let part = blocking(move || export_file::begin(&PathBuf::from(path))).await.map_err(|e| e.to_string())??;
        part.into_os_string().into_string().map_err(|p| format!("{} is not UTF-8", p.display()))
    }

    /// The Markdown `text` with a line that closes the code fence or HTML it leaves open, when it does.
    pub async fn closed(text: String) -> Result<String, String> {
        blocking(move || export_file::closed(&text)).await.map_err(|e| e.to_string())?
    }

    /// Adds text at the unfinished file's end.
    pub async fn append(part: String, text: String) -> Result<(), String> {
        blocking(move || export_file::append(&PathBuf::from(part), &text)).await.map_err(|e| e.to_string())?
    }

    /// Moves the file to `path`, over one there.
    pub async fn finish(part: String, path: String) -> Result<(), String> {
        blocking(move || export_file::finish(&PathBuf::from(part), &PathBuf::from(path))).await.map_err(|e| e.to_string())?
    }

    /// Removes the unfinished file.
    pub async fn cancel(part: String) -> Result<(), String> {
        blocking(move || export_file::cancel(&PathBuf::from(part))).await.map_err(|e| e.to_string())?
    }
}

#[native_module("ely/app")]
fn native(registry: &mut Registry) {
    fonts::register(registry);
    registry.module::<AppThemes>();
    registry.module::<DesktopCore>();
    registry.module::<ExportFile>();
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
            for c in [&swatch.light_bg, &swatch.light_accent, &swatch.dark_bg, &swatch.dark_accent] {
                assert!(c.starts_with('#') && c.len() == 9, "bad color {c} for {}", swatch.id);
            }
        }
    }

    /// The theme's font families are the ones the crate ships, so no text falls back to a system font of another weight.
    #[test]
    fn the_theme_fonts_are_shipped() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("assets/fonts");
        let mut shipped = std::collections::BTreeSet::new();
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if matches!(path.extension().and_then(|e| e.to_str()), Some("otf" | "ttf")) {
                shipped.insert(nsh_core::font_family(&std::fs::read(&path).unwrap()).unwrap());
            }
        }
        let fonts = app_fonts().unwrap();
        assert_eq!(fonts.clone().map(|(_, family)| family), ["IBM Plex Sans SC", "Maple Mono NF CN"]);
        assert_eq!(shipped, fonts.into_iter().map(|(_, family)| family).collect());
    }

    /// A94: the built-in theme's swatch is the app's own file, with white on its accent and no pure black.
    #[test]
    fn the_builtin_swatch_is_the_apps_theme() {
        let list = AppThemes::swatches().expect("swatches");
        let own = list.iter().find(|s| s.id == APP_THEME.0).expect("orthographic");
        let theme: serde_json::Value = serde_json::from_str(APP_THEME.1).unwrap();
        assert_eq!(own.light_accent, app_color(&theme, "light", "accent").unwrap());
        assert_eq!(own.dark_bg, app_color(&theme, "dark", "background").unwrap());
        for scheme in ["light", "dark"] {
            assert_eq!(theme["cssVars"][scheme]["accent-foreground"], "#FFFFFF");
            for (name, value) in theme["cssVars"][scheme].as_object().unwrap() {
                assert_ne!(value.as_str().map(str::to_ascii_lowercase).as_deref(), Some("#000000"), "{scheme} {name} is pure black");
            }
        }
    }
}
