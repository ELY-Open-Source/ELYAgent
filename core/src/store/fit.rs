use anyhow::{Context, bail};
use serde_json::{Value, json};
use tracing::warn;

use super::Event;

/// Most bytes one event line, its newline included, may take, so any event fits a page and a frame.
pub const EVENT_BYTES: usize = 1 << 20;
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
        "tool" => &[("/title", Cut::Text), ("/input", Cut::Free), ("/output", Cut::Free), ("/content", Cut::Content), ("/terminal", Cut::Text)],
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
    cut(&event, before)?.with_context(|| format!("event {} of {before} bytes keeps over {EVENT_BYTES} bytes of ids and options when every display field is cut", event.seq))
}

/// `fit` for a row read back: one written before the limit whose ids and options alone exceed a line comes whole while its line fits `room`.
pub(crate) fn fit_read(event: Event, room: usize) -> anyhow::Result<Event> {
    let before = size(&event)?;
    if before <= EVENT_BYTES {
        return Ok(event);
    }
    match cut(&event, before)? {
        Some(cut) => Ok(cut),
        None if before <= room => {
            warn!(seq = event.seq, before, room, "event read whole: its ids and options alone exceed a line");
            Ok(event)
        }
        None => bail!("event {} of {before} bytes keeps over {EVENT_BYTES} bytes of ids and options and exceeds the {room}-byte page", event.seq),
    }
}

/// The event with its display fields cut to fit EVENT_BYTES; None when it does not fit with every one of them at its shortest cut.
fn cut(event: &Event, before: usize) -> anyhow::Result<Option<Event>> {
    let seq = event.seq;
    let mut value = serde_json::to_value(event).context("encode event")?;
    let kind = value["type"].as_str().unwrap_or_default().to_owned();
    let mut taken = Vec::new();
    for &(at, cut) in fields(&kind) {
        if let Some(slot) = value.pointer_mut(at) {
            let field = std::mem::replace(slot, Value::Null);
            let (n, least) = (encoded(&field)?, encoded(&shrink(field.clone(), cut, 0)?)?);
            taken.push((n, n.min(least), at, cut, field));
        }
    }
    let Some(mut left) = (EVENT_BYTES + 4 * taken.len()).checked_sub(size(&value)?) else {
        return Ok(None);
    };
    let mut rest: usize = taken.iter().map(|t| t.1).sum();
    if rest > left {
        return Ok(None);
    }
    taken.sort_by_key(|t| t.0);
    let count = taken.len();
    for (i, (n, least, at, cut, field)) in taken.into_iter().enumerate() {
        rest -= least;
        let cap = left - rest;
        let budget = cap.min((left / (count - i)).max(least));
        let kept = if n <= budget { field } else { shrink(field, cut, 2 + budget - least)? };
        let used = encoded(&kept)?;
        anyhow::ensure!(used <= cap, "event {seq}: a cut field took {used} bytes over its {cap}-byte cap");
        left -= used;
        *value.pointer_mut(at).context("lost a cut field")? = kept;
    }
    let cut: Event = serde_json::from_value(value).context("decode a cut event")?;
    warn!(seq, before, after = size(&cut)?, kind, "event cut to fit a line");
    Ok(Some(cut))
}

/// The field cut to `budget` encoded bytes plus its marker or note, whose length only shrinks as the budget grows.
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
