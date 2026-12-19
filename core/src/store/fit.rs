use anyhow::{Context, bail};
use serde_json::{Value, json};
use tracing::warn;

use super::Event;

/// Most bytes one event line, its newline included, may take, so any event fits a page and a frame.
pub const EVENT_BYTES: usize = 1 << 20;
/// Room each cut field keeps for its marker or note.
const MARK: usize = 128;

/// How a display field is cut: text truncated, free-form JSON replaced whole, a list cut to its leading items, tool content noted.
#[derive(Clone, Copy)]
enum Cut {
    Text,
    Free,
    List,
    Content,
}

/// The display fields of each event type; ids, options, outcomes, kinds and statuses are never among them.
fn fields(kind: &str) -> &'static [(&'static str, Cut)] {
    match kind {
        "user" => &[("/text", Cut::Text), ("/files", Cut::List)],
        "text" | "thought" => &[("/text", Cut::Text)],
        "media" => &[("/uri", Cut::Text), ("/name", Cut::Text)],
        "tool" => &[("/title", Cut::Text), ("/input", Cut::Free), ("/output", Cut::Free), ("/content", Cut::Content)],
        "permission" => &[("/tool/title", Cut::Text), ("/tool/input", Cut::Free), ("/tool/output", Cut::Free), ("/tool/content", Cut::Content)],
        "plan" => &[("/steps", Cut::List)],
        "consult" => &[("/role", Cut::Text)],
        "error" => &[("/message", Cut::Text)],
        _ => &[],
    }
}

/// The event as it is when its line fits EVENT_BYTES, else with its display fields cut in one pass to budgets that fit by construction.
pub(crate) fn fit(event: Event) -> anyhow::Result<Event> {
    let before = size(&event)?;
    if before <= EVENT_BYTES {
        return Ok(event);
    }
    let seq = event.seq;
    let mut value = serde_json::to_value(&event).context("encode event")?;
    let kind = value["type"].as_str().unwrap_or_default().to_owned();
    let mut taken = Vec::new();
    for &(at, cut) in fields(&kind) {
        if let Some(slot) = value.pointer_mut(at) {
            let field = std::mem::replace(slot, Value::Null);
            taken.push((encoded(&field)?, at, cut, field));
        }
    }
    let fixed = size(&value)?;
    let Some(mut left) = EVENT_BYTES.checked_sub(fixed + taken.len() * MARK) else {
        bail!("event {seq} of {before} bytes keeps {fixed} bytes of ids and options, over the {EVENT_BYTES}-byte line");
    };
    taken.sort_by_key(|(n, ..)| *n);
    let count = taken.len();
    for (i, (n, at, cut, field)) in taken.into_iter().enumerate() {
        let budget = left / (count - i);
        let kept = if n <= budget { field } else { shrink(field, cut, budget)? };
        left -= n.min(budget);
        *value.pointer_mut(at).context("lost a cut field")? = kept;
    }
    let cut: Event = serde_json::from_value(value).context("decode a cut event")?;
    warn!(seq, before, after = size(&cut)?, kind, "event cut to fit a line");
    Ok(cut)
}

/// The field cut to `budget` encoded bytes plus at most MARK.
fn shrink(field: Value, cut: Cut, budget: usize) -> anyhow::Result<Value> {
    Ok(match (cut, field) {
        (Cut::Text, Value::String(s)) => {
            let (mut used, mut keep) = (2, 0);
            for (i, c) in s.char_indices() {
                used += escaped(c);
                if used > budget {
                    break;
                }
                keep = i + c.len_utf8();
            }
            Value::String(format!("{}…[cut {} bytes]", &s[..keep], s.len() - keep))
        }
        (Cut::List | Cut::Content, Value::Array(items)) => {
            let (total, mut used, mut kept, mut gone) = (items.len(), 2, Vec::new(), 0);
            for item in items {
                let n = encoded(&item)? + 1;
                if gone == 0 && used + n <= budget {
                    used += n;
                    kept.push(item);
                } else {
                    gone += n;
                }
            }
            if matches!(cut, Cut::Content) {
                let note = format!("[cut {} items, {gone} bytes]", total - kept.len());
                kept.push(json!({"type": "content", "content": {"type": "text", "text": note}}));
            }
            Value::Array(kept)
        }
        (_, field) => Value::String(format!("[cut {} bytes]", encoded(&field)?)),
    })
}

/// The bytes serde_json writes for one character inside a string.
fn escaped(c: char) -> usize {
    match c {
        '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
        c if (c as u32) < 0x20 => 6,
        c => c.len_utf8(),
    }
}

/// The encoded bytes of a line, its newline included.
fn size(value: &impl serde::Serialize) -> anyhow::Result<usize> {
    Ok(serde_json::to_vec(value).context("encode event")?.len() + 1)
}

fn encoded(value: &Value) -> anyhow::Result<usize> {
    Ok(serde_json::to_vec(value).context("encode a field")?.len())
}
