import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { createComposerState } from "../composer/state";
import { CONTINUE } from "../flow/model";
import { Failed, type Core } from "../net/core";
import { forAll } from "../prop";
import { tally } from "../tally";
import type { ThreadSelection } from "../tree/model";
import { createContinue, createSessionActions } from "./actions";

const LOCKS = ["Sending", "PendingConfig", "PendingGoal", "PendingSwarm"] as const;

test("I63 property: Continue goes out only online with no send, Continue or change of its session on its way, locks the session's send while it is, and its failure, a busy folder included, shows on that session (B176, B642)", async () => {
  const seen = tally("Continue goes out", "refused offline", "refused as one is on its way", ...LOCKS.map((l) => `refused by ${l}` as const), "a busy folder", "another failure", "one session's failure while another is open", "answered");
  await forAll(300, async (rng, log) => {
    const state = createComposerState();
    const selected = signal<ThreadSelection | null>(null);
    const online = signal(true);
    const calls: { session: string; settle: (outcome: "ok" | "busy" | "io") => void }[] = [];
    const core = {
      call: (method: string, params: { session: string; text: string }) => {
        expect([method, params.text]).toEqual(["session.send", CONTINUE]);
        return new Promise((resolve, reject) =>
          calls.push({ session: params.session, settle: (o) => (o === "ok" ? resolve(null) : reject(new Failed({ kind: o === "busy" ? "dir_busy" : "io", message: o }))) }),
        );
      },
    } as unknown as Core;
    const actions = createSessionActions({ selected, coreFor: () => core, onDraftGoal: () => {}, listedAgents: () => null });
    const { canContinue, resume } = createContinue({ selected, online, state, send: actions.send });
    const held = new Map<string, { lock: (typeof LOCKS)[number]; tok: number }>();
    const going = new Set<string>();
    const errors = new Map<string, boolean>();
    const locks = { Sending: state.sending, PendingConfig: state.pendingConfig, PendingGoal: state.pendingGoal, PendingSwarm: state.pendingSwarm };
    /** Sessions whose last call failed while another session was open. */
    const away = new Set<string>();
    for (let step = 0; step < 40; step++) {
      const op = rng.int(0, 5);
      const id = rng.pick(["s1", "s2"]);
      let settled: string | null = null;
      if (op === 0) {
        selected.set(rng.int(0, 4) === 0 ? null : { machine: "m", session: id, thread: rng.pick(["main", "dev"]) });
        log.push(`select ${JSON.stringify(selected())}`);
      } else if (op === 1) {
        online.set(rng.int(0, 3) > 0);
        log.push(`online ${online()}`);
      } else if (op === 2 && !held.has(id) && !going.has(id)) {
        const lock = rng.pick(LOCKS);
        held.set(id, { lock, tok: state[`begin${lock}`](`m:${id}`, true) });
        log.push(`begin ${lock} ${id}`);
      } else if (op === 3 && held.has(id)) {
        const { lock, tok } = held.get(id)!;
        held.delete(id);
        state[`end${lock}`](`m:${id}`, tok);
        log.push(`end ${lock} ${id}`);
      } else if (op === 4 && calls.length) {
        const call = calls.splice(rng.int(0, calls.length - 1), 1)[0];
        const outcome = rng.pick(["ok", "busy", "io"] as const);
        log.push(`${outcome} ${call.session}`);
        call.settle(outcome);
        for (let i = 0; i < 8; i++) await Promise.resolve();
        going.delete(call.session);
        settled = call.session;
        if (selected() && selected()!.session !== settled) away.add(settled);
        if (outcome !== "ok") errors.set(call.session, outcome === "busy");
      } else if (op === 5) {
        const s = selected()?.session;
        const free = s !== undefined && online() && !held.has(s) && !going.has(s);
        const before = calls.length;
        const locked = LOCKS.filter((l) => locks[l]().has(`m:${s}`));
        log.push(`continue ${s} free ${free}`);
        expect(canContinue()).toBe(free);
        resume();
        expect(calls.length - before).toBe(free ? 1 : 0);
        const refused = s !== undefined && calls.length === before;
        const flying = calls.slice(0, before).some((c) => c.session === s);
        seen.saw("Continue goes out", calls.length > before);
        seen.saw("refused offline", refused && !online() && !locked.length);
        seen.saw("refused as one is on its way", refused && online() && flying);
        for (const l of LOCKS) seen.saw(`refused by ${l}`, refused && online() && !flying && locked.includes(l));
        if (free) (going.add(s), errors.delete(s), away.delete(s));
      }
      const s = selected()?.session;
      expect(canContinue()).toBe(s !== undefined && online() && !held.has(s) && !going.has(s));
      for (const k of ["s1", "s2"]) expect(state.sending().has(`m:${k}`)).toBe(going.has(k) || held.get(k)?.lock === "Sending");
      expect([actions.error() !== null, actions.dirBusy()]).toEqual(s === undefined ? [false, false] : [errors.has(s), errors.get(s) === true]);
      seen.saw("answered", settled !== null && settled === s && actions.error() === null && !state.sending().has(`m:${s}`));
      seen.saw("a busy folder", settled === s && actions.dirBusy());
      seen.saw("another failure", settled === s && actions.error() !== null && !actions.dirBusy());
      seen.saw("one session's failure while another is open", s !== undefined && away.has(s) && actions.error() !== null);
    }
  });
  seen.all();
});
