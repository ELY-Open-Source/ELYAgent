import { host, mount, signal, Text, View, type ListRef } from "nsh";
import { Window } from "nsh/desktop";
import { ThreadView } from "../net/core";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { Flow } from "./Flow";

const view = new ThreadView("s", "main");
const shown = signal(false);
const reads = signal(0);
const trims = signal(0);
const online = signal(true);
const waiting = signal(0);
/** How a read goes: the milliseconds until it lands, or -1 when it fails and takes the connection with it. */
let takes = 5;
host.on<number>("takes", (ms) => (takes = ms));
host.on<boolean>("online", (on) => online.set(Boolean(on)));
let all: ThreadEvent[] = [];
/** The whole thread, of which the newest page shows first; each older page comes at once. */
host.on<ThreadEvent[]>("open", (events) => {
  all = events;
  view.page(events.slice(-200));
  shown.set(true);
});
host.on<ThreadEvent[]>("append", (events) => {
  all.push(...events);
  view.pushMany(events);
});
/** The list's size is asked for and the answer held back, as while the flow measures its rows. */
const measuring = signal(false);
let list: ListRef | undefined;
let held = false;
let release: (() => void) | undefined;
const hold = (r: ListRef | undefined) => {
  list = r;
  if (!r) return;
  const measure = r.measure.bind(r);
  r.measure = async () => {
    if (held) {
      held = false;
      measuring.set(true);
      await new Promise<void>((done) => (release = done));
      measuring.set(false);
    }
    return measure();
  };
};
host.on("hold", () => (held = true));
host.on("release", () => release?.());
host.on("top", () => list?.scrollToOffset({ offset: 0, animated: false }));
const older = async (ready: () => Promise<void>) => {
  reads.set(reads() + 1);
  const first = view.first()!;
  waiting.set(waiting() + 1);
  await new Promise((next) => setTimeout(next, Math.max(takes, 5)));
  waiting.set(waiting() - 1);
  // As Core's client does: a read that fails drops the connection, and one that was cut off brings nothing.
  if (takes < 0) online.set(false);
  if (!online()) return;
  await ready();
  view.prepend(all.slice(Math.max(0, first - 201), first - 1));
};
const trim = (seq: number) => {
  if (view.trim(seq)) trims.set(trims() + 1);
};

mount(() => (
  <Window id="main" title="Ely">
    <View class="flex-1 bg-background">
      <View class="flex-1">{shown() ? <Flow events={view.events} status={() => "waiting"} onOpen={() => {}} online={online} onContinue={() => {}} onOlder={older} more={() => !view.complete()} head={() => view.head} onTrim={trim} readers={view.readers} listRef={hold} /> : null}</View>
      <Text testID="counts" accessibilityLabel={`${reads()} ${trims()} ${view.first()} ${view.last()} ${waiting()} ${Number(online())} ${Number(measuring())}`}>counts</Text>
    </View>
  </Window>
));
