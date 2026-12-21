use std::fs;
use std::io;
use std::path::Path;

use anyhow::Context;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use tracing::{debug, error, info};

use super::SessionError;
use super::disk::{new_id, plain};
use crate::acp::Part;
use crate::{files, home};
use crate::protocol::Attach;
use crate::skills::Found;
use crate::store::{Attached, AttachedKind};

/// Largest decoded image a message may carry.
pub const MAX_IMAGE: u64 = 5 * 1024 * 1024;
const DIR: &str = "attachments";
const IMAGES: [(&str, &str); 4] = [("image/png", "png"), ("image/jpeg", "jpg"), ("image/gif", "gif"), ("image/webp", "webp")];

/// Whether `bytes` start with the signature of `mime`.
fn signed(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

/// A user message and its attachments; stored as a bare string when it has none.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "Wire", into = "Wire")]
pub struct Message {
    pub text: String,
    pub files: Vec<Attached>,
    /// Sent over a remote connection, so its turn cannot change Ely's automations.
    pub remote: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Wire {
    Text(String),
    Full {
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<Attached>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        remote: bool,
    },
}

impl From<Wire> for Message {
    fn from(w: Wire) -> Self {
        match w {
            Wire::Text(text) => Self { text, files: Vec::new(), remote: false },
            Wire::Full { text, files, remote } => Self { text, files, remote },
        }
    }
}

impl From<Message> for Wire {
    fn from(m: Message) -> Self {
        match m.files.is_empty() && !m.remote {
            true => Self::Text(m.text),
            false => Self::Full { text: m.text, files: m.files, remote: m.remote },
        }
    }
}

impl From<String> for Message {
    fn from(text: String) -> Self {
        Self { text, files: Vec::new(), remote: false }
    }
}

impl From<&str> for Message {
    fn from(text: &str) -> Self {
        Self::from(text.to_owned())
    }
}

/// An image decoded and checked, not yet written.
pub(super) enum Ready {
    Image { mime: String, ext: &'static str, bytes: Vec<u8>, name: Option<String> },
    File(Attached),
}

/// Decodes images, resolves files in `dir` and finds skills with `skill`; nothing is written yet.
pub(super) fn check(dir: &Path, list: Vec<Attach>, skill: impl Fn(&str) -> Result<Found, SessionError>) -> Result<Vec<Ready>, SessionError> {
    list.into_iter()
        .map(|a| match a {
            Attach::Image { mime, data, name } => {
                let ext = IMAGES.iter().find(|(m, _)| *m == mime).map(|(_, e)| *e).ok_or_else(|| SessionError::Invalid(format!("image type {mime} is not png, jpeg, gif or webp")))?;
                if data.len() as u64 > MAX_IMAGE.div_ceil(3) * 4 {
                    return Err(SessionError::Invalid(format!("image is larger than {MAX_IMAGE} bytes")));
                }
                let bytes = STANDARD.decode(data.as_bytes()).map_err(|e| SessionError::Invalid(format!("image is not base64: {e}")))?;
                if bytes.len() as u64 > MAX_IMAGE {
                    return Err(SessionError::Invalid(format!("image is larger than {MAX_IMAGE} bytes")));
                }
                if !signed(&mime, &bytes) {
                    return Err(SessionError::Invalid(format!("image data is not {mime}")));
                }
                Ok(Ready::Image { mime, ext, bytes, name })
            }
            Attach::File { path } => {
                let found = files::locate(dir, &path).map_err(SessionError::Files)?;
                let size = fs::metadata(&found).map_err(|e| SessionError::Store(anyhow::anyhow!("stat {path}: {e}")))?.len();
                let name = Path::new(&path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.clone());
                Ok(Ready::File(Attached { kind: AttachedKind::File, name, mime: None, path, size }))
            }
            Attach::Skill { name } => {
                let found = skill(&name)?;
                Ok(Ready::File(Attached { kind: AttachedKind::Skill, name, mime: None, path: String::new(), size: found.size() }))
            }
        })
        .collect()
}

/// Writes the images under `home/attachments`; fails when `home` is gone, so a deleted session is not recreated.
pub(super) fn store(home: &Path, ready: Vec<Ready>) -> Result<Vec<Attached>, SessionError> {
    let store = |e: io::Error, what: String| SessionError::Store(anyhow::anyhow!("{what}: {e}"));
    let dir = home.join(DIR);
    let mut done = Vec::new();
    for r in ready {
        let a = match r {
            Ready::File(a) => Ok(a),
            Ready::Image { mime, ext, bytes, name } => (|| {
                match fs::create_dir(&dir) {
                    Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(store(e, format!("create {}", dir.display()))),
                    _ => {}
                }
                let file = format!("{}.{ext}", new_id().map_err(SessionError::Store)?);
                let path = dir.join(&file);
                home::write_file(&path, &bytes).map_err(|e| store(e, format!("write {}", path.display())))?;
                info!(path = %path.display(), bytes = bytes.len(), "image attachment stored");
                let name = name.unwrap_or_else(|| format!("image.{ext}"));
                Ok(Attached { kind: AttachedKind::Image, name, mime: Some(mime), path: format!("{DIR}/{file}"), size: bytes.len() as u64 })
            })(),
        };
        match a {
            Ok(a) => done.push(a),
            Err(e) => {
                discard(home, &[Message { text: String::new(), files: done, remote: false }]);
                return Err(e);
            }
        }
    }
    Ok(done)
}

/// The prompt blocks for `files`: images read back from `home`, files linked by `file://` URI inside `dir`, skills read again with `skill` as one text block each.
pub(super) fn parts(home: &Path, dir: &Path, files: &[Attached], images: bool, skill: impl Fn(&str) -> Result<Found, SessionError>) -> anyhow::Result<Vec<Part>> {
    files
        .iter()
        .map(|a| match a.kind {
            AttachedKind::Image if !images => anyhow::bail!("the agent does not accept images ({})", a.name),
            AttachedKind::Image => {
                let path = home.join(&a.path);
                let bytes = fs::read(&path).map_err(|e| anyhow::anyhow!("read {}: {e}", path.display()))?;
                let mime = a.mime.clone().ok_or_else(|| anyhow::anyhow!("image {} has no type", a.path))?;
                Ok(Part::Image { mime, data: STANDARD.encode(bytes) })
            }
            AttachedKind::File => {
                let path = plain(files::locate(dir, &a.path).map_err(|e| anyhow::anyhow!("{e}"))?);
                debug!(path = %path.display(), "file attached by link");
                Ok(Part::Link { name: a.name.clone(), uri: uri(&path)? })
            }
            AttachedKind::Skill => {
                let found = skill(&a.name).map_err(|e| anyhow::anyhow!("{e}"))?;
                info!(skill = %a.name, path = %found.entry.path, bytes = found.size(), "skill sent as a text block");
                Ok(Part::Text(found.block()))
            }
        })
        .collect()
}

/// Removes the stored images of messages that will never be sent.
pub(super) fn discard(home: &Path, messages: &[Message]) {
    for a in messages.iter().flat_map(|m| &m.files).filter(|a| a.kind == AttachedKind::Image) {
        let path = home.join(&a.path);
        match fs::remove_file(&path) {
            Ok(()) => info!(path = %path.display(), "unsent image attachment removed"),
            Err(e) => error!(path = %path.display(), error = %e, "cannot remove an unsent image attachment"),
        }
    }
}

/// A `file://` URI with every byte outside the unreserved set and `/` `:` percent-encoded; on Windows `\\` separates and `\\?\UNC\` starts a share; none for a non-Unicode Windows path or when a WHATWG URL parser reads another host or path from it.
pub(super) fn uri(path: &Path) -> anyhow::Result<String> {
    #[cfg(unix)]
    let text = std::os::unix::ffi::OsStrExt::as_bytes(path.as_os_str()).to_vec();
    #[cfg(windows)]
    let text = path.to_str().ok_or_else(|| anyhow::anyhow!("cannot link {} by a file URI", path.display()))?.replace('\\', "/").into_bytes();
    let (host, rest) = match text.strip_prefix(b"//?/UNC/") {
        Some(share) if cfg!(windows) => {
            let at = share.iter().position(|&b| b == b'/').unwrap_or(share.len());
            (Some(encode(&share[..at])), encode(&share[at..]))
        }
        _ if cfg!(windows) && text.starts_with(b"//") => anyhow::bail!("cannot link {} by a file URI", path.display()),
        _ if text.starts_with(b"/") => (None, encode(&text)),
        _ => (None, format!("/{}", encode(&text))),
    };
    let uri = format!("file://{}{rest}", host.as_deref().unwrap_or_default());
    let read = url::Url::parse(&uri).with_context(|| format!("cannot link {} by the file URI {uri}", path.display()))?;
    anyhow::ensure!(
        read.host_str().map(str::to_owned) == host.map(|h| h.to_ascii_lowercase()) && read.path() == rest,
        "cannot link {} by a file URI: a URL parser reads {uri} as {read}",
        path.display()
    );
    Ok(uri)
}

fn encode(bytes: &[u8]) -> String {
    let mut out = String::new();
    for &b in bytes {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' | b':' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uri_encodes_spaces_and_drive() {
        assert_eq!(uri(Path::new("/a b/c#.txt")).unwrap(), "file:///a%20b/c%23.txt");
        #[cfg(windows)]
        {
            assert_eq!(uri(Path::new(r"C:\x\y.rs")).unwrap(), "file:///C:/x/y.rs");
            assert_eq!(uri(Path::new(r"\\?\UNC\server\share\a b")).unwrap(), "file://server/share/a%20b");
            assert!(uri(Path::new(r"\\?\Volume{1}\a")).is_err());
        }
        #[cfg(unix)]
        assert_eq!(uri(Path::new(r"/d/..\a")).unwrap(), "file:///d/..%5Ca");
    }

    #[test]
    fn message_reads_old_strings() {
        let m: Vec<Message> = serde_json::from_str(r#"["hi",{"text":"x","files":[]}]"#).unwrap();
        assert_eq!(m[0], Message::from("hi".to_owned()));
        assert_eq!(serde_json::to_string(&m[1]).unwrap(), r#""x""#);
    }
}
