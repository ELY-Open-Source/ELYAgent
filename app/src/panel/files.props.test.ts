import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { FileEntry } from "../protocol/FileEntry";
import { mergeFolder, parentOf, parseUnifiedDiff } from "./files";

test("I60 property: mergeFolder never duplicates, takes the folder's listing, and keeps changed files the root listed and the folders above them", async () => {
  await forAll(400, (rng, log) => {
    const dirs = ["a", "a/b", "a/b/c", "d"];
    const tree: FileEntry[] = [...dirs.map((path) => ({ path, dir: true, changed: false }))];
    for (const d of ["", ...dirs]) for (let i = 0; i < rng.int(0, 3); i++) tree.push({ path: d ? `${d}/f${i}` : `f${i}`, dir: false, changed: rng.int(0, 3) === 0 });
    const children = (folder: string) => tree.filter((e) => parentOf(e.path) === folder);
    const changed = tree.filter((e) => e.changed);
    const above = new Set(changed.flatMap((e) => {
      const out: string[] = [];
      for (let p = parentOf(e.path); p !== ""; p = parentOf(p)) out.push(p);
      return out;
    }));
    let entries: FileEntry[] = [...children(""), ...changed.filter((e) => parentOf(e.path) !== ""), ...tree.filter((e) => above.has(e.path) && parentOf(e.path) !== "")];
    entries = entries.filter((e, i) => entries.findIndex((x) => x.path === e.path) === i);
    for (let step = 0; step < 8; step++) {
      const folder = rng.pick(dirs);
      const listing = children(folder).filter(() => rng.int(0, 4) > 0);
      entries = mergeFolder(entries, folder, listing);
      log.push(`merge ${folder}: ${listing.map((e) => e.path).join(",")}`);
      const paths = entries.map((e) => e.path);
      expect(new Set(paths).size).toBe(paths.length);
      for (const e of listing) expect(paths.includes(e.path)).toBe(true);
      for (const e of changed) expect(paths.includes(e.path)).toBe(true);
      for (const p of above) expect(paths.includes(p)).toBe(true);
      const unchanged = entries.filter((e) => parentOf(e.path) === folder && !e.changed && !above.has(e.path));
      for (const e of unchanged) expect(listing.some((l) => l.path === e.path)).toBe(true);
    }
  });
});

/** git's quote_c_style with core.quotePath on: C escapes for the named controls, octal for other controls and bytes past 0x7e. */
function gitQuote(path: string): string {
  const named: Record<number, string> = { 7: "\\a", 8: "\\b", 9: "\\t", 10: "\\n", 11: "\\v", 12: "\\f", 13: "\\r", 34: '\\"', 92: "\\\\" };
  const bytes = new TextEncoder().encode(path);
  if (bytes.every((b) => b >= 0x20 && b < 0x7f && b !== 34 && b !== 92)) return path;
  return `"${[...bytes].map((b) => named[b] ?? (b < 0x20 || b >= 0x7f ? `\\${b.toString(8).padStart(3, "0")}` : String.fromCharCode(b))).join("")}"`;
}

test("I60 property: for UTF-8 paths, the diff parser's git path unquoting inverts git's quoting, in diff headers and in rename and copy lines", async () => {
  await forAll(600, (rng, log) => {
    const pieces = ["a", "b", " ", "\u00e9", "\u6587", "\u{1F600}", "\ufeff", '"', "\\", "\t", "\n", "\u0001", "\u007f", "-", "/"];
    const name = Array.from({ length: rng.int(1, 8) }, () => rng.pick(pieces)).join("");
    const kind = rng.pick(["header", "rename", "copy"] as const);
    const path = kind === "header" ? `d/${name}x` : `${name}x`;
    log.push(kind, JSON.stringify(path));
    const raw =
      kind === "header"
        ? [`diff --git ${gitQuote(`a/${path}`)} ${gitQuote(`b/${path}`)}`, `--- ${gitQuote(`a/${path}`)}`, `+++ ${gitQuote(`b/${path}`)}`, "@@ -1 +1 @@", "-x", "+y"].join("\n")
        : [`diff --git a/old b/${path.replace(/[^a-z]/g, "")}`, "similarity index 100%", `${kind} from old`, `${kind} to ${gitQuote(path)}`].join("\n");
    expect(parseUnifiedDiff(raw).map((f) => f.path)).toEqual([path]);
  });
});
