import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import { tally } from "../tally";
import type { Attention } from "../protocol/Attention";
import type { Machine } from "../protocol/Machine";
import type { Session } from "../protocol/Session";
import type { Status } from "../protocol/Status";
import { folderKey, needsYou, rowState, SECTION_KEY, sidebarRows, unread, type MachineSessions } from "./model";

const STATUSES: Status[] = ["running", "waiting", "stuck", "done"];
const ATTENTIONS: (Attention | undefined)[] = [undefined, "input", "failed", "plan", "done"];
/** Characters by fold class: `ς`, `σ`, `Σ` alike; `ß`, `ẞ` as `ss`; Kelvin `K` as `k`. */
const LETTERS: [string, string][] = [["a", "a"], ["A", "a"], ["s", "s"], ["S", "s"], ["σ", "σ"], ["ς", "σ"], ["Σ", "σ"], ["ß", "ss"], ["ẞ", "ss"], ["k", "k"], ["\u212A", "k"]];

function word(rng: Rng, max: number): [string, string] {
  const picks = Array.from({ length: rng.int(0, max) }, () => rng.pick(LETTERS));
  return [picks.map((p) => p[0]).join(""), picks.map((p) => p[1]).join("")];
}

function session(rng: Rng, id: string): Session {
  const [title] = word(rng, 4);
  return {
    id, dir: rng.pick(["/r/a", "/r/b", "/x/a"]), agent: "claude", title, goal: false, rev: 1,
    status: rng.pick(STATUSES), attention: rng.pick(ATTENTIONS) ?? null,
    permits: rng.int(0, 3) === 0 ? [{ id: "p", tool: "t", kind: "execute", title: "x", options: [] }] as unknown as Session["permits"] : [],
    archived: rng.int(0, 3) === 0, pinned: rng.bool(), created: rng.int(0, 5), active: rng.int(0, 5),
    ended: rng.int(0, 3), seen: rng.int(0, 3), workers: rng.bool() ? [{ role: { name: "dev" } }] as unknown as Session["workers"] : [],
  };
}

function reference(s: Session): string | null {
  const holds: [string, boolean][] = [
    ["approval", Boolean(s.permits?.length)],
    ["input", s.attention === "input"],
    ["running", s.status === "running"],
    ["failed", s.attention === "failed" || s.status === "stuck"],
    ["plan", s.attention === "plan"],
    ["done", s.attention === "done" || s.status === "done"],
  ];
  return holds.find(([, on]) => on)?.[0] ?? null;
}

test("I64 property: a row shows the first state that holds in priority order, and unread means a turn ended after the one read", async () => {
  const states = ["approval", "input", "running", "failed", "plan", "done", "nothing"] as const;
  const seen = tally(...states, "one state shown over another", "unread", "read", "archived with something to do");
  await forAll(1000, (rng) => {
    const s = session(rng, "s");
    expect(rowState(s)).toBe(reference(s));
    expect(needsYou(s)).toBe(!s.archived && ["approval", "input", "failed", "plan"].includes(reference(s) ?? ""));
    expect(unread(s)).toBe((s.ended ?? 0) > (s.seen ?? 0));
    const shown = rowState(s) ?? "nothing";
    for (const state of states) seen.saw(state, shown === state);
    seen.saw("one state shown over another", shown === "approval" && rowState({ ...s, permits: [] }) !== null);
    seen.saw("unread", unread(s));
    seen.saw("read", !unread(s));
    seen.saw("archived with something to do", ["approval", "input", "failed", "plan"].includes(shown) && !needsYou(s));
  });
  seen.all();
});

test("I64 property: sidebar rows have unique keys and rising places, each session sits in exactly one section or folder, the search folds case a code point at a time, and the lit row is listed", async () => {
  const seen = tally("two machines", "a title found by its fold alone", "a session left out by the search", "one that needs the user", "one archived, open", "one archived, folded", "one in an open folder", "one in a folded folder", "a Worker's row lit", "a folded folder lit", "nothing lit");
  await forAll(400, (rng, log) => {
    const machines: Machine[] = [{ id: "m1", name: "M1", online: true }, { id: "m2", name: "M2", online: rng.bool() }].slice(0, rng.int(1, 2));
    const folded = new Map<string, string>();
    const groups: MachineSessions[] = machines.map((machine) => ({
      machine,
      sessions: Array.from({ length: rng.int(0, 6) }, (_, i) => {
        const s = session(rng, `s${i}`);
        const [title, fold] = word(rng, 4);
        folded.set(`${machine.id}:${s.id}`, fold);
        return { ...s, title };
      }),
    }));
    const [query, q] = rng.int(0, 2) === 0 ? word(rng, 2) : ["", ""];
    const all = groups.flatMap((g) => g.sessions.map((s) => ({ machine: g.machine.id, s })));
    const pick = all.length && rng.bool() ? rng.pick(all) : null;
    const selected = pick ? { machine: pick.machine, session: pick.s.id, thread: rng.pick(["main", "dev", "gone"]) } : null;
    const collapsed = new Set([SECTION_KEY.archived, folderKey("m1", "/r/a"), folderKey("m2", "/x/a")].filter(() => rng.bool()));
    log.push(JSON.stringify({ groups, query, selected, collapsed: [...collapsed] }));
    const { rows, target } = sidebarRows(groups, selected, collapsed, query);

    const keys = rows.map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (let i = 1; i < rows.length; i++) expect(rows[i].y > rows[i - 1].y).toBe(true);
    if (target !== null) expect(keys.includes(target)).toBe(true);

    seen.saw("two machines", rows.filter((r) => r.kind === "machine").length === 2);
    seen.saw("a Worker's row lit", target?.startsWith("worker:"));
    seen.saw("a folded folder lit", target?.startsWith("folder:"));
    seen.saw("nothing lit", target === null);
    let section: string | null = null;
    let folder: string | null = null;
    const at = new Map<string, string>();
    for (const r of rows) {
      if (r.kind === "section") [section, folder] = [r.section, null];
      else if (r.kind === "folder") [section, folder] = [null, r.key];
      else if (r.kind === "session") {
        const own = `${r.machine.id}:${r.session.id}`;
        expect(at.has(own)).toBe(false);
        at.set(own, section ?? folder ?? "none");
        if (section === "inbox") expect(needsYou(r.session)).toBe(true);
        else if (section === "archived") expect(Boolean(r.session.archived)).toBe(true);
        else {
          expect(folder).toBe(folderKey(r.machine.id, r.session.dir));
          expect(Boolean(r.session.archived) || needsYou(r.session)).toBe(false);
        }
      }
    }
    const keysOf = (...args: Parameters<typeof sidebarRows>) => new Set(sidebarRows(...args).rows.map((r) => r.key));
    const [unsearched, unfolded] = [keysOf(groups, selected, collapsed), keysOf(groups, selected, new Set(), query)];
    for (const { machine, s } of all) {
      const own = `${machine}:${s.id}`;
      const kept = folded.get(own)!.includes(q);
      const hidden = s.archived ? collapsed.has(SECTION_KEY.archived) : !needsYou(s) && collapsed.has(folderKey(machine, s.dir));
      expect(at.has(own)).toBe(kept && !hidden);
      const place = at.get(own);
      const shut = !place && unfolded.has(`session:${own}`);
      seen.saw("a title found by its fold alone", place && !s.title.includes(query));
      seen.saw("a session left out by the search", !place && unsearched.has(`session:${own}`));
      seen.saw("one that needs the user", place === "inbox");
      seen.saw("one archived, open", place === "archived");
      seen.saw("one archived, folded", shut && rows.some((r) => r.key === SECTION_KEY.archived) && s.archived);
      seen.saw("one in an open folder", place?.startsWith("folder:"));
      seen.saw("one in a folded folder", shut && rows.some((r) => r.key === folderKey(machine, s.dir)) && !s.archived);
    }
  });
  seen.all();
});
