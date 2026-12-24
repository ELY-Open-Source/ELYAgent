import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { Failed, type Core } from "../net/core";
import { forAll } from "../prop";
import type { ThreadSelection } from "../tree/model";
import { createSessionActions } from "./actions";
import { tally } from "../tally";

const SESSIONS = ["s1", "s2", "s3"];

test("I63 property: a refused send, setting, Goal or Swarm change shows on its own session, also when the refusal lands after the user moved on, until that session's next action", async () => {
  const seen = tally("send refused", "config refused", "permission refused", "goal refused", "swarm refused", "refused after the user moved on", "the next action clears it");
  await forAll(300, async (rng, log) => {
    const selected = signal<ThreadSelection | null>({ machine: "m", session: "s1", thread: "main" });
    const calls: { session: string; settle: (why: string | null) => void }[] = [];
    const core = {
      call: (_: string, p: { session: string }) => new Promise<void>((done, fail) => calls.push({ session: p.session, settle: (why) => (why === null ? done() : fail(new Failed({ kind: "agent", message: why }))) })),
    } as unknown as Core;
    const actions = createSessionActions({ selected, coreFor: () => core, onDraftGoal: () => {}, listedAgents: () => null });
    /** What each session shows: null for nothing, a send's reason, or true for a failure told in general words. */
    const shown = new Map<string, string | true>();
    const kinds = new Map<object, "send" | "config" | "permission" | "goal" | "swarm">();
    /** Sessions whose last refusal landed while another was selected. */
    const away = new Set<string>();
    /** The kinds refused on the selected session in this step. */
    const landed: ("send" | "config" | "permission" | "goal" | "swarm")[] = [];
    for (let step = 0; step < 25; step++) {
      const at = selected()!.session;
      const had = actions.error();
      let acted = false;
      const op = rng.pick(["act", "act", "settle", "settle", "move", "move"]);
      if (op === "act") {
        const kind = rng.pick(["send", "config", "permission", "goal", "swarm"] as const);
        log.push(`${kind} ${at}`);
        shown.delete(at);
        away.delete(at);
        const run = { send: () => actions.send("x", []), config: () => actions.updateConfig("m", null), permission: () => actions.updatePermission("ask"), goal: () => actions.switchGoal(true), swarm: () => actions.switchSwarm("w") }[kind]!;
        const asked = calls.length;
        run().catch(() => {
          if (selected()!.session === at) (away.delete(at), landed.push(kind));
          else away.add(at);
        });
        acted = calls.length > asked;
        kinds.set(calls[calls.length - 1], kind);
      } else if (op === "settle" && calls.length) {
        const c = calls.splice(rng.int(0, calls.length - 1), 1)[0];
        const why = rng.int(0, 2) > 0 ? `why ${step}` : null;
        log.push(`${kinds.get(c)} ${c.session} ${why ?? "ok"}`);
        if (why) shown.set(c.session, kinds.get(c) === "send" ? why : true);
        c.settle(why);
      } else if (op === "move") {
        const to = rng.pick(SESSIONS);
        log.push(`to ${to}`);
        selected.set({ machine: "m", session: to, thread: "main" });
      }
      for (let i = 0; i < 6; i++) await Promise.resolve();
      const want = shown.get(selected()!.session);
      const got = actions.error();
      expect([log.join(), want === undefined ? got : want === true ? got !== null && !got.includes("why") : got?.includes(want)]).toEqual([log.join(), want === undefined ? null : true]);
      for (const kind of landed.splice(0)) seen.saw(`${kind} refused`, got !== null);
      seen.saw("refused after the user moved on", away.has(selected()!.session) && got !== null);
      seen.saw("the next action clears it", acted && had !== null && got === null);
    }
  });
  seen.all();
});
