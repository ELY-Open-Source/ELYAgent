//! Writes a file the app makes piece by piece: beside its place under a name of its own, moved there once whole.
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

/// Refuses a read-only file at `path`.
fn writable(path: &Path) -> Result<(), String> {
    if fs::metadata(path).is_ok_and(|m| m.permissions().readonly()) {
        return Err(format!("{} is read-only", path.display()));
    }
    Ok(())
}

/// The unfinished file for `path`, new and empty, in the same folder, which only the user may read until it is done; refused over a read-only file.
pub fn begin(path: &Path) -> Result<PathBuf, String> {
    let name = path.file_name().ok_or_else(|| format!("{} names no file", path.display()))?.to_string_lossy();
    writable(path)?;
    let mut new = OpenOptions::new();
    new.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut new, 0o600);
    for n in 0..100 {
        let part = path.with_file_name(format!(".{name}.{}-{n}.part", std::process::id()));
        match new.open(&part) {
            Ok(_) => return Ok(part),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(format!("{}: {e}", path.display())),
        }
    }
    Err(format!("{}: too many unfinished files beside it", path.display()))
}

pub fn append(part: &Path, text: &str) -> Result<(), String> {
    let mut file = OpenOptions::new().append(true).open(part).map_err(|e| format!("{}: {e}", part.display()))?;
    file.write_all(text.as_bytes()).map_err(|e| format!("{}: {e}", part.display()))
}

/// Gives the file the permissions of the one at `path`, or those of any new file.
#[cfg(unix)]
fn open_up(part: &Path, path: &Path) -> std::io::Result<()> {
    let like = match fs::metadata(path) {
        Ok(there) => there.permissions(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let probe = part.with_extension("mode");
            let made = OpenOptions::new().write(true).create_new(true).open(&probe)?.metadata();
            fs::remove_file(&probe)?;
            made?.permissions()
        }
        Err(e) => return Err(e),
    };
    fs::set_permissions(part, like)
}

/// Moves the file to `path`, over one there unless it became read-only.
pub fn finish(part: &Path, path: &Path) -> Result<(), String> {
    let file = OpenOptions::new().append(true).open(part).map_err(|e| format!("{}: {e}", part.display()))?;
    file.sync_all().map_err(|e| format!("{}: {e}", part.display()))?;
    drop(file);
    writable(path)?;
    #[cfg(unix)]
    open_up(part, path).map_err(|e| format!("{}: {e}", part.display()))?;
    fs::rename(part, path).map_err(|e| format!("{}: {e}", path.display()))
}

/// Markdown as HTML with what is HTML in it as plain text; not as a tree, which this parser panics on for some lists.
fn html(text: &str) -> Result<String, String> {
    markdown::to_html_with_options(text, &markdown::Options::gfm()).map_err(|e| e.to_string())
}

/// Whether a heading written after `text` is one, not taken into code or HTML that `text` leaves open.
fn heads(text: &str) -> Result<bool, String> {
    let whole = html(&format!("{text}\n\n# end\n"))?;
    // It is the last block, before the footnotes; HTML of the text's own is escaped, so it cannot look like either.
    Ok(whole.split("<section").next().is_some_and(|body| body.trim_end().ends_with("<h1>end</h1>")))
}

/// `text` with a line that closes the code fence or HTML it leaves open, when it does: one such line is always enough, as a document has one block open at its end.
pub fn closed(text: &str) -> Result<String, String> {
    if heads(text)? {
        return Ok(text.to_owned());
    }
    // As long as the longest run of the mark in the text, so that it closes any.
    let fence = |mark: char| mark.to_string().repeat(text.split(|c| c != mark).map(str::len).max().unwrap_or(0).max(3));
    let ends = [">", "-->", "?>", "]]>", "</script>", "</pre>", "</style>", "</textarea>"].map(str::to_owned);
    for close in [fence('`'), fence('~')].into_iter().chain(ends) {
        let whole = format!("{text}\n{close}");
        if heads(&whole)? {
            return Ok(whole);
        }
    }
    Err("the end of a text's code or HTML was not found".into())
}

pub fn cancel(part: &Path) -> Result<(), String> {
    fs::remove_file(part).map_err(|e| format!("{}: {e}", part.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../../../.tmp/ely-app-export-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The text of the fifth level's headings.
    fn headings(text: &str) -> Vec<String> {
        html(text).unwrap().split("<h5>").skip(1).map(|h| h.split("</h5>").next().unwrap().to_owned()).collect()
    }

    /// Exhaustive over every text of up to three of these lines: the heading after it stays one, no line is lost, and only a text that takes the heading in gets a line more.
    #[test]
    fn a_heading_after_any_text_stays_one() {
        const LINES: [&str; 26] = [
            "", "a", "```", "```js", "````", "~~~", "    ```", "\t```", "\tx", "- a", "-", "- ```", "-\t```", "- - ```", "1.", "1. a", "2.", "10) ```", "  ```", "> ```", ">", "<!-- x", "-->", "<pre>", "* * *", "[^1]: ```",
        ];
        let (mut closes, mut all) = (0, String::new());
        let texts = LINES.iter().flat_map(|a| LINES.iter().flat_map(move |b| LINES.iter().map(move |c| format!("{a}\n{b}\n{c}"))));
        for text in LINES.iter().map(|l| (*l).to_owned()).chain(texts) {
            let whole = closed(&text).unwrap();
            let left = headings(&format!("{text}\n\n##### x\n")) == ["x"];
            assert_eq!(headings(&format!("{whole}\n\n##### x\n")), ["x"], "{text:?}");
            assert_eq!((whole == text, whole.starts_with(&text), whole.lines().count() <= text.lines().count() + 2), (left, true, true), "{text:?}");
            closes += usize::from(!left);
            all.push_str(&format!("##### {}\n\n{whole}\n\n", closes % 7));
            if all.len() > 4000 {
                let own = all.lines().filter(|l| l.starts_with("##### ")).count();
                assert_eq!(headings(&all).len(), own, "{all}");
                all.clear();
            }
        }
        assert!(closes > 1000, "{closes}");
    }

    /// A text that itself holds the heading it is tried with, as it is or in other spellings, still gets its code closed; one that leaves nothing open stays.
    #[test]
    fn a_text_with_the_tried_heading_in_it_is_closed_too() {
        for own in ["ely-end-of-text", "ely-end-of-textx", "ely-end-of-textxx", "&#101;ly-end-of-text", "ely\\-end-of-text", "end"] {
            for note in ["", "[^1]\n\n[^1]: note\n\n"] {
                let heading = format!("{note}# {own}");
                assert_eq!(closed(&heading).unwrap(), heading);
                let open = format!("{heading}\n\n~~~js\nlet a;");
                assert_eq!(closed(&open).unwrap(), format!("{open}\n~~~"), "{open:?}");
            }
        }
    }

    #[test]
    fn each_kind_of_html_left_open_is_closed_by_its_own_end() {
        for (text, end) in [("<!-- a", "-->"), ("<?a", "?>"), ("<!A b", ">"), ("<![CDATA[a", "]]>"), ("<script>\na > b", "</script>"), ("<pre>\n<!--\n-->", "</script>"), ("~~~~\n```\n~~~", "~~~~")] {
            assert_eq!(closed(text).unwrap(), format!("{text}\n{end}"));
        }
    }

    /// Set read-only while the export was written, the file there stays as it was.
    #[test]
    fn a_file_that_became_read_only_is_not_replaced() {
        let dir = folder("late");
        let path = dir.join("a.md");
        fs::write(&path, "old").unwrap();
        let part = begin(&path).unwrap();
        append(&part, "new").unwrap();
        let writable = fs::metadata(&path).unwrap().permissions();
        let mut locked = writable.clone();
        locked.set_readonly(true);
        fs::set_permissions(&path, locked).unwrap();
        let refused = finish(&part, &path);
        fs::set_permissions(&path, writable).unwrap();
        assert!(refused.unwrap_err().ends_with("is read-only"));
        cancel(&part).unwrap();
        assert_eq!((fs::read_dir(&dir).unwrap().count(), fs::read_to_string(&path).unwrap().as_str()), (1, "old"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_read_only_file_is_refused_before_anything_is_written() {
        let dir = folder("read-only");
        let path = dir.join("a.md");
        fs::write(&path, "old").unwrap();
        let writable = fs::metadata(&path).unwrap().permissions();
        let mut locked = writable.clone();
        locked.set_readonly(true);
        fs::set_permissions(&path, locked).unwrap();
        assert!(begin(&path).unwrap_err().ends_with("is read-only"));
        assert_eq!((fs::read_dir(&dir).unwrap().count(), fs::read_to_string(&path).unwrap().as_str()), (1, "old"));
        fs::set_permissions(&path, writable).unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Only the user reads an unfinished file; a finished one has the permissions of the file it replaces, or of any new one.
    #[cfg(unix)]
    #[test]
    fn a_finished_file_keeps_the_permissions_of_the_one_it_replaces() {
        use std::os::unix::fs::PermissionsExt;
        let dir = folder("mode");
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let plain = dir.join("plain");
        fs::write(&plain, "").unwrap();
        for there in [Some(0o600), Some(0o640), Some(0o666), None] {
            let path = dir.join("a.md");
            if let Some(m) = there {
                fs::write(&path, "old").unwrap();
                fs::set_permissions(&path, fs::Permissions::from_mode(m)).unwrap();
            }
            let part = begin(&path).unwrap();
            append(&part, "new").unwrap();
            assert_eq!(mode(&part), 0o600);
            finish(&part, &path).unwrap();
            assert_eq!((mode(&path), fs::read_dir(&dir).unwrap().count()), (there.unwrap_or(mode(&plain)), 2), "{there:?}");
            fs::remove_file(&path).unwrap();
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_is_whole_at_its_place_or_not_there() {
        let dir = folder("whole");
        let path = dir.join("a b.md");
        let names = || fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect::<Vec<_>>();
        fs::write(&path, "old").unwrap();
        let (one, two) = (begin(&path).unwrap(), begin(&path).unwrap());
        append(&one, "你好\n").unwrap();
        append(&one, "end").unwrap();
        append(&two, "x").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "old");
        cancel(&two).unwrap();
        finish(&one, &path).unwrap();
        assert_eq!((fs::read_to_string(&path).unwrap().as_str(), names()), ("你好\nend", vec!["a b.md".to_owned()]));
        assert!(begin(&dir.join("none").join("a.md")).is_err() && append(&one, "x").is_err() && finish(&one, &path).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }
}
