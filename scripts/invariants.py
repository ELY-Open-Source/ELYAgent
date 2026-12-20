"""Checks docs/invariants.md against PRD acceptance 56: bugs, invariants, conclusions, tests and suspected violations."""

import re
import subprocess
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOC = ROOT / "docs" / "invariants.md"
CONCLUSIONS = ("已证明", "反例已修", "未证明")
STRINGS = {
    "rs": re.compile(r'b?r(#*)"[\s\S]*?"\1|b?"(?:\\[\s\S]|[^"\\])*"|b?\'(?:\\.|[^\'\\\n])\''),
    "go": re.compile(r'`[^`]*`|"(?:\\.|[^"\\\n])*"|\'(?:\\.|[^\'\\\n])+\''),
    "ts": re.compile(r'"(?:\\[\s\S]|[^"\\\n])*"|\'(?:\\[\s\S]|[^\'\\\n])*\'|`(?:\\[\s\S]|[^`\\])*`'),
}
NEXT = re.compile(r"/[/*]|[\"'`]|\b[br]")
SKIPPED = re.compile(r"(?<![\w.$])(?:describe|test|it)\.(?:skip|todo)\s*\(")
TITLE = re.compile(r"(?<![\w.$])(?:test|it)\s*\(\s*«(\d+)»")


def cells(line):
    return [c.strip().replace("\\|", "|") for c in re.split(r"(?<!\\)\|", line.strip())[1:-1]]


def table(text, heading):
    match = re.search(r"^## " + heading + r"（(\d+)）$", text, re.M)
    if not match:
        sys.exit(f"docs/invariants.md has no section ## {heading}（n）")
    rows = []
    for line in text[match.end():].splitlines():
        if line.startswith("## "):
            break
        if line.startswith("| ") and not line.startswith("| 编号") and not line.startswith("| ---"):
            rows.append(cells(line))
    return int(match.group(1)), rows


def scan(text, kind):
    """Code with comments blanked and each string literal replaced by «n», and the literals; Rust block comments nest."""
    code, literals, start, i = [], [], 0, 0
    while m := NEXT.search(text, i):
        i = m.start()
        if text.startswith("//", i):
            end, blank = text.find("\n", i), " "
            end = len(text) if end < 0 else end
        elif text.startswith("/*", i):
            depth, end, blank = 1, i + 2, " "
            while end < len(text) and depth:
                opens, closes = kind == "rs" and text.startswith("/*", end), text.startswith("*/", end)
                depth += 1 if opens else -1 if closes else 0
                end += 2 if opens or closes else 1
        else:
            literal = None if i and (text[i - 1].isalnum() or text[i - 1] == "_") else STRINGS[kind].match(text, i)
            if not literal:
                i += 1
                continue
            end, blank = literal.end(), f"«{len(literals)}»"
            literals.append(literal.group())
        code.append(text[start:i] + blank)
        start = i = end
    code.append(text[start:])
    return "".join(code), literals


def unskipped(code):
    for m in reversed(list(SKIPPED.finditer(code))):
        depth, end = 0, len(code)
        for i in range(m.end() - 1, len(code)):
            depth += {"(": 1, ")": -1}.get(code[i], 0)
            if depth == 0:
                end = i + 1
                break
        code = code[:m.start()] + " " * (end - m.start()) + code[end:]
    return code


def test_found(ref, files, scanned):
    path, _, name = ref.partition("::")
    if not name or path not in files or not (ROOT / path).is_file():
        return f"{ref}: not a file in the repo, or no name"
    kind = next((k for k, end in (("ts", r"\.test\.(?:ts|tsx|mjs)"), ("go", r"_test\.go"), ("rs", r"\.rs")) if re.search(end + "$", path)), None)
    if kind is None:
        return f"{ref}: not a .rs, _test.go or .test.ts/.tsx/.mjs file"
    if path not in scanned:
        scanned[path] = scan((ROOT / path).read_text(encoding="utf-8"), kind)
    code, literals = scanned[path]
    if kind == "rs":
        fns = re.finditer(r"((?:#\[[^\]]*\]\s*)+)(?:pub\s+)?(?:async\s+)?fn\s+" + re.escape(name) + r"\s*\(", code)
        hits = sum(1 for m in fns if re.search(r"#\[(?:tokio::)?test\b", m.group(1)) and "#[ignore" not in m.group(1))
    elif kind == "go":
        funcs = re.finditer(r"\bfunc\s+" + re.escape(name) + r"\s*\(\s*(\w+)\s+\*testing\.T\s*\)\s*\{(\s*\1\.Skip(?:Now|f)?\s*\()?", code)
        hits = sum(1 for m in funcs if name.startswith("Test") and not name[4:5].islower() and not m.group(2))
    else:
        hits = sum(1 for m in TITLE.finditer(unskipped(code)) if literals[int(m.group(1))][1:-1].startswith(name))
    return None if hits == 1 else f"{ref}: matches {hits} unskipped test declarations, want 1"


def main():
    text = DOC.read_text(encoding="utf-8")
    tasks = set(re.findall(r"^- \[[ x!]\] (T\d+[a-z]?)\b", "\n".join((ROOT / f).read_text(encoding="utf-8") for f in ("TASKS.md", "docs/tasks-history.md")), re.M))
    errors = []
    sections = {}
    for heading, width in (("不变量", 7), ("修过的 bug", 6), ("疑似违反", 7)):
        count, rows = table(text, heading)
        errors += [f"{heading}: row {r[0] if r else '?'} has {len(r)} cells, want {width}" for r in rows if len(r) != width]
        if count != len(rows):
            errors.append(f"{heading}: heading says {count}, table has {len(rows)} rows")
        dupes = [k for k, n in Counter(r[0] for r in rows).items() if n > 1]
        errors += [f"{heading}: {k} appears more than once" for k in dupes]
        sections[heading] = [r for r in rows if len(r) == width]
    invariants = {r[0]: r for r in sections["不变量"]}
    violations = {r[0]: r for r in sections["疑似违反"]}
    bugs_of = Counter()
    for bug in sections["修过的 bug"]:
        if not re.fullmatch(r"I\d\d", bug[4]) or bug[4] not in invariants:
            errors.append(f"{bug[0]}: invariant {bug[4]!r} is not exactly one listed invariant")
        bugs_of[bug[4]] += 1
    listed = subprocess.run(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd=ROOT, capture_output=True, check=True)
    files, scanned = set(listed.stdout.decode("utf-8").split("\0")) - {""}, {}
    for iid, row in invariants.items():
        conclusion, tests = row[6], row[5]
        kind = re.match(r"(" + "|".join(CONCLUSIONS) + r")：\S", conclusion)
        if not kind or len(re.findall("|".join(CONCLUSIONS), conclusion)) != 1:
            errors.append(f"{iid}: conclusion must be exactly one of {'|'.join(CONCLUSIONS)}, read <conclusion>：<reason>")
        named = re.findall(r"V\d+", conclusion)
        errors += [f"{iid}: conclusion names {v}, which is not a suspected violation of {iid}" for v in named if violations.get(v, [None, None])[1] != iid]
        if kind and kind.group(1) == "反例已修" and not named:
            errors.append(f"{iid}: 反例已修 names no V##")
        refs = [t.strip().strip("`") for t in tests.split("<br>") if t.strip() not in ("", "—")]
        if not refs:
            errors.append(f"{iid}: no test")
        errors += [f"{iid}: {e}" for e in (test_found(r, files, scanned) for r in refs) if e]
    for vid, row in violations.items():
        if row[1] not in invariants:
            errors.append(f"{vid}: invariant {row[1]} is not listed")
        if row[6] not in tasks:
            errors.append(f"{vid}: task {row[6]} is not in TASKS.md or docs/tasks-history.md")
    by_conclusion = Counter(next((c for c in CONCLUSIONS if r[6].startswith(c)), "?") for r in invariants.values())
    print(f"{len(sections['修过的 bug'])} bugs, {len(invariants)} invariants ({len(invariants) - len(bugs_of)} implicit), {len(violations)} suspected violations")
    print("conclusions: " + ", ".join(f"{k} {n}" for k, n in sorted(by_conclusion.items())))
    for e in errors:
        print("error: " + e)
    print(f"{len(errors)} errors")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
