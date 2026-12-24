import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import type { ErrorKind } from "../protocol/ErrorKind";
import { tally } from "../tally";

const KINDS: (ErrorKind | null)[] = [null, "no_fork", "worker_mode_required", "no_fork", "worker_mode_required", "needs_login", "no_load", "agent"];
const NO_COPY = "Agent does not support fork";
const NO_MODE = "Agent has no read-only Worker mode";

test("I61 property: an answer that no copy can be made, or that there is no Worker mode, stays with its own question; the input takes the next one whenever Core is there and the agent is not known to lack forks", async () => {
  const seen = tally("no copy can be made", "no Worker mode", "asked again after such an answer", "Core away", "an agent known to lack forks");
  await forAll(12, async (rng, log) => {
    const app = await open("./Asks.props.fixture.tsx", { width: 420, height: 2400, platform: "windows" });
    let online = true;
    let forkable: boolean | null = null;
    const asked: (ErrorKind | null)[] = [];
    /** What the screen says under each question, "" for one without a failure. */
    let said: string[] = [];
    for (let step = 0; step < 16; step++) {
      const op = rng.pick(["ask", "ask", "ask", "online", "forkable"]);
      const can = online && forkable !== false;
      if (op === "ask" && can) {
        const kind = rng.pick(KINDS);
        log.push(`ask ${kind}`);
        asked.push(kind);
        await app.host.send("next", kind);
        await app.type("id:followup-input", `q${asked.length}`);
        await app.submit("id:followup-input");
      } else if (op === "online") {
        log.push(`online ${(online = !online)}`);
        await app.host.send("online", online);
      } else if (op === "forkable") {
        log.push(`forkable ${(forkable = rng.pick([null, true, true, false]))}`);
        await app.host.send("forkable", forkable);
      }
      expect(app.enabled("id:followup-input")).toBe(online && forkable !== false);
      expect(asked.map((_, i) => app.count(`id:followup-error-${i + 1}`))).toEqual(asked.map((k) => (k ? 1 : 0)));
      expect(app.count("id:followup-no-fork")).toBe(forkable === false ? 1 : 0);
      const before = said;
      said = asked.flatMap((_, i) => (app.count(`id:followup-question-${i + 1}`) ? [app.accessibility(`id:followup-error-${i + 1}`)?.name ?? ""] : []));
      const fresh = said.slice(before.length);
      seen.saw("no copy can be made", fresh.includes(NO_COPY));
      seen.saw("no Worker mode", fresh.includes(NO_MODE));
      seen.saw("asked again after such an answer", fresh.length && before.some((s) => s === NO_COPY || s === NO_MODE));
      const [off, lacks] = [!app.enabled("id:followup-input"), app.count("id:followup-no-fork") > 0];
      seen.saw("Core away", off && !lacks);
      seen.saw("an agent known to lack forks", off && lacks);
    }
  });
  seen.all();
}, 60_000);
