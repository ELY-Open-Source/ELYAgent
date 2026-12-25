import { host, mount, signal, Text, View } from "nsh";
import { Failed } from "../net/core";
import type { Status } from "../protocol/Status";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { Flow } from "./Flow";

type Thread = { events: ThreadEvent[]; page: number; online: boolean; status: Status };

/** A thread host `open` gives, its newest page first; each older page and each read of a turn's changes waits for the host. */
function Fixture() {
  const thread = signal<Thread | null>(null);
  const events = signal<readonly ThreadEvent[]>([]);
  const online = signal(true);
  const status = signal<Status>("waiting");
  const older = signal(0);
  const diffs = signal<string[]>([]);
  /** Each answer given to a read of a turn's changes, with the thread's status then. */
  const told = signal<string[]>([]);
  let land: (() => void) | null = null;
  const held: { done: (v: string) => void; fail: (e: unknown) => void }[] = [];
  host.on<Thread>("open", (t) => {
    online.set(t.online);
    status.set(t.status);
    events.set(t.events.slice(-t.page));
    thread.set(t);
  });
  host.on<boolean>("online", (on) => online.set(Boolean(on)));
  host.on<Status>("status", (s) => status.set(s));
  host.on<ThreadEvent[]>("append", (more) => events.set([...events(), ...more]));
  /** Host `leave` takes the flow off the screen; the thread stays to be read. */
  const left = signal(false);
  host.on("leave", () => left.set(true));
  host.on("land", () => land?.());
  host.on<{ i: number; missing: boolean }>("changes", ({ i, missing }) => {
    told.set([...told(), `${diffs()[i].split(":")[0]}:${missing ? "missing" : "read"}:${status()}`]);
    if (missing) held[i].fail(new Failed({ kind: "no_checkpoint", message: "no checkpoint" }));
    else held[i].done("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n");
  });
  const onOlder = async (ready: () => Promise<void>) => {
    older.set(older() + 1);
    await new Promise<void>((done) => (land = done));
    await ready();
    const { events: all, page } = thread()!;
    const start = all.findIndex((e) => e.seq === events()[0].seq);
    events.set([...all.slice(Math.max(0, start - page), start), ...events()]);
  };
  const turnDiff = (turn: number) =>
    new Promise<string>((done, fail) => {
      held.push({ done, fail });
      diffs.set([...diffs(), `${turn}:${status()}`]);
    });
  return (
    <View class="flex-1 bg-background">
      <Text testID="older" accessibilityLabel={String(older())}>older</Text>
      <Text testID="first" accessibilityLabel={String(events()[0]?.seq ?? 0)}>first</Text>
      <Text testID="diffs" accessibilityLabel={diffs().join(",")}>diffs</Text>
      <Text testID="told" accessibilityLabel={told().join(",")}>told</Text>
      <Text testID="online" accessibilityLabel={String(online())}>online</Text>
      {thread() && !left() ? <Flow events={events} status={status} onOpen={() => {}} online={online} onContinue={() => {}} onOlder={onOlder} more={() => events()[0].seq > 1} turnDiff={turnDiff} /> : null}
    </View>
  );
}

mount(() => <Fixture />);
