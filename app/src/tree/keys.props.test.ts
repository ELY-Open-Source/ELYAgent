import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { Session } from "../protocol/Session";
import { sidebarRows, type MachineSessions } from "./model";
import { tally } from "../tally";

const WORDS = ["machine", "session", "worker", "folder", "section", "inbox", "archived", "main"];

test("I64 property: machines, sessions and Workers named like the kinds of rows, in folders whose paths hold colons, never give two rows one key", async () => {
  const seen = tally("a machine and a session of one name", "a Worker named as its session", "a folder with a colon", "every kind of row", "a machine, a session and a Worker named as kinds of rows");
  await forAll(600, (rng, log) => {
    const some = () => WORDS.filter(() => rng.int(0, 2) === 0);
    const groups: MachineSessions[] = some().map((id) => ({
      machine: { id, name: id, online: true },
      sessions: some().map((sid) => ({
        id: sid, dir: rng.pick(["/", ...WORDS, "session:main", "main:session"]), agent: "a", title: sid, goal: false, rev: 1, created: 0, active: rng.int(0, 3),
        status: rng.pick(["running", "stuck", "done"]), archived: rng.int(0, 3) === 0, workers: some().map((name) => ({ role: { name } })),
      }) as unknown as Session),
    }));
    const at = rng.pick([...groups, null]);
    const selected = at?.sessions.length ? { machine: at.machine.id, session: rng.pick(at.sessions).id, thread: "main" } : null;
    log.push(JSON.stringify({ selected, groups: groups.map((g) => [g.machine.id, g.sessions.map((s) => [s.id, s.dir])]) }));
    const rows = sidebarRows(groups, selected, new Set()).rows;
    const keys = rows.map((r) => r.key);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
    const kinds = new Set<string>(rows.map((r) => r.kind));
    const named = (kind: string) => rows.some((r) => r.kind === kind && kinds.has(r.kind === "worker" ? r.role : r.kind === "session" ? r.session.id : r.machine.id));
    seen.saw("a machine and a session of one name", rows.some((r) => r.kind === "machine" && rows.some((o) => o.kind === "session" && o.session.id === r.machine.id)));
    seen.saw("a Worker named as its session", rows.some((r) => r.kind === "worker" && r.role === r.session.id));
    seen.saw("a folder with a colon", rows.some((r) => r.kind === "folder" && r.dir.includes(":")));
    seen.saw("every kind of row", new Set(rows.map((r) => r.kind)).size === 5);
    seen.saw("a machine, a session and a Worker named as kinds of rows", named("machine") && named("session") && named("worker"));
  });
  seen.all();
});
