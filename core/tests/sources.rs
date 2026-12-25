//! Rules the frontend's sources keep, read from here because its own tests cannot read files.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

fn app() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../app/src")
}

fn word(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_' || c == b'$'
}

/// The end of the string, template or comment that starts at `i`, or `i` when none does.
fn past_literal(s: &[u8], i: usize) -> usize {
    let until = |end: &[u8]| s[i + 2..].windows(end.len()).position(|w| w == end).map_or(s.len(), |n| i + 2 + n + end.len());
    match s[i] {
        b'/' if s[i..].starts_with(b"//") => until(b"\n"),
        b'/' if s[i..].starts_with(b"/*") => until(b"*/"),
        quote @ (b'"' | b'\'' | b'`') => {
            let mut at = i + 1;
            while at < s.len() && s[at] != quote {
                at = match s[at] {
                    b'\\' => at + 2,
                    b'$' if quote == b'`' && s.get(at + 1) == Some(&b'{') => past_group(s, at + 1),
                    _ => at + 1,
                };
            }
            at + 1
        }
        _ => i,
    }
}

/// The end of the bracketed group that opens at `i`.
fn past_group(s: &[u8], i: usize) -> usize {
    let (mut at, mut depth) = (i, 0);
    while at < s.len() {
        let after = past_literal(s, at);
        if after > at {
            at = after;
            continue;
        }
        match s[at] {
            b'{' | b'(' | b'[' => depth += 1,
            b'}' | b')' | b']' => depth -= 1,
            _ => {}
        }
        at += 1;
        if depth == 0 {
            break;
        }
    }
    at
}

/// An opening tag: its component, its line, and its attributes with their values' source.
struct Tag {
    name: String,
    line: usize,
    attrs: Vec<(String, String)>,
}

impl Tag {
    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }
}

/// Every opening tag of a component in `source`, those inside another's attributes too.
fn tags(source: &str) -> Vec<Tag> {
    let s = source.as_bytes();
    let mut out = Vec::new();
    for start in 0..s.len() {
        let opens = s[start] == b'<' && s.get(start + 1).is_some_and(u8::is_ascii_uppercase);
        if !opens || (start > 0 && word(s[start - 1])) {
            continue;
        }
        let mut at = start + 1;
        while at < s.len() && (word(s[at]) || s[at] == b'.') {
            at += 1;
        }
        let mut tag = Tag { name: source[start + 1..at].to_owned(), line: source[..start].matches('\n').count() + 1, attrs: Vec::new() };
        while at < s.len() && s[at] != b'>' {
            if word(s[at]) {
                let from = at;
                while at < s.len() && (word(s[at]) || s[at] == b'-') {
                    at += 1;
                }
                let name = source[from..at].to_owned();
                let value = at + 1;
                if s.get(at) == Some(&b'=') {
                    at = if s[value] == b'{' { past_group(s, value) } else { past_literal(s, value) };
                    assert!(at > value, "line {}: an attribute this scan cannot read", tag.line);
                }
                tag.attrs.push((name, source[value.min(at)..at].to_owned()));
            } else {
                at = if s[at] == b'{' { past_group(s, at) } else { past_literal(s, at).max(at + 1) };
            }
        }
        out.push(tag);
    }
    out
}

/// The identifiers in `code`, in order.
fn names(code: &str) -> impl Iterator<Item = &str> {
    code.split(|c: char| !c.is_ascii() || !word(c as u8)).filter(|w| !w.is_empty())
}

/// What each `opacity` of a style is set to.
fn opacities(style: &str) -> Vec<&str> {
    let s = style.as_bytes();
    let mut out = Vec::new();
    for (i, _) in style.match_indices("opacity") {
        let name = i + "opacity".len();
        let quoted = usize::from(matches!(s.get(name), Some(b'"' | b'\'')));
        let end = name + quoted + s[name + quoted..].iter().take_while(|c| c.is_ascii_whitespace()).count();
        let key = !word(s[i - 1]) && s.get(end) == Some(&b':');
        if key {
            let mut at = end + 1;
            while at < s.len() && !matches!(s[at], b',' | b'}') {
                at = if matches!(s[at], b'(' | b'[' | b'{') { past_group(s, at) } else { past_literal(s, at).max(at + 1) };
            }
            out.push(&style[end + 1..at]);
        }
    }
    out
}

/// The names `source` gives animated values: made here, typed so, or worked out from one.
fn animated(source: &str) -> HashSet<&str> {
    let mut out = HashSet::new();
    for line in source.lines() {
        if let Some((left, right)) = line.split_once(" = ")
            && (right.contains("createAnimatedValue(") || (right.contains(".interpolate(") && !left.contains(':')))
        {
            out.extend(names(left).last());
        }
        for (i, _) in line.match_indices(": ").filter(|(i, _)| line[i + 2..].split([',', ';', ')']).next().is_some_and(|t| t.contains("AnimatedValue") || t.contains("AnimatedNode")) || line[i + 2..].starts_with("() => Animated")) {
            out.extend(names(&line[..i]).last());
        }
    }
    out
}

fn sources() -> Vec<(String, String)> {
    let (mut dirs, mut out) = (vec![app()], Vec::new());
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if path.is_dir() && !name.starts_with('.') {
                dirs.push(path);
            } else if name.ends_with(".tsx") && !name.contains(".test.") && !name.contains(".fixture.") {
                let shown = path.strip_prefix(app()).unwrap().to_string_lossy().replace('\\', "/");
                out.push((shown, fs::read_to_string(&path).unwrap()));
            }
        }
    }
    out.sort();
    out
}

/// B187, B571: in the app's `.tsx` files, tests and fixtures aside, no tag whose `activeStyle` names `opacity` or `press` sets `opacity` in the braces of its own `style` to a name that file gives an animated value. A style kept in a constant or an animated value under a name from another file is not seen.
#[test]
fn no_view_takes_both_a_pressed_and_an_animated_opacity() {
    let (mut found, mut pressed) = (Vec::new(), 0);
    for (file, source) in sources() {
        let animated = animated(&source);
        for tag in tags(&source) {
            let Some(active) = tag.attr("activeStyle").filter(|a| names(a).any(|n| n == "opacity" || n == "press")) else { continue };
            pressed += 1;
            for value in tag.attr("style").map(opacities).unwrap_or_default() {
                if names(value).any(|n| animated.contains(n)) {
                    found.push(format!("{file}:{} <{}> presses with {active} and shows {value}", tag.line, tag.name));
                }
            }
        }
    }
    assert!(pressed > 30, "the scan sees only {pressed} pressed opacities");
    assert_eq!(opacities("{{ opacity: a, b: { opacity : c }, \"opacity\": d, opacityOf: e }}"), [" a", " c ", " d"]);
    assert!(found.is_empty(), "{found:#?}");
}

/// B145: in WorkerStrip, Settings, SessionTree, Picker, FolderPicker and MobileOnboarding every `Scroll` and `List` tag is written with `keyboardShouldPersistTaps="handled"`, but the first of MobileOnboarding.
#[test]
fn lists_take_the_first_tap_while_the_keyboard_is_open() {
    let files = ["mobile/WorkerStrip.tsx", "settings/Settings.tsx", "tree/SessionTree.tsx", "composer/Picker.tsx", "session/FolderPicker.tsx", "mobile/MobileOnboarding.tsx"];
    let mut without = Vec::new();
    for file in files {
        let source = fs::read_to_string(app().join(file)).unwrap();
        let lists: Vec<Tag> = tags(&source).into_iter().filter(|t| t.name == "Scroll" || t.name == "List").collect();
        assert!(!lists.is_empty(), "{file} has no list this scan sees");
        without.extend(lists.iter().enumerate().filter(|(_, t)| t.attr("keyboardShouldPersistTaps") != Some("\"handled\"")).map(|(n, _)| (file, n)));
    }
    // That list chooses the method: it has no field, so no keyboard is open over it.
    assert_eq!(without, [("mobile/MobileOnboarding.tsx", 0)]);
}

/// B764: on macOS the system rewrites what is typed into an NSH input that leaves its corrections on.
#[test]
fn every_text_input_turns_off_the_systems_corrections_on_desktop() {
    let (mut own, mut others) = (0, Vec::new());
    for (file, source) in sources() {
        if file == "ui/Input.tsx" {
            own = source.matches("<Plain {...props} autoCorrect={!platform.desktop && props.autoCapitalize !== \"none\"} />").count();
            continue;
        }
        let base = source.lines().any(|l| l.contains("from \"nsh/base\"") && names(l).any(|n| n == "Input"));
        if base || names(&source).any(|n| n == "autoCorrect") {
            others.push(file);
        }
    }
    let kit = fs::read_to_string(app().join("ui/kit.ts")).unwrap();
    assert!(kit.contains("export { Input } from \"./Input\";"), "{kit}");
    assert_eq!((own, others), (1, Vec::<String>::new()));
}

/// `source` with its comments blanked, at the same length.
fn uncommented(source: &str) -> String {
    let mut out = source.as_bytes().to_vec();
    let mut at = 0;
    while at < out.len() {
        let after = past_literal(source.as_bytes(), at);
        if after > at && out[at] == b'/' {
            out[at..after].iter_mut().filter(|c| **c != b'\n').for_each(|c| *c = b' ');
        }
        at = after.max(at + 1);
    }
    String::from_utf8(out).unwrap()
}

/// The end of the type arguments that open at `i`, where an arrow closes nothing.
fn past_types(s: &[u8], i: usize) -> usize {
    let mut at = i + 1;
    while at < s.len() && s[at] != b'>' {
        at = match s[at] {
            b'(' | b'{' | b'[' => past_group(s, at),
            b'<' => past_types(s, at),
            b'=' if s.get(at + 1) == Some(&b'>') => at + 2,
            _ => past_literal(s, at).max(at + 1),
        };
    }
    at + 1
}

/// The members, set apart by `;`, `,` or a new line, of the object type that opens at `open` whose type is an element, and whether it takes a call to get it.
fn elements(source: &str, open: usize) -> Vec<(&str, bool)> {
    let s = source.as_bytes();
    let (mut at, mut from, mut out) = (open + 1, open + 1, Vec::new());
    let end = past_group(s, open);
    while at < end {
        if !matches!(s[at], b';' | b',' | b'\n') && at + 1 < end {
            at = match s[at] {
                b'(' | b'{' | b'[' => past_group(s, at),
                b'<' => past_types(s, at),
                _ => past_literal(s, at).max(at + 1),
            };
            continue;
        }
        if let Some((name, kind)) = source[from..at].split_once(':') {
            let bare = kind.trim().trim_start_matches('(').trim_end_matches(" | null").trim_end_matches(')');
            let made = kind.trim().starts_with('(') && bare.rsplit("=> ").next().is_some_and(|r| r == "JSX.Element") && bare.contains("=>");
            if made || bare == "JSX.Element" {
                out.push((name.trim().trim_end_matches('?').trim_end(), made));
            }
        }
        at += 1;
        from = at;
    }
    out
}

/// Each function that takes `props`: the source of its body, and the element members of the type of `props`.
fn components(source: &str) -> Vec<(&str, Vec<(&str, bool)>)> {
    let s = source.as_bytes();
    let mut out = Vec::new();
    for (i, _) in source.match_indices("(props: ") {
        let kind = i + "(props: ".len();
        let open = if s[kind] == b'{' {
            Some(kind)
        } else {
            let name = names(&source[kind..]).next().unwrap();
            [format!("interface {name} {{"), format!("type {name} = {{")].iter().find_map(|d| source.find(d.as_str()).map(|at| at + d.len() - 1))
        };
        let Some(body) = s[past_group(s, i)..].iter().position(|c| *c == b'{').map(|n| past_group(s, i) + n) else { continue };
        if let Some(open) = open {
            out.push((&source[body..past_group(s, body)], elements(source, open)));
        }
    }
    out
}

/// Where `code` reads `props.<name>`, or calls it when `call`, as `()`, `?.()` or `!()` with any space between.
fn reads(code: &str, name: &str, call: bool) -> Vec<usize> {
    let key = format!("props.{name}");
    let ends = |at: usize| {
        let rest = &code[at + key.len()..];
        let next = rest.trim_start();
        let next = next.strip_prefix("?.").or_else(|| next.strip_prefix('!')).unwrap_or(next);
        !rest.bytes().next().is_some_and(word) && (!call || next.trim_start().starts_with('('))
    };
    code.match_indices(&key).map(|(at, _)| at).filter(|at| ends(*at)).collect()
}

/// The two results of each `? :` in `code`, those inside brackets too: where the first starts, where the second does and where it ends.
fn choices(code: &str) -> Vec<[usize; 3]> {
    let s = code.as_bytes();
    let (mut out, mut at) = (Vec::new(), 0);
    while at < s.len() {
        let after = past_literal(s, at);
        if after > at {
            at = after;
            continue;
        }
        let two = &s[at..(at + 2).min(s.len())];
        if s[at] != b'?' || matches!(two, b"??" | b"?." | b"?:") {
            at += if two == b"??" { 2 } else { 1 };
            continue;
        }
        let (mut end, mut inner, mut other) = (at + 1, 0, None);
        while end < s.len() && !matches!(s[end], b')' | b'}' | b']' | b';' | b',') {
            match s[end] {
                b'?' if !matches!(s.get(end + 1), Some(b'?' | b'.' | b':')) && s[end - 1] != b'?' => inner += 1,
                b':' if inner > 0 => inner -= 1,
                b':' if other.is_none() => other = Some(end + 1),
                _ => {}
            }
            end = if matches!(s[end], b'(' | b'{' | b'[') { past_group(s, end) } else { past_literal(s, end).max(end + 1) };
        }
        if let Some(other) = other {
            out.push([at + 1, other, end]);
        }
        at += 1;
    }
    out
}

/// What reads an element prop more than once in `source`, and how many such props it has.
fn made_twice(source: &str) -> (Vec<String>, usize) {
    let source = uncommented(source);
    let (mut found, mut seen) = (Vec::new(), 0);
    for (body, props) in components(&source) {
        seen += props.len();
        for (name, made) in props {
            let at = reads(body, name, made);
            let choices = choices(body);
            // Only one of the two results of a choice is ever made.
            let apart = |a: usize, b: usize| choices.iter().any(|[one, other, end]| (*one..*other).contains(&a) && (*other..*end).contains(&b));
            if at.iter().enumerate().any(|(i, a)| at[i + 1..].iter().any(|b| !apart(*a, *b))) {
                found.push(format!("props.{name} makes its element {} times", at.len()));
            }
        }
    }
    (found, seen)
}

/// B693: each read of an element prop makes the element anew, so in the app's `.tsx` files, tests and fixtures aside, a component reads one once, and calls one that makes it once too, but for the two results of a `? :`. Seen are functions that take `(props: ...)` with a type written there or as an `interface` or `type` of the same file, its members set apart by `;`, `,` or new lines, members typed `JSX.Element`, with `| null` or not, or a function that gives one, and reads written `props.name`. Not seen are unpacked props, other names for them, members a type takes from another, and whether `if`, `&&` or an early return keeps two reads apart, which count as two.
#[test]
fn no_component_makes_an_element_prop_twice() {
    let parts = |types: &str, body: &str| made_twice(&format!("interface P {{\n  a?: string;\n  {types};\n}}\nfunction C(props: P) {{\n  return {body};\n}}\n")).0.len();
    for (types, body, wrong) in [
        ("git?: JSX.Element", "<A>{props.git ? <B>{props.git}</B> : null}</A>", 1),
        ("git: JSX.Element | null", "<A>{props.git}{/* props.git */ props.gits}</A>", 0),
        ("git?: () => JSX.Element | null", "<A>{props.git?.() ? <B>{props.git()}</B> : null}</A>", 1),
        ("git: (m: () => boolean) => JSX.Element", "<A>{x && props.git(m) && <B>{props.git(m)}</B>}</A>", 1),
        ("git?: () => JSX.Element", "<A>{props.git ? <B>{props.git()}</B> : null}</A>", 0),
        ("git: () => JSX.Element", "<A>{wide() ? props.git() : <B>{props.git()}</B>}</A>", 0),
        ("git: () => JSX.Element", "<A>{wide() ? x ? props.git() : null : x ? null : props.git()}</A>", 0),
        ("git: () => JSX.Element", "<A>{props.git()}{props.git()}</A>", 1),
        ("git : () => JSX.Element", "<A>{props.git()}{wide() ? null : props.git()}</A>", 1),
        ("git ?: JSX.Element", "<A>{props.git}{props.git}</A>", 1),
        ("git: JSX.Element", "<A>{wide() ? props.git : <B>{props.git}</B>}</A>", 0),
        ("git: JSX.Element", "<A>{wide() ? props.git : null}{props.git}</A>", 1),
        ("git: () => JSX.Element", "<A>{props.git ()}{props.git ()}</A>", 1),
        ("git?: () => JSX.Element", "<A>{props.git ?. ()}{props.git! ()}</A>", 1),
        ("git?: () => JSX.Element", "<A>{props.git !== x ? (props.git ()) : null}</A>", 0),
        ("title: string, git: JSX.Element, open: boolean", "<A>{props.git}{props.git}</A>", 1),
        ("m: Map<string, () => void>, git: () => JSX.Element, n: string", "<A>{props.git()}{props.git()}</A>", 1),
        ("m: Map<string, { git: JSX.Element, a: string }>, f: (b: string, git: JSX.Element) => void", "<A>{props.git}{props.git}</A>", 0),
    ] {
        assert_eq!(parts(types, body), wrong, "{types}: {body}");
    }
    for kind in ["function C(props: { git: JSX.Element, title: string })", "type P = { git: JSX.Element, title: string };\nfunction C(props: P)"] {
        assert_eq!(made_twice(&format!("{kind} {{\n  return <A>{{props.git}}{{props.git}}</A>;\n}}\n")).0.len(), 1, "{kind}");
    }
    let (mut found, mut seen) = (Vec::new(), 0);
    for (file, source) in sources() {
        let (twice, props) = made_twice(&source);
        seen += props;
        found.extend(twice.into_iter().map(|t| format!("{file}: {t}")));
    }
    assert!(seen > 30, "the scan sees only {seen} element props");
    assert!(found.is_empty(), "{found:#?}");
}
