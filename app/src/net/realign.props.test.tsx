import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

test("I56 property: a busy old Core is asked again 30 s later with no session change, as soon as no local session runs when one did then, until it is replaced", async () => {
  const seen = tally("asked again 30 s after busy", "asked later, once no session ran", "replaced after busy");
  await forAll(20, async (rng, log) => {
    let now = 0;
    const answers = Array.from({ length: 12 }, () => rng.pick(["busy", "busy", "busy", "current", "restarted"]));
    const calls: number[] = [];
    const app = await open("./desktopCore.fixture.tsx", {
      platform: "windows",
      clock: {},
      modules: { "ely/app": { "DesktopCore.ensureStarted": "none", "DesktopCore.realign": () => answers[calls.push(now) - 1] ?? "current" } },
    });
    await app.waitFor("text:reconnects:0");
    const state = { running: false, listed: false, older: false };
    const due: number[] = [];
    let next = 0;
    /** Asks as the rule says up to `until`: once due and allowed, the next one 30 s after each busy answer. */
    const ask = (until: number) => {
      while (next <= until && (state.older || (state.listed && !state.running))) {
        const at = Math.max(next, now);
        due.push(at);
        next = (answers[due.length - 1] ?? "current") === "busy" ? at + 30_000 : Infinity;
      }
    };
    for (let step = 0; step < 14; step++) {
      const op = rng.pick(["running", "listed", "older", "wait", "wait", "wait"] as const);
      const before = calls.length;
      if (op === "wait") {
        const seconds = rng.pick([1, 10, 29, 30, 45, 90]);
        log.push(`wait ${seconds}`);
        ask(now + seconds * 1000);
        for (let s = 0; s < seconds; s++) {
          now += 1000;
          await app.clock!.runFor(1000);
        }
      } else {
        state[op] = !state[op];
        log.push(`${op} ${state[op]}`);
        ask(now);
        await app.host.send(op, state[op]);
      }
      expect(calls).toEqual(due);
      const gaps = calls.map((at, i) => (i ? at - calls[i - 1] : 0)).slice(before);
      seen.saw("asked again 30 s after busy", gaps.includes(30_000));
      seen.saw("asked later, once no session ran", op === "running" && !state.running && gaps.some((gap) => gap > 30_000));
      seen.saw("replaced after busy", before > 0 && gaps.length > 0 && app.count("text:reconnects:1") === 1);
    }
  });
  seen.all();
}, 120_000);
