import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { parseUnifiedDiff, type DiffFile } from "./files";
import { tally } from "../tally";

const KINDS = ["change", "rename", "copy", "new", "deleted", "mode", "binary", "binary-new", "binary-deleted", "untracked"] as const;
/** `--- ` and `+++ ` names: git ends one that holds a space with a tab. */
const marker = (name: string) => (name.includes(" ") ? `${name}\t` : name);

/** What git did to a parsed file, by the notes it kept and, for one git does not track, the header it was read from. */
const kindOf = (f: DiffFile, header: string) => {
  const noted = (start: string) => f.notes.some((n) => n.startsWith(start));
  if (header.startsWith("diff --git a/dev/null ")) return "untracked";
  if (noted("rename to ")) return "rename";
  if (noted("copy to ")) return "copy";
  if (noted("old mode ")) return "mode";
  const how = noted("new file mode ") ? "new" : noted("deleted file mode ") ? "deleted" : "change";
  return noted("Binary files ") ? (how === "change" ? "binary" : (`binary-${how}` as const)) : how;
};

test("I60 property: in a diff of any files, renamed, copied, new, deleted, binary or mode-only, whose names may hold ` b/`, each file has the name git gave it and its own counts", async () => {
  const seen = tally(...KINDS, "a name with ` b/`", "a renamed name with ` b/`", "a line that looks like a header");
  await forAll(1500, (rng, log) => {
    const name = () => `${rng.pick(["x", "a", "b"])}${Array.from({ length: rng.int(0, 4) }, () => rng.pick([" b/", " a/", "/", " ", "x", "b"])).join("")}${rng.pick(["y", "x"])}`;
    const want: { path: string; added: number; removed: number }[] = [];
    const out: string[] = [];
    for (let i = rng.int(1, 5); i > 0; i--) {
      const kind = rng.pick(KINDS);
      const path = name();
      const from = kind === "rename" || kind === "copy" ? name() : kind === "untracked" ? "dev/null" : path;
      out.push(`diff --git a/${from} b/${path}`);
      if (kind === "rename" || kind === "copy") out.push("similarity index 90%", `${kind} from ${from}`, `${kind} to ${path}`);
      if (kind === "mode") out.push("old mode 100644", "new mode 100755");
      if (kind === "new" || kind === "binary-new" || kind === "untracked") out.push("new file mode 100644");
      if (kind === "deleted" || kind === "binary-deleted") out.push("deleted file mode 100644");
      const binary = kind.startsWith("binary") || (kind === "untracked" && rng.bool());
      const old = ["new", "binary-new", "untracked"].includes(kind) ? "/dev/null" : `a/${from}`;
      const now = kind.endsWith("deleted") ? "/dev/null" : `b/${path}`;
      const body: string[] = [];
      if (binary) out.push(`Binary files ${old} and ${now} differ`);
      else if (kind !== "mode" && ((kind !== "rename" && kind !== "copy") || rng.bool())) {
        for (let n = rng.int(1, 4); n > 0; n--) body.push(rng.pick(["+", "-", " "]) + rng.pick(["t", "", "++ b/other", "-- a/other", "rename to other"]));
        out.push(`--- ${marker(old)}`, `+++ ${marker(now)}`, "@@ -1,4 +1,4 @@", ...body);
      }
      log.push(`${kind} ${JSON.stringify(from)} ${JSON.stringify(path)}`);
      want.push({ path, added: body.filter((l) => l[0] === "+").length, removed: body.filter((l) => l[0] === "-").length });
    }
    const got = parseUnifiedDiff(`${out.join("\n")}\n`);
    expect(got.map(({ path, added, removed }) => ({ path, added, removed }))).toEqual(want);
    const headers = out.filter((l) => l.startsWith("diff --git "));
    for (const [i, file] of got.entries()) {
      const kind = kindOf(file, headers[i]);
      const from = file.notes.find((n) => n.startsWith("rename from "))?.slice("rename from ".length);
      for (const k of KINDS) seen.saw(k, kind === k);
      seen.saw("a name with ` b/`", file.path.includes(" b/"));
      seen.saw("a renamed name with ` b/`", from?.includes(" b/") && from !== file.path);
      seen.saw("a line that looks like a header", file.lines.some((l) => ["+++ b/other", "--- a/other"].includes(l.sign + l.text)));
    }
  });
  seen.all();
});
