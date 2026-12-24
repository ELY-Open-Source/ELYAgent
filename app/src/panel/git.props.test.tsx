import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import type { GitState } from "../protocol/GitState";
import { tally } from "../tally";

const KEYS = ["git-commit", "git-push", "git-pr-create", "git-pr-submit"] as const;

test("I61 I08 property: however reads, writes and failures interleave, commit, push and PR keys can be pressed only online, idle and with no write on its way, a PR only for a branch with nothing left to push; a write's failure stays until the next write starts, and a failed changes read shows Core's own words", async () => {
  const seen = tally("keys off while offline", "keys off while a turn runs", "keys off during a write", "a PR held back by commits to push", "a write fails", "a write starts over the last one's failure", "a write lands after an earlier one failed", "a read lands beside a write's failure", "a read of before a write lands", "a git read fails", "a git read clears the read failure", "a changes read fails", "a changes read starts over a failure");
  await forAll(100, async (rng, log) => {
    const app = await open("./Git.props.fixture.tsx", { width: 420, height: 1400, platform: "windows", clock: {} });
    let git: GitState | null = null;
    let [online, running, form, typed] = [true, false, false, false];
    let write: number | null = null;
    let read: number | null = null;
    let diff: number | null = null;
    let [writeError, readError, diffError] = ["", "", ""];
    const kinds: string[] = [];
    const open_: number[] = [];
    const take = () => {
      const all = app.accessibility("id:calls")!.label!.split(",").filter(Boolean);
      for (const kind of all.slice(kinds.length)) {
        const i = kinds.push(kind) - 1;
        open_.push(i);
        if (kind === "status") read = i;
        else if (kind === "diff") {
          [diff, diffError] = [i, ""];
        }
        else {
          [write, read, writeError] = [i, null, ""];
        }
      }
    };
    const pushes = () => git !== null && git.branch !== null && (git.upstream === null || git.ahead > 0);
    const offers = () => git !== null && git.branch !== null && git.upstream !== null && git.ahead === 0 && git.pr_error === null && (git.pr === null || git.pr.state === "merged" || git.pr.state === "closed");
    const want = () => {
      const idle = online && !running && write === null;
      return {
        keys: [
          git !== null && git.changed > 0 ? idle && typed && git.branch !== null : null,
          !form && pushes() ? idle : null,
          !form && offers() ? idle : null,
          git !== null && form ? idle && offers() : null,
        ],
        writeError: writeError || null,
        readError: readError ? `Failed to read git status: ${readError}` : null,
        diffError: diffError || null,
        diffFailed: diffError ? 1 : 0,
      };
    };
    const label = (id: string) => app.accessibility(`id:${id}`)!.label!;
    /** The words a node shows, null when it is not there. */
    const said = (id: string) => (app.count(`id:${id}`) === 0 ? null : (app.accessibility(`id:${id}`)?.name ?? ""));
    const look = () => ({
      keys: KEYS.map((k) => (app.count(`id:${k}`) ? app.enabled(`id:${k}`) : null)),
      writeError: said("git-error"),
      readError: said("git-read-error"),
      diffError: said("changes-error-detail"),
      diffFailed: app.count("id:changes-error"),
    });
    take();
    let [was, wasTurn, writeFailed] = [look(), said("changes-turn"), false];
    for (let step = 0; step < 40; step++) {
      const op = rng.pick(["settle", "settle", "settle", "press", "press", "press", "type", "running", "online", "turn", "cancel"]);
      /** The call answered in this step, and whether it was the newest of its kind. */
      let answered: { kind: string; ok: boolean; newest: boolean } | null = null;
      if (op === "settle" && open_.length) {
        const [i] = open_.splice(rng.int(0, open_.length - 1), 1);
        const why = rng.int(0, 2) === 0 ? `why ${step}` : "";
        const next: GitState = {
          branch: rng.int(0, 5) ? "b" : null, upstream: rng.bool() ? "origin/b" : null, ahead: rng.int(0, 1), changed: rng.int(0, 1),
          pr: rng.int(0, 2) ? null : { number: 1, state: rng.pick(["open", "merged", "closed", "draft"]), url: "https://x" }, pr_error: rng.int(0, 4) ? null : "no gh",
        };
        log.push(`${kinds[i]}#${i} ${why || (kinds[i] === "diff" ? "ok" : JSON.stringify(next))}`);
        answered = { kind: kinds[i], ok: !why, newest: i === write || i === read };
        if (i === write) {
          if (!why && kinds[i] === "commit") typed = false;
          if (!why && kinds[i] === "pr") form = false;
          [write, git, writeError] = [null, why ? git : next, why ? `${{ commit: "Commit failed", push: "Push failed", pr: "Failed to create PR" }[kinds[i]]}: ${why}` : ""];
        } else if (i === read) [read, git, readError] = [null, why ? git : next, why];
        else if (i === diff) [diff, diffError] = [null, why];
        await app.host.send("settle", why ? { i, fail: { kind: rng.pick(["git", "io", "not_text", "unavailable", "no_checkpoint"]), message: why } } : { i, state: kinds[i] === "diff" ? undefined : next });
      } else if (op === "press") {
        const on = want().keys.flatMap((k, i) => (k ? [KEYS[i]] : []));
        if (!on.length) continue;
        const key = rng.pick(on);
        log.push(key);
        if (key === "git-pr-create") form = true;
        await app.press(`id:${key}`);
      } else if (op === "type" && git !== null && git.changed > 0 && !typed && online && !running && write === null) {
        log.push("type");
        typed = true;
        await app.type("id:git-message", "m");
      } else if (op === "cancel" && form && git !== null && write === null) {
        log.push("cancel");
        form = false;
        await app.press("id:git-pr-cancel");
      } else if (op === "running") {
        log.push(`running ${(running = !running)}`);
        await app.host.send("running", running);
      } else if (op === "online") {
        log.push(`online ${(online = !online)}`);
        await app.host.send("online", online);
      } else if (op === "turn") {
        log.push("turn");
        [diff, diffError] = [null, ""];
        await app.host.send("turn");
      }
      take();
      const shown = look();
      expect([log.join(), shown]).toEqual([log.join(), want()]);
      const [given, turn] = [label("given"), said("changes-turn")];
      const [status, wrote] = [answered?.kind === "status", answered !== null && answered.kind !== "status" && answered.kind !== "diff"];
      seen.saw("a write fails", wrote && shown.writeError);
      seen.saw("a write lands after an earlier one failed", wrote && writeFailed && !shown.writeError);
      seen.saw("a write starts over the last one's failure", was.writeError && !shown.writeError);
      seen.saw("a read lands beside a write's failure", status && answered!.ok && answered!.newest && was.writeError && shown.writeError);
      seen.saw("a read of before a write lands", status && !answered!.newest && write !== null);
      seen.saw("a git read fails", shown.readError && shown.readError !== was.readError);
      seen.saw("a git read clears the read failure", was.readError && !shown.readError);
      seen.saw("a changes read fails", shown.diffError && shown.diffError !== was.diffError);
      seen.saw("a changes read starts over a failure", turn === wasTurn && was.diffFailed && !shown.diffFailed);
      const wentOff = was.keys.some((on, i) => on && shown.keys[i] === false);
      seen.saw("keys off while offline", wentOff && given.startsWith("offline"));
      seen.saw("keys off while a turn runs", wentOff && given === "online running");
      seen.saw("keys off during a write", wentOff && given === "online idle" && write !== null);
      const ahead = said("git-branch") === "b" && /ahead|Unpublished/.test(said("git-counts") ?? "");
      seen.saw("a PR held back by commits to push", shown.keys[3] === false && given === "online idle" && write === null && ahead);
      writeFailed ||= shown.writeError !== null;
      [was, wasTurn] = [shown, turn];
    }
  });
  seen.all();
}, 120_000);
