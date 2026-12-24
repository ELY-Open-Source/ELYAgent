import { Failed } from "../net/core";
import type { ErrorKind } from "../protocol/ErrorKind";
import type { FileEntry } from "../protocol/FileEntry";

export type FilesTarget = {
  machine: string;
  session: string;
};

export type FilesSubView = "tree" | "diff";

export type FilesErrorContext = "tree" | "read" | "diff";

export type FilesErrorKey =
  | "files.error.not_found"
  | "files.error.outside_dir"
  | "files.error.not_file"
  | "files.error.too_large"
  | "files.error.diff_too_large"
  | "files.error.tree_too_large"
  | "files.error.control_chars"
  | "files.error.not_text"
  | "files.error.no_git"
  | "files.error.failed";

export type FilesError = {
  key: FilesErrorKey;
  raw: string | null;
};

export type TreeRow = {
  key: string;
  path: string;
  label: string;
  dir: boolean;
  changed: boolean;
  depth: number;
  expanded: boolean;
  pinned: boolean;
  /** Its name starts with a dot: it comes after its plain neighbours, in gray. */
  hidden: boolean;
};

export type FileLine = {
  number: number;
  text: string;
};

export type DiffLine = {
  key: string;
  sign: "+" | "-" | " " | "@" | "\\";
  text: string;
  crlf: boolean;
};

export type DiffFile = {
  key: string;
  path: string;
  added: number;
  removed: number;
  notes: readonly string[];
  lines: readonly DiffLine[];
};

export type DiffRow =
  | { key: string; kind: "file"; path: string; added: number; removed: number }
  | { key: string; kind: "note"; text: string }
  | { key: string; kind: "line"; line: DiffLine };

export function filesTargetKey(target: FilesTarget | null): string {
  return target ? `${target.machine}:${target.session}` : "";
}

/** Maps Core file error kinds to localized copy keys, keeping raw stderr for generic git/io failures. */
export function classifyFilesError(kind: ErrorKind | null, message: string | null, context: FilesErrorContext = "read"): FilesError {
  const raw = message && message.length > 0 ? message : null;
  switch (kind) {
    case "file_not_found":
      return { key: "files.error.not_found", raw: null };
    case "outside_dir":
      return { key: "files.error.outside_dir", raw: null };
    case "not_file":
      return { key: "files.error.not_file", raw: null };
    case "too_large":
      return {
        key: context === "diff" ? "files.error.diff_too_large" : context === "tree" ? "files.error.tree_too_large" : "files.error.too_large",
        raw: null,
      };
    case "not_text":
      return { key: "files.error.not_text", raw: null };
    case "control_chars":
      return { key: "files.error.control_chars", raw: null };
    case "no_git":
      return { key: "files.error.no_git", raw: null };
    default:
      return { key: "files.error.failed", raw };
  }
}

/** The text Core or the transport gave for a failed call. */
export const failureText = (err: unknown): string =>
  err instanceof Failed ? err.failure.message : err instanceof Error ? err.message : String(err);

/** A failed files call as copy: Core's error kind when it gave one, else the thrown message. */
export function toFilesError(err: unknown, context: FilesErrorContext): FilesError {
  return classifyFilesError(err instanceof Failed ? err.failure.kind : null, failureText(err), context);
}

/** The folder holding `path`, `""` for the root. */
export function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** Puts one folder's listing in place of what was known of it; changed files from the root's listing and the folders above them stay. */
export function mergeFolder(entries: readonly FileEntry[], folder: string, listing: readonly FileEntry[]): FileEntry[] {
  const listed = new Set(listing.map((e) => e.path));
  const above = new Set<string>();
  for (const e of entries) {
    for (let p = e.changed ? parentOf(e.path) : ""; p !== ""; p = parentOf(p)) above.add(p);
  }
  const kept = entries.filter((e) => !listed.has(e.path) && (parentOf(e.path) !== folder || e.changed || above.has(e.path)));
  return [...kept, ...listing];
}

function baseOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
}

const isHidden = (path: string): boolean => baseOf(path).startsWith(".");

/** The pinned rows of a tree and each folder's rows, all folded: sorted when a folder is first asked for and kept, as sorting a large one again for each fold would hold up the window. */
type Tree = { pinned: readonly TreeRow[]; level: (folder: string, depth: number) => readonly TreeRow[] };

function treeOf(entries: readonly FileEntry[]): Tree {
  const pinned: TreeRow[] = [];
  const changedRoot = new Set<string>();
  const byPath = new Map<string, FileEntry>();

  for (const entry of entries) {
    byPath.set(entry.path, entry);
    if (!entry.dir && entry.changed) {
      pinned.push({
        key: `c:${entry.path}`,
        path: entry.path,
        label: entry.path,
        dir: false,
        changed: true,
        depth: 0,
        expanded: false,
        pinned: true,
        hidden: isHidden(entry.path),
      });
      if (!entry.path.includes("/")) {
        changedRoot.add(entry.path);
      }
    }
  }

  // Synthesize any ancestor directories missing from flat inputs so nested paths remain reachable.
  for (const entry of Array.from(byPath.values())) {
    let cur = parentOf(entry.path);
    while (cur.length > 0 && !byPath.has(cur)) {
      byPath.set(cur, { path: cur, dir: true, changed: false });
      cur = parentOf(cur);
    }
  }

  const children = new Map<string, FileEntry[]>();
  for (const entry of byPath.values()) {
    const parent = parentOf(entry.path);
    if (parent === "" && !entry.dir && changedRoot.has(entry.path)) continue;
    let bucket = children.get(parent);
    if (!bucket) {
      bucket = [];
      children.set(parent, bucket);
    }
    bucket.push(entry);
  }

  const levels = new Map<string, readonly TreeRow[]>();
  const level = (folder: string, depth: number) => {
    let rows = levels.get(folder);
    if (!rows) {
      rows = (children.get(folder) ?? [])
        .map((entry): TreeRow => ({ key: `t:${entry.path}`, path: entry.path, label: baseOf(entry.path), dir: entry.dir, changed: entry.changed, depth, expanded: false, pinned: false, hidden: isHidden(entry.path) }))
        .sort((a, b) => Number(b.dir) - Number(a.dir) || Number(a.hidden) - Number(b.hidden) || a.path.localeCompare(b.path));
      levels.set(folder, rows);
    }
    return rows;
  };
  return { pinned, level };
}

const trees = new WeakMap<readonly FileEntry[], Tree>();

/** Builds visible tree rows: changed files pinned first (full relative path), then the collapsible hierarchy, each level its folders, dot folders, files and dot files. */
export function buildVisibleTree(entries: readonly FileEntry[], expanded: ReadonlySet<string>): TreeRow[] {
  let tree = trees.get(entries);
  if (!tree) trees.set(entries, (tree = treeOf(entries)));
  const { pinned, level } = tree;
  const rows = [...pinned];
  const walk = (parent: string, depth: number) => {
    for (const row of level(parent, depth)) {
      const isOpen = row.dir && expanded.has(row.path);
      rows.push(isOpen ? { ...row, expanded: true } : row);
      if (isOpen) walk(row.path, depth + 1);
    }
  };
  walk("", 0);
  return rows;
}

/** Splits UTF-8 file text into 1-based lines, dropping a single trailing newline sentinel. */
export function splitFileLines(text: string): FileLine[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const raw = normalized.split("\n");
  if (raw.length > 0 && raw[raw.length - 1] === "") {
    raw.pop();
  }
  return raw.map((line, i) => ({ number: i + 1, text: line }));
}

const GIT_C_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const bytes: number[] = [];
  const inner = raw.slice(1, -1);
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const oct = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(parseInt(oct, 8));
        i += 3;
        continue;
      }
      const esc = inner[++i];
      bytes.push(GIT_C_ESCAPES[esc] ?? esc.charCodeAt(0));
      continue;
    }
    const ch = inner.codePointAt(i)!;
    const encoded = new TextEncoder().encode(String.fromCodePoint(ch));
    for (const b of encoded) bytes.push(b);
    if (ch > 0xffff) i++;
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(bytes));
}

function stripDiffPrefix(raw: string, prefix: "a/" | "b/"): string {
  const cleaned = unquoteGitPath(raw);
  return cleaned.startsWith(prefix) ? cleaned.slice(2) : cleaned;
}

/** Parses `--- ` or `+++ ` path without trimming trailing spaces; strips only git's optional unquoted trailing tab. */
function parseMarkerPath(afterPrefix: string, prefix: "a/" | "b/"): string | null {
  const cleaned = afterPrefix.startsWith('"')
    ? afterPrefix.replace(/\t$/, "")
    : afterPrefix.endsWith("\t")
      ? afterPrefix.slice(0, -1)
      : afterPrefix;
  if (cleaned === "/dev/null") return null;
  return stripDiffPrefix(cleaned, prefix);
}

/** Extracts the path from `diff --git` only when both sides share the exact same name (unquoted or both quoted); renames/copies/untracked use later headers. */
function pathFromHeader(line: string): string {
  const rest = line.slice("diff --git ".length);
  if (rest.length >= 5 && rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    if (rest[mid] === " ") {
      if (rest.startsWith("a/") && rest.slice(mid + 1, mid + 3) === "b/") {
        const lhs = rest.slice(2, mid);
        const rhs = rest.slice(mid + 3);
        if (lhs === rhs) return rhs;
      }
      if (rest.length >= 9 && rest.startsWith('"a/') && rest[mid - 1] === '"' && rest.slice(mid + 1, mid + 4) === '"b/' && rest.endsWith('"')) {
        const lhs = rest.slice(3, mid - 1);
        const rhs = rest.slice(mid + 4, -1);
        if (lhs === rhs) return stripDiffPrefix(rest.slice(mid + 1), "b/");
      }
    }
  }
  return "";
}

function stripHeaderCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

const NOTE_PREFIXES = [
  "old mode ",
  "new mode ",
  "new file mode ",
  "deleted file mode ",
  "rename from ",
  "rename to ",
  "copy from ",
  "copy to ",
  "Binary files ",
] as const;

/** Parses `files.diff` unified output without losing mode changes, binary notes, CRLF differences, or EOF newline markers. */
export function parseUnifiedDiff(raw: string): DiffFile[] {
  if (raw.length === 0) return [];
  const rawLines = raw.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  if (rawLines.length === 0) return [];

  const files: DiffFile[] = [];

  type DraftFile = {
    path: string;
    fromPath: string | null;
    added: number;
    removed: number;
    notes: string[];
    lines: DiffLine[];
    inHunk: boolean;
  };

  let cur: DraftFile | null = null;

  const flushFile = () => {
    if (!cur) return;
    const idx = files.length;
    files.push({
      key: `f${idx}:${cur.path}`,
      path: cur.path,
      added: cur.added,
      removed: cur.removed,
      notes: cur.notes,
      lines: cur.lines,
    });
    cur = null;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const header = stripHeaderCr(line);
    if (header.startsWith("diff --git ")) {
      flushFile();
      cur = { path: pathFromHeader(header), fromPath: null, added: 0, removed: 0, notes: [], lines: [], inHunk: false };
      continue;
    }
    if (!cur) {
      if (header.trim().length === 0) continue;
      cur = { path: "", fromPath: null, added: 0, removed: 0, notes: [], lines: [], inHunk: false };
    }
    if (header.startsWith("@@ ")) {
      cur.inHunk = true;
      cur.lines.push({ key: `l:${i}`, sign: "@", text: header, crlf: false });
      continue;
    }
    if (!cur.inHunk) {
      if (header.startsWith("+++ ")) {
        const target = parseMarkerPath(header.slice(4), "b/");
        if (target !== null) {
          cur.path = target;
        } else if (cur.fromPath !== null) {
          cur.path = cur.fromPath;
        }
      } else if (header.startsWith("--- ")) {
        const source = parseMarkerPath(header.slice(4), "a/");
        if (source !== null) {
          cur.fromPath = source;
          if (cur.path.length === 0) cur.path = source;
        }
      } else if (header === "GIT binary patch" || NOTE_PREFIXES.some((p) => header.startsWith(p))) {
        if (header.startsWith("rename to ")) {
          cur.path = unquoteGitPath(header.slice("rename to ".length));
        } else if (header.startsWith("copy to ")) {
          cur.path = unquoteGitPath(header.slice("copy to ".length));
        } else if (cur.path.length === 0 && header.startsWith("Binary files /dev/null and ") && header.endsWith(" differ")) {
          cur.path = stripDiffPrefix(header.slice("Binary files /dev/null and ".length, -" differ".length), "b/");
        } else if (cur.path.length === 0 && header.startsWith("Binary files ") && header.endsWith(" and /dev/null differ")) {
          cur.path = stripDiffPrefix(header.slice("Binary files ".length, -" and /dev/null differ".length), "a/");
        }
        cur.notes.push(header);
      }
      continue;
    }
    if (header.startsWith("\\ ")) {
      cur.lines.push({ key: `l:${i}`, sign: "\\", text: header, crlf: false });
      continue;
    }
    const prefix = line[0];
    if (prefix === "+" || prefix === "-" || prefix === " ") {
      const body = line.slice(1);
      const crlf = body.endsWith("\r");
      const text = crlf ? body.slice(0, -1) : body;
      if (prefix === "+") cur.added++;
      if (prefix === "-") cur.removed++;
      cur.lines.push({ key: `l:${i}`, sign: prefix, text, crlf });
    }
  }

  flushFile();
  return files;
}

/** Flattens parsed diff files into virtualizable list rows with zero nested cards. */
export function flattenDiffRows(files: readonly DiffFile[]): DiffRow[] {
  const rows: DiffRow[] = [];
  for (const file of files) {
    rows.push({ key: `${file.key}:hdr`, kind: "file", path: file.path, added: file.added, removed: file.removed });
    for (let i = 0; i < file.notes.length; i++) {
      rows.push({ key: `${file.key}:n${i}`, kind: "note", text: file.notes[i] });
    }
    for (const line of file.lines) {
      rows.push({ key: `${file.key}:${line.key}`, kind: "line", line });
    }
  }
  return rows;
}
