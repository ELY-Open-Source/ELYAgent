import { platform, signal, type PressEvent } from "nsh";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import type { Session } from "../protocol/Session";
import type { SidebarRow } from "./model";
import { createPicked } from "./picked";

test("T223 property: a Ctrl/Cmd press adds or drops one session, a Shift press takes the rows from the last pressed or the open one on, a plain press lets go; whatever folds, moves or goes offline, only sessions on the list of a machine online are archived or deleted, each once and in the list's order, and only those that failed stay", async () => {
  const seen = tally("one dropped again", "a range upwards", "a range downwards", "a range from the open session", "a range added to others", "a folded one not archived", "an offline one not archived", "one failed and stayed", "archived ones taken out", "one gone offline on the way", "several deleted", "a plain press lets go");
  await forAll(400, async (rng, log) => {
    const names = ["a", "b", "c", "d", "e", "f"];
    const archived = signal<ReadonlySet<string>>(new Set(names.filter(() => rng.int(0, 2) === 0)));
    const order = signal(names);
    const folded = signal<ReadonlySet<string>>(new Set());
    const online = signal(true);
    const open = signal<string | null>(null);
    /** `e` and `f` are another machine's, which goes offline. */
    const machine = (n: string) => (n > "d" ? "m2" : "m1");
    const own = (n: string) => `${machine(n)}:${n}`;
    const rows = () => order().filter((n) => !folded().has(n)).map((n) => ({ kind: "session", machine: { id: machine(n), name: "", online: machine(n) === "m1" || online() }, session: { id: n, title: n, archived: archived().has(n) } as Session }) as SidebarRow);
    const refuse = new Set<string>();
    /** The other machine goes offline during this call. */
    let cut = 0;
    let calls: string[] = [];
    let asked: string[] = [];
    let error: string | null = null;
    const picked = createPicked({
      rows, open, locked: () => false, online: (m) => m === "m1" || online(),
      update: async ({ session }, change) => {
        calls.push(`${session}:${change.archived}`);
        if (calls.length === cut) online.set(false);
        if (refuse.has(session)) throw new Error("gone");
        const next = new Set(archived());
        if (change.archived) next.add(session);
        else next.delete(session);
        archived.set(next);
      },
      onError: (e) => (error = e),
      onDelete: (d) => (asked = [d, ...(d.also ?? [])].map((x) => x.session.id)),
    });
    let model = new Set<string>();
    let from: string | null = null;
    const shown = () => order().filter((n) => !folded().has(n) && (machine(n) === "m1" || online()));
    const on = () => shown().filter((n) => model.has(n));
    for (let i = 0; i < 14; i++) {
      const op = rng.pick(["mod", "mod", "mod", "shift", "shift", "both", "plain", "fold", "link", "move", "archive", "delete", "open"]);
      const n = rng.pick(shown().length ? shown() : names);
      log.push(`${op} ${n}`);
      const before = on();
      if (["mod", "shift", "both", "plain"].includes(op)) {
        if (!shown().includes(n)) continue;
        const [mod, shift] = [op === "mod" || op === "both", op === "shift" || op === "both"];
        const e = { modifiers: { control: mod && platform.os !== "macos", platform: mod && platform.os === "macos", shift, alt: false } } as unknown as PressEvent;
        const list = shown();
        expect(picked.press(own(n), e)).toBe(op !== "plain");
        let start: string | null = null;
        if (op === "plain") [model, from] = [new Set(), null];
        else if (op === "mod") {
          model = new Set(before.includes(n) ? before.filter((x) => x !== n) : [...before, n]);
          from = n;
        } else {
          start = from !== null && list.includes(from) ? from : open() !== null && list.includes(open()!.slice(3)) ? open()!.slice(3) : n;
          const between = list.filter((_, k) => (k - list.indexOf(start!)) * (k - list.indexOf(n)) <= 0);
          model = new Set([...(op === "both" ? before : []), ...between]);
        }
        const now = shown().filter((x) => picked.has(own(x)));
        seen.saw("one dropped again", op === "mod" && before.includes(n) && !now.includes(n));
        seen.saw("a range upwards", start !== null && list.indexOf(start) > list.indexOf(n) && now.length > 1);
        seen.saw("a range downwards", start !== null && list.indexOf(start) < list.indexOf(n) && now.length > 1);
        seen.saw("a range from the open session", start !== null && start !== from && start !== n && now.length > 1);
        seen.saw("a range added to others", op === "both" && now.length > 1 && before.some((x) => now.includes(x)));
        seen.saw("a plain press lets go", op === "plain" && before.length > 0 && now.length === 0);
        if (start !== null) from = start;
      } else if (op === "fold") {
        const next = new Set(folded());
        if (!next.delete(n)) next.add(n);
        folded.set(next);
      } else if (op === "link") online.set(!online());
      else if (op === "move") order.set([n, ...order().filter((x) => x !== n)]);
      else if (op === "open") open.set(own(n));
      else if (op === "delete") {
        asked = [];
        picked.actions().find((a) => a.id === "delete")!.run();
        expect([log.join(), asked]).toEqual([log.join(), before]);
        seen.saw("several deleted", asked.length > 1);
      } else {
        refuse.clear();
        for (const x of names) if (rng.int(0, 3) === 0) refuse.add(x);
        const to = !before.every((x) => archived().has(x));
        const due = before.filter((x) => archived().has(x) !== to);
        const hidden = [...model].filter((x) => !shown().includes(x));
        calls = [];
        cut = rng.int(0, 3);
        const [sent, failed]: string[][] = [[], []];
        let there = online();
        for (const x of due) {
          if (machine(x) === "m2" && !there) {
            failed.push(x);
            continue;
          }
          sent.push(x);
          if (sent.length === cut) there = false;
          if (refuse.has(x)) failed.push(x);
        }
        picked.actions().find((a) => a.id === "archive")!.run();
        for (let k = 0; k < 40 && picked.busy(); k++) await Promise.resolve();
        expect([log.join(), calls]).toEqual([log.join(), sent.map((x) => `${x}:${to}`)]);
        cut = 0;
        seen.saw("one gone offline on the way", failed.some((x) => !calls.some((c) => c.startsWith(x)) && error?.includes(`${x}: `)));
        for (const x of before) if (!failed.includes(x)) model.delete(x);
        expect(error === null ? [] : failed.filter((x) => error!.includes(`${x}: `))).toEqual(failed);
        expect(error === null).toBe(failed.length === 0);
        seen.saw("a folded one not archived", calls.length > 0 && hidden.some((x) => folded().has(x) && !calls.some((c) => c.startsWith(x))));
        seen.saw("an offline one not archived", calls.length > 0 && hidden.some((x) => machine(x) === "m2" && !online() && !calls.some((c) => c.startsWith(x))));
        seen.saw("one failed and stayed", failed.some((x) => picked.has(own(x))));
        seen.saw("archived ones taken out", calls.some((c) => c.endsWith(":false")));
      }
      expect([log.join(), picked.list().map((r) => r.session.id)]).toEqual([log.join(), on()]);
      expect(picked.some()).toBe(on().length > 0);
    }
  });
  seen.all();
});
