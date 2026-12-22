import { expect, test } from "nsh/test";
import type { FileEntry } from "../protocol/FileEntry";
import {
  mergeFolder,
  buildVisibleTree,
  classifyFilesError,
  flattenDiffRows,
  parseUnifiedDiff,
  splitFileLines,
} from "./files";

test("classifyFilesError maps every Core file error kind, distinguishes diff too_large, and preserves raw detail", () => {
  expect(classifyFilesError("file_not_found", "missing")).toEqual({ key: "files.error.not_found", raw: null });
  expect(classifyFilesError("outside_dir", "../secret is outside")).toEqual({ key: "files.error.outside_dir", raw: null });
  expect(classifyFilesError("not_file", "src")).toEqual({ key: "files.error.not_file", raw: null });
  expect(classifyFilesError("too_large", "2000000", "read")).toEqual({ key: "files.error.too_large", raw: null });
  expect(classifyFilesError("control_chars", "a.log escapes to 5529602 bytes of JSON; the limit is 4193280", "read")).toEqual({ key: "files.error.control_chars", raw: null });
  expect(classifyFilesError("too_large", "9000000", "diff")).toEqual({ key: "files.error.diff_too_large", raw: null });
  expect(classifyFilesError("too_large", "11000000", "tree")).toEqual({ key: "files.error.tree_too_large", raw: null });
  expect(classifyFilesError("not_text", "bin")).toEqual({ key: "files.error.not_text", raw: null });
  expect(classifyFilesError("no_git", "not a repo")).toEqual({ key: "files.error.no_git", raw: null });
  expect(classifyFilesError("git", "fatal: bad revision")).toEqual({ key: "files.error.failed", raw: "fatal: bad revision" });
});

test("buildVisibleTree pins changed files first without duplicating changed root files and expands folders on demand", () => {
  const entries: FileEntry[] = [
    { path: "README.md", dir: false, changed: true },
    { path: "src/auth.rs", dir: false, changed: true },
    { path: "Cargo.toml", dir: false, changed: false },
    { path: "src", dir: true, changed: false },
    { path: "src/main.rs", dir: false, changed: false },
  ];

  const collapsed = buildVisibleTree(entries, new Set());
  expect(collapsed.map((r) => ({ key: r.key, label: r.label, dir: r.dir, changed: r.changed, depth: r.depth }))).toEqual([
    { key: "c:README.md", label: "README.md", dir: false, changed: true, depth: 0 },
    { key: "c:src/auth.rs", label: "src/auth.rs", dir: false, changed: true, depth: 0 },
    { key: "t:src", label: "src", dir: true, changed: false, depth: 0 },
    { key: "t:Cargo.toml", label: "Cargo.toml", dir: false, changed: false, depth: 0 },
  ]);

  const open = buildVisibleTree(entries, new Set(["src"]));
  expect(open.map((r) => ({ key: r.key, label: r.label, depth: r.depth }))).toEqual([
    { key: "c:README.md", label: "README.md", depth: 0 },
    { key: "c:src/auth.rs", label: "src/auth.rs", depth: 0 },
    { key: "t:src", label: "src", depth: 0 },
    { key: "t:src/auth.rs", label: "auth.rs", depth: 1 },
    { key: "t:src/main.rs", label: "main.rs", depth: 1 },
    { key: "t:Cargo.toml", label: "Cargo.toml", depth: 0 },
  ]);
});

test("T191: every level lists folders, dot folders, files, then dot files, whatever order Core gave and folders arrived in", () => {
  const file = (path: string, changed = false): FileEntry => ({ path, dir: false, changed });
  const dir = (path: string): FileEntry => ({ path, dir: true, changed: false });
  const root = [file(".env"), dir(".agents"), file("a.txt"), dir(".bun"), dir("src"), dir("docs"), file(".github/ci.yml", true)];
  const entries = mergeFolder(root, "src", [file("src/.keep"), dir("src/.cache"), file("src/main.rs"), dir("src/lib")]);
  const rows = buildVisibleTree(entries, new Set(["src"]));
  expect(rows.map((r) => r.path)).toEqual([
    ".github/ci.yml", "docs", "src", "src/lib", "src/.cache", "src/main.rs", "src/.keep", ".agents", ".bun", ".github", "a.txt", ".env",
  ]);
  expect(rows.filter((r) => r.hidden).map((r) => r.path)).toEqual(["src/.cache", "src/.keep", ".agents", ".bun", ".github", ".env"]);
  expect(buildVisibleTree([file(".env", true), file("a.txt", true)], new Set()).map((r) => [r.key, r.hidden])).toEqual([["c:.env", true], ["c:a.txt", false]]);
});

test("mergeFolder replaces what was known of a folder and keeps changed files the root listed in it", () => {
  const root: FileEntry[] = [
    { path: "out/tracked.txt", dir: false, changed: true },
    { path: "src/new.rs", dir: false, changed: true },
    { path: "src", dir: true, changed: false },
    { path: "out", dir: true, changed: false },
  ];
  const src = mergeFolder(root, "src", [
    { path: "src/new.rs", dir: false, changed: true },
    { path: "src/lib", dir: true, changed: false },
  ]);
  expect(src.map((e) => e.path)).toEqual(["out/tracked.txt", "src", "out", "src/new.rs", "src/lib"]);
  const out = mergeFolder(src, "out", []);
  expect(out.map((e) => e.path)).toContain("out/tracked.txt");
  const again = mergeFolder([...src, { path: "src/gone.rs", dir: false, changed: false }], "src", [{ path: "src/lib", dir: true, changed: false }]);
  const ignored = mergeFolder([{ path: "out", dir: true, changed: false }, { path: "out/sub", dir: true, changed: false }, { path: "out/sub/a", dir: false, changed: true }], "out", []);
  expect(ignored.map((e) => e.path)).toEqual(["out", "out/sub", "out/sub/a"]);
  expect(again.map((e) => e.path)).toEqual(["out/tracked.txt", "src", "out", "src/new.rs", "src/lib"]);
});

test("splitFileLines normalizes CRLF and strips one trailing newline", () => {
  expect(splitFileLines("")).toEqual([]);
  expect(splitFileLines("a\r\nb\r\n")).toEqual([
    { number: 1, text: "a" },
    { number: 2, text: "b" },
  ]);
  expect(splitFileLines("single")).toEqual([{ number: 1, text: "single" }]);
});

test("parseUnifiedDiff preserves mode changes, EOF newline markers, CRLF->LF differences, binary paths with ' b/', and trailing spaces", () => {
  const sample = [
    "diff --git a/run.sh b/run.sh",
    "old mode 100644",
    "new mode 100755",
    "diff --git a/eof.txt b/eof.txt",
    "--- a/eof.txt",
    "+++ b/eof.txt",
    "@@ -1 +1 @@",
    "-hello",
    "\\ No newline at end of file",
    "+hello",
    "diff --git a/crlf.txt b/crlf.txt",
    "--- a/crlf.txt",
    "+++ b/crlf.txt",
    "@@ -1 +1 @@",
    "-line\r",
    "+line",
    "diff --git a/my b/file.bin b/my b/file.bin",
    "Binary files a/my b/file.bin and b/my b/file.bin differ",
    "diff --git a/trail  b/trail ",
    "--- a/trail \t",
    "+++ b/trail \t",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    'diff --git "a/dir/\\344\\270\\255\\346\\226\\207.txt" "b/dir/\\344\\270\\255\\346\\226\\207.txt"',
    '--- "a/dir/\\344\\270\\255\\346\\226\\207.txt"',
    '+++ "b/dir/\\344\\270\\255\\346\\226\\207.txt"',
    "@@ -1 +1 @@",
    "-x",
    "+y",
    'diff --git "a/tool\\vname" "b/tool\\vname"',
    'Binary files "a/tool\\vname" and "b/tool\\vname" differ',
    'diff --git a/source "b/target b/name\\t.bin"',
    "similarity index 100%",
    "copy from source",
    'copy to "target b/name\\t.bin"',
    'diff --git "a/dir/a\\fb.bin" "b/dir/a\\fb.bin"',
    'Binary files "a/dir/a\\fb.bin" and "b/dir/a\\fb.bin" differ',
    "diff --git a//dev/null b/new b/pic.bin",
    "new file mode 100644",
    "Binary files /dev/null and b/new b/pic.bin differ",
  ].join("\n");

  const parsed = parseUnifiedDiff(sample);
  expect(parsed.map((f) => f.path)).toEqual([
    "run.sh",
    "eof.txt",
    "crlf.txt",
    "my b/file.bin",
    "trail ",
    "dir/中文.txt",
    "tool\vname",
    "target b/name\t.bin",
    "dir/a\fb.bin",
    "new b/pic.bin",
  ]);

  // Mode-only change preserves both old mode and new mode notes.
  expect(parsed[0].notes).toEqual(["old mode 100644", "new mode 100755"]);
  expect(parsed[0].lines).toEqual([]);

  // EOF newline addition keeps the `\ No newline at end of file` marker and counts +1/-1.
  expect(parsed[1].added).toBe(1);
  expect(parsed[1].removed).toBe(1);
  expect(parsed[1].lines.map((l) => [l.sign, l.text])).toEqual([
    ["@", "@@ -1 +1 @@"],
    ["-", "hello"],
    ["\\", "\\ No newline at end of file"],
    ["+", "hello"],
  ]);

  // CRLF -> LF marks the removed line with crlf=true while added line has crlf=false.
  expect(parsed[2].lines[1]).toMatchObject({ sign: "-", text: "line", crlf: true });
  expect(parsed[2].lines[2]).toMatchObject({ sign: "+", text: "line", crlf: false });

  // Binary file containing `" b/"` keeps its full path and binary note.
  expect(parsed[3].notes).toEqual(["Binary files a/my b/file.bin and b/my b/file.bin differ"]);

  const rows = flattenDiffRows(parsed);
  expect(rows.some((r) => r.kind === "note" && r.text === "old mode 100644")).toBe(true);
  expect(rows.some((r) => r.kind === "note" && r.text === "new mode 100755")).toBe(true);
});
