import { mount, signal, Text, View } from "nsh";
import { Failed } from "../net/core";
import type { GitAction } from "../protocol/GitAction";
import type { GitState } from "../protocol/GitState";
import { space, type } from "../ui/tokens";
import { GitBar } from "./GitBar";

const CLEAN: GitState = { branch: "feature/login", upstream: "origin/feature/login", ahead: 0, changed: 0, pr: null, pr_error: null };

function Button(props: { id: string; label: string; onPress: () => void }) {
  return (
    <View testID={props.id} role="button" focusable onPress={props.onPress}>
      <Text class="text-foreground" style={{ fontSize: type.small.size }}>{props.label}</Text>
    </View>
  );
}

function Fixture() {
  const repo = signal<GitState | "none">({ ...CLEAN, upstream: null, changed: 2 });
  const calls = signal<string[]>([]);
  const failNext = signal<string | null>(null);
  const opened = signal<string[]>([]);
  const stamp = signal(0);
  const online = signal(true);
  const running = signal(false);
  const failRead = signal(false);
  const noState = signal(false);
  let held: (() => void) | null = null;
  const holdPush = signal(false);
  const holdCommit = signal(false);
  const session = signal("s1");
  const shown = signal(true);

  const onGit = async (_: unknown, action: GitAction): Promise<GitState | null> => {
    calls.set([...calls(), JSON.stringify(action)]);
    if (action.kind === "status" && failRead()) {
      failRead.set(false);
      throw new Failed({ kind: "git", message: "index.lock exists" });
    }
    const fail = failNext();
    if (fail !== null) {
      failNext.set(null);
      throw new Failed({ kind: "git", message: fail });
    }
    if (action.kind === "push" && holdPush()) {
      holdPush.set(false);
      await new Promise<void>((resolve) => (held = resolve));
      throw new Failed({ kind: "git", message: "rejected: fetch first" });
    }
    if ((action.kind === "commit" || action.kind === "pr") && holdCommit()) {
      holdCommit.set(false);
      await new Promise<void>((resolve) => (held = resolve));
    }
    const cur = repo();
    if (cur === "none") throw new Failed({ kind: "no_git", message: "not in a git work tree" });
    let next = cur;
    if (action.kind === "commit") next = { ...cur, changed: 0, ahead: cur.ahead + 1 };
    if (action.kind === "push") next = { ...cur, upstream: "origin/feature/login", ahead: 0 };
    if (action.kind === "pr") next = { ...cur, pr: { number: 12, state: "open", url: "https://github.com/ely/app/pull/12" } };
    repo.set(next);
    if (noState()) {
      noState.set(false);
      return null;
    }
    return next;
  };

  return (
    <View testID="fixture" class="flex-1 bg-background" style={{ padding: space(3), gap: space(3) }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(3) }}>
        <Button id="fail-next" label="fail" onPress={() => failNext.set("gh: not logged in to any GitHub hosts")} />
        <Button id="no-git" label="nogit" onPress={() => { repo.set("none"); stamp.set(stamp() + 1); }} />
        <Button id="gh-missing" label="gh" onPress={() => { repo.set({ ...CLEAN, pr_error: "gh is not installed" }); stamp.set(stamp() + 1); }} />
        <Button id="hold-push" label="hold" onPress={() => holdPush.set(true)} />
        <Button id="release" label="release" onPress={() => held?.()} />
        <Button id="bump" label="bump" onPress={() => stamp.set(stamp() + 1)} />
        <Button id="dirty" label="dirty" onPress={() => { const cur = repo(); if (cur !== "none") repo.set({ ...cur, changed: 1 }); stamp.set(stamp() + 1); }} />
        <Button id="fail-read" label="failread" onPress={() => failRead.set(true)} />
        <Button id="no-state" label="nostate" onPress={() => noState.set(true)} />
        <Button id="toggle-running" label={running() ? "running" : "idle"} onPress={() => running.set(!running())} />
        <Button id="hold-commit" label="holdc" onPress={() => holdCommit.set(true)} />
        <Button id="switch" label={session()} onPress={() => session.set(session() === "s1" ? "s2" : "s1")} />
        <Button id="toggle-shown" label={shown() ? "shown" : "hidden"} onPress={() => shown.set(!shown())} />
        <Button id="toggle-online" label={online() ? "online" : "offline"} onPress={() => online.set(!online())} />
      </View>
      {shown() ? <GitBar
        target={() => ({ machine: "local", session: session() })}
        online={online}
        running={running}
        stamp={() => String(stamp())}
        title={() => "Add login"}
        onGit={onGit}
        onOpenUrl={async (url) => {
          opened.set([...opened(), url]);
          return { opened: true };
        }}
      /> : null}
      <Text testID="calls" class="text-foreground" style={{ fontSize: type.small.size }}>{`calls:${calls().join("|")}`}</Text>
      <Text testID="opened" class="text-foreground" style={{ fontSize: type.small.size }}>{`opened:${opened().join("|")}`}</Text>
    </View>
  );
}

mount(() => <Fixture />);
