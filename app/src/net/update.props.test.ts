import { signal, type OpenUrlResult } from "nsh";
import { expect, test } from "nsh/test";
import type { UpdateProgress } from "nsh/updater";
import { forAll } from "../prop";
import type { Release } from "../protocol/Release";
import { createUpdates, type AppSource, type CoreSource } from "./update";

type Pending = { kind: string; epoch: number; resolve: (v: unknown) => void; reject: (e: unknown) => void; progress?: (p: UpdateProgress) => void; done: boolean };
const tick = () => new Promise((done) => setTimeout(done, 0));

test("I57 property: a reply never changes the card or the current version once a newer check, download or going offline began; offline disables check and get; a scheduled install blocks check and a second install while busy", async () => {
  await forAll(400, async (rng, log) => {
    const pending: Pending[] = [];
    let epoch = 0;
    const defer = <T>(kind: string, progress?: (p: UpdateProgress) => void) =>
      new Promise<T>((resolve, reject) => pending.push({ kind, epoch: ++epoch, resolve: resolve as (v: unknown) => void, reject, progress, done: false }));
    const online = signal(true);
    const busy = signal(false);
    const app = rng.bool();
    const source: AppSource | CoreSource = app
      ? { kind: "app", current: "0.1.2", check: () => defer("check"), download: (p) => defer("download", p), restart: () => defer("restart"), onQuit: () => defer("onQuit") }
      : { kind: "core", online, call: () => defer<Release>("check") };
    const u = createUpdates(source, busy, () => defer<OpenUrlResult>("open"));
    for (let step = 0; step < 30; step++) {
      const op = rng.int(0, 6);
      const calls = pending.length;
      const before = JSON.stringify([u.state(), u.current()]);
      if (op === 0) {
        const blocked = !u.online() || u.pending() || u.state()?.kind === "scheduled";
        u.check();
        log.push("check");
        expect(pending.length - calls).toBe(blocked ? 0 : 1);
      } else if (op === 1) {
        const offline = !u.online();
        u.get();
        log.push("get");
        if (offline) expect(pending.length).toBe(calls);
      } else if (op === 2) {
        const s = u.state();
        const blocked = (s?.kind === "scheduled" && busy()) || u.pending();
        u.install();
        log.push("install");
        if (blocked) expect(pending.length - calls).toBe(0);
      } else if (op === 3 && !app) {
        online.set(!online());
        if (!online()) epoch++;
        log.push(`online ${online()}`);
      } else if (op === 4) {
        busy.set(!busy());
        log.push(`busy ${busy()}`);
      } else {
        const open = pending.filter((p) => !p.done);
        if (!open.length) continue;
        const p = rng.pick(open);
        const stale = p.epoch < epoch;
        const fail = rng.int(0, 3) === 0;
        if (p.kind === "download" && rng.bool()) {
          p.progress!({ received: rng.int(1, 100), total: 100 } as UpdateProgress);
          log.push(`progress ${p.epoch}`);
        } else {
          p.done = true;
          if (fail) p.reject(new Error("boom"));
          else if (p.kind === "check" && app) p.resolve(rng.bool() ? null : { version: "0.1.3", notes: null, canInstall: rng.bool(), url: "https://u" });
          else if (p.kind === "check") {
            const current = rng.pick(["0.1.1", "0.1.2"]);
            p.resolve({ current, latest: "0.1.3", newer: rng.bool(), url: "https://u" });
            for (let i = 0; i < 3; i++) await tick();
            if (!stale) expect(u.current()).toBe(current);
          } else if (p.kind === "open") p.resolve({ opened: rng.bool() });
          else p.resolve(undefined);
          log.push(`${fail ? "fail" : "answer"} ${p.kind}#${p.epoch}${stale ? " stale" : ""}`);
        }
        for (let i = 0; i < 3; i++) await tick();
        if (stale) expect(JSON.stringify([u.state(), u.current()])).toBe(before);
        continue;
      }
      await tick();
      if (!u.online()) {
        expect(u.state()?.kind === "checking").toBe(false);
        const s = u.state();
        if (s?.kind === "available") expect(s.openFailed).toBe(false);
      }
    }
  });
}, 120_000);
