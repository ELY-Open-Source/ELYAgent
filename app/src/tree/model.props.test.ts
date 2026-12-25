import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import { tally } from "../tally";
import type { Attention } from "../protocol/Attention";
import type { Machine } from "../protocol/Machine";
import type { Session } from "../protocol/Session";
import type { Status } from "../protocol/Status";
import { dayStarts, folderKey, hold, MORE_KEY, needsYou, rowState, SECTION_KEY, sidebarRows, unread, type Held, type MachineSessions, type ThreadSelection } from "./model";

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
  const seen = tally("two machines", "a title found by its fold alone", "a session left out by the search", "one that needs the user", "one running", "one archived, open", "one archived, folded", "one in an open folder", "one in a folded folder", "a Worker's row lit", "a folded folder lit", "nothing lit");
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
        else if (section === "running") expect([rowState(r.session), r.machine.online, Boolean(r.session.archived)]).toEqual(["running", true, false]);
        else if (section === "archived") expect(Boolean(r.session.archived)).toBe(true);
        else {
          expect(folder).toBe(folderKey(r.machine.id, r.session.dir));
          expect(Boolean(r.session.archived) || needsYou(r.session) || (r.machine.online && rowState(r.session) === "running")).toBe(false);
        }
      }
    }
    const keysOf = (...args: Parameters<typeof sidebarRows>) => new Set(sidebarRows(...args).rows.map((r) => r.key));
    const runs = (machine: string, s: Session) => rowState(s) === "running" && groups.find((g) => g.machine.id === machine)!.machine.online;
    const [unsearched, unfolded] = [keysOf(groups, selected, collapsed), keysOf(groups, selected, new Set(), query)];
    for (const { machine, s } of all) {
      const own = `${machine}:${s.id}`;
      const kept = folded.get(own)!.includes(q);
      const hidden = s.archived ? collapsed.has(SECTION_KEY.archived) : !needsYou(s) && !runs(machine, s) && collapsed.has(folderKey(machine, s.dir));
      expect(at.has(own)).toBe(kept && !hidden);
      const place = at.get(own);
      const shut = !place && unfolded.has(`session:${own}`);
      seen.saw("a title found by its fold alone", place && !s.title.includes(query));
      seen.saw("a session left out by the search", !place && unsearched.has(`session:${own}`));
      seen.saw("one that needs the user", place === "inbox");
      seen.saw("one running", place === "running");
      seen.saw("one archived, open", place === "archived");
      seen.saw("one archived, folded", shut && rows.some((r) => r.key === SECTION_KEY.archived) && s.archived);
      seen.saw("one in an open folder", place?.startsWith("folder:"));
      seen.saw("one in a folded folder", shut && rows.some((r) => r.key === folderKey(machine, s.dir)) && !s.archived);
    }
  });
  seen.all();
});

test("T223 property: however sessions change, the open one keeps the section or folder it was opened in until another is opened, but moves up once it needs the user, with the archive, and out of Running once its machine is offline; every other sits where its own state says; the count is of those that need the user now", async () => {
  const seen = tally("the open one kept in Running after its turn", "the open one kept in its folder while it runs", "the open one moved up", "the open one kept among those that need the user once answered", "the open one out of Running as its machine goes", "let go by opening another", "a run of an automation left out", "more behind the first three", "all listed as the open one lies below the first three");
  await forAll(400, (rng, log) => {
    let machine: Machine = { id: "m1", name: "M1", online: true };
    let sessions = Array.from({ length: rng.int(3, 8) }, (_, i) => ({ ...session(rng, `s${i}`), archived: false, title: "t", active: i, workers: [] }) as Session);
    let selected: ThreadSelection | null = null;
    let held: Held | null = null;
    /** The place the open session must keep, by the rule alone. */
    let kept: string | null = null;
    const auto = sessions[0].id;
    const run = (_: string, s: Session) => s.id === auto;
    const own = (s: Session) => (s.archived ? "archived" : needsYou(s) ? "inbox" : run("", s) ? null : rowState(s) === "running" && machine.online ? "running" : "folder");
    for (let step = 0; step < 10; step++) {
      const s = rng.pick(sessions);
      const op = rng.pick(["open", "start", "start", "end", "end", "ask", "answer", "archive", "link"]);
      if (op === "link") machine = { ...machine, online: !machine.online };
      const aim: string = op === "open" || !selected || rng.int(0, 3) === 0 ? s.id : selected.session;
      log.push(`${op} ${aim}`);
      const before = selected?.session;
      const was: string | null = kept;
      if (op === "open") selected = { machine: "m1", session: aim, thread: "main" };
      const change: Partial<Session> = { open: {}, start: { status: "running", attention: null, permits: [] }, end: { status: "waiting", attention: "done", permits: [] }, ask: { permits: ["p"] }, answer: { permits: [] }, archive: { archived: rng.bool() }, link: {} }[op] as Partial<Session>;
      sessions = sessions.map((x) => (x.id === aim ? { ...x, ...change } : x));
      const groups = [{ machine, sessions }];
      held = hold(held, groups, selected, run);
      const cur = sessions.find((x) => x.id === selected?.session);
      if (cur) {
        const now = own(cur);
        kept = before !== cur.id || was === null || was === "archived" || now === null || now === "archived" || now === "inbox" || (was === "running" && !machine.online) ? now : was;
        seen.saw("the open one out of Running as its machine goes", op === "link" && was === "running" && kept === "folder");
        if (kept !== now) {
          seen.saw("the open one kept in Running after its turn", kept === "running");
          seen.saw("the open one kept in its folder while it runs", kept === "folder" && now === "running");
          seen.saw("the open one kept among those that need the user once answered", kept === "inbox");
        }
        seen.saw("the open one moved up", before === cur.id && was !== "inbox" && kept === "inbox");
      }
      const { rows, needs } = sidebarRows(groups, selected, new Set([MORE_KEY]), "", 28, run, held);
      const at = new Map<string, string>();
      let place = "";
      for (const r of rows) {
        if (r.kind === "section") place = r.section;
        else if (r.kind === "folder") place = "folder";
        else if (r.kind === "session") at.set(r.session.id, place);
      }
      const want = (x: Session) => (x.id === cur?.id ? kept : own(x));
      const inbox = sessions.filter((x) => want(x) === "inbox").sort((a, b) => b.active - a.active);
      const all = inbox.slice(3).some((x) => x.id === cur?.id);
      const hidden = all ? [] : inbox.slice(3);
      for (const x of sessions) expect([x.id, at.get(x.id) ?? null]).toEqual([x.id, hidden.includes(x) ? null : want(x)]);
      const more = rows.filter((r) => r.kind === "more");
      expect(more.map((r) => (r.kind === "more" ? r.n : 0))).toEqual(hidden.length ? [hidden.length] : []);
      expect(needs.n).toBe(sessions.filter(needsYou).length);
      seen.saw("let go by opening another", op === "open" && before !== undefined && before !== aim && was !== null && at.get(before) !== was);
      seen.saw("a run of an automation left out", own(sessions[0]) === null && !at.has(auto));
      seen.saw("more behind the first three", hidden.length > 0);
      seen.saw("all listed as the open one lies below the first three", all && at.get(cur!.id) === "inbox");
    }
  });
  seen.all();
});

test("T223 property: by time, each session that neither needs the user nor runs nor is archived sits under the local calendar day it was last active on, whatever its folder or machine, pinned then newest first; a folded section stands for the open one", async () => {
  const seen = tally("today", "yesterday", "week", "older", "one of a day to come", "just before midnight", "just after midnight", "two machines in one section", "a pinned one ahead of a newer", "folded over the open one");
  const day = (ms: number) => ((d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000)(new Date(ms));
  await forAll(400, (rng, log) => {
    const now = new Date(2026, rng.int(0, 11), rng.int(1, 28), rng.int(0, 23), rng.int(0, 59)).getTime();
    const midnight = (back: number) => ((d) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime())(new Date(now));
    const groups: MachineSessions[] = ["m1", "m2"].map((id) => ({
      machine: { id, name: id, online: rng.bool() },
      sessions: Array.from({ length: rng.int(0, 5) }, (_, i) => ({ ...session(rng, `s${i}`), workers: [], active: midnight(rng.int(-1, 9)) + rng.pick([-1, 0, 1, rng.int(0, 80_000_000)]) })),
    }));
    const all = groups.flatMap((g) => g.sessions.map((s) => ({ g, s })));
    const open = all.length ? rng.pick(all) : null;
    const selected = open && { machine: open.g.machine.id, session: open.s.id, thread: "main" };
    const collapsed = new Set(["section:today", "section:older"].filter(() => rng.bool()));
    log.push(JSON.stringify({ now, groups, selected, collapsed: [...collapsed] }));
    const { rows, target } = sidebarRows(groups, selected, collapsed, "", 28, undefined, null, dayStarts(now));
    expect(rows.filter((r) => r.kind === "folder" || r.kind === "machine")).toEqual([]);
    const at = new Map<string, string>();
    const under = new Map<string, { machine: string; s: Session }[]>();
    let place = "";
    for (const r of rows) {
      if (r.kind === "section") place = r.key;
      if (r.kind !== "session") continue;
      at.set(`${r.machine.id}:${r.session.id}`, place);
      under.set(place, [...(under.get(place) ?? []), { machine: r.machine.id, s: r.session }]);
    }
    for (const { g, s } of all) {
      if (s.archived || needsYou(s) || (rowState(s) === "running" && g.machine.online)) continue;
      const gone = day(now) - day(s.active);
      const name = gone <= 0 ? "today" : gone === 1 ? "yesterday" : gone <= 7 ? "week" : "older";
      const key = `section:${name}`;
      const own = `${g.machine.id}:${s.id}`;
      expect([own, at.get(own)]).toEqual([own, collapsed.has(key) ? undefined : key]);
      expect(rows.some((r) => r.key === key)).toBe(true);
      if (open?.g === g && open.s === s) {
        expect(target).toBe(collapsed.has(key) ? key : `session:${own}`);
        seen.saw("folded over the open one", target === key);
      }
      seen.saw(name, at.get(own) === key);
      seen.saw("one of a day to come", gone < 0 && at.get(own) === "section:today");
      seen.saw("just before midnight", day(s.active + 1) > day(s.active) && at.has(own));
      seen.saw("just after midnight", day(s.active - 1) < day(s.active) && at.has(own));
    }
    for (const [key, list] of under) {
      if (!["section:today", "section:yesterday", "section:week", "section:older"].includes(key)) continue;
      list.slice(1).forEach(({ s }, i) => {
        const above = list[i].s;
        expect([Boolean(above.pinned) || !s.pinned, Boolean(above.pinned) !== Boolean(s.pinned) || above.active >= s.active]).toEqual([true, true]);
        seen.saw("a pinned one ahead of a newer", above.pinned && !s.pinned && above.active < s.active);
      });
      seen.saw("two machines in one section", new Set(list.map((x) => x.machine)).size === 2);
    }
  });
  seen.all();
});
