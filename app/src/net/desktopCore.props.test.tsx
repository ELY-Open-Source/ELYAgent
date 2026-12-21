import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";

test("I56 property: realign runs once per run unless Core answers busy, retries come at least 30 s apart, and never while a local session runs on a current Core", async () => {
  await forAll(40, async (rng, log) => {
    const state = { running: false, listed: false, older: false };
    let now = 0;
    const calls: { at: number; answer: string; allowed: boolean }[] = [];
    const app = await open("./desktopCore.fixture.tsx", {
      platform: "windows",
      clock: {},
      modules: {
        "ely/app": {
          "DesktopCore.ensureStarted": "none",
          "DesktopCore.realign": () => {
            const answer = rng.pick(["busy", "busy", "current", "restarted"]);
            calls.push({ at: now, answer, allowed: state.older || (state.listed && !state.running) });
            log.push(`realign@${now} ${answer}`);
            return answer;
          },
        },
      },
    });
    await app.waitFor("text:reconnects:0");
    for (let step = 0; step < 20; step++) {
      const op = rng.int(0, 3);
      if (op === 3) {
        const ms = rng.pick([1_000, 10_000, 29_000, 30_000, 45_000]);
        now += ms;
        log.push(`wait ${ms}`);
        await app.clock!.fastForward(ms);
      } else {
        const key = (["running", "listed", "older"] as const)[op];
        state[key] = !state[key];
        log.push(`${key} ${state[key]}`);
        await app.host.send(key, state[key]);
      }
    }
    await app.clock!.fastForward(1);
    calls.forEach((call, i) => {
      expect(call.allowed).toBe(true);
      if (i > 0) {
        expect(calls[i - 1].answer).toBe("busy");
        expect(call.at - calls[i - 1].at >= 30_000).toBe(true);
      }
    });
  });
}, 300_000);
