import { host, mount, signal, Text, View } from "nsh";
import { Failed } from "../net/core";
import type { QueueAction } from "../protocol/QueueAction";
import type { Queued } from "../protocol/Queued";
import { Composer } from "./Composer";
import { createComposerState } from "./state";

/** The composer over many sessions, each with its own queue: host `show` picks one, `begin` gives one its queue and draft, `leave` takes a session's first message off, `settle` answers the change on its way, as Core does. */
function Fixture() {
  const state = createComposerState();
  const key = signal("m:none");
  const queues = signal<ReadonlyMap<string, readonly Queued[]>>(new Map());
  const calls = signal<string[]>([]);
  const put = (at: string, list: readonly Queued[]) => queues.set(new Map(queues()).set(at, list));
  let answer = (_: boolean) => {};
  host.on<string>("show", (at) => key.set(at));
  host.on<{ at: string; draft: string }>("begin", ({ at, draft }) => {
    put(at, [{ id: "q1", text: "first" }, { id: "q2", text: "second" }]);
    state.setDraft(at, draft);
  });
  host.on<string>("leave", (at) => put(at, queues().get(at)!.slice(1)));
  host.on<boolean>("settle", (ok) => answer(ok));
  const onQueue = (id: string, action: QueueAction) => {
    const at = key();
    calls.set([...calls(), `${at} ${action.kind} ${id} ${action.kind === "edit" ? action.text : ""}`]);
    return new Promise<void>((done, fail) => {
      answer = (ok) => {
        if (!ok) return fail(new Failed({ kind: "bad_request", message: `message ${id} is being sent` }));
        if (action.kind === "edit") put(at, queues().get(at)!.map((q) => (q.id === id ? { ...q, text: action.text } : q)));
        done();
      };
    });
  };
  return (
    <View style={{ flex: 1, justifyContent: "flex-end" }}>
      <Text testID="shown">{key()}</Text>
      <Text testID="calls" accessibilityLabel={calls().join("\n")}>calls</Text>
      <Composer
        sessionKey={key} state={state} locked={() => true} status={() => "running"} goal={() => false} swarm={() => false} agent={() => "claude"} model={() => null}
        workflow={() => null} agents={() => []} workflows={() => []} online={() => true} onSend={() => Promise.resolve()} onGoal={() => {}} queue={() => queues().get(key()) ?? []} onQueue={onQueue}
      />
    </View>
  );
}

mount(() => <Fixture />);
