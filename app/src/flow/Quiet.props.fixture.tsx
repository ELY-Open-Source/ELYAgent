import { host, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { ThreadView } from "../net/core";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { Flow } from "./Flow";

const view = new ThreadView("s", "main");
const shown = signal(false);
const reads = signal(0);
const trims = signal(0);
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
const older = async (ready: () => Promise<void>) => {
  reads.set(reads() + 1);
  const first = view.first()!;
  await new Promise((next) => setTimeout(next, 5));
  await ready();
  view.prepend(all.slice(Math.max(0, first - 201), first - 1));
};
const trim = (seq: number) => {
  if (view.trim(seq)) trims.set(trims() + 1);
};

mount(() => (
  <Window id="main" title="Ely">
    <View class="flex-1 bg-background">
      <View class="flex-1">{shown() ? <Flow events={view.events} status={() => "waiting"} onOpen={() => {}} online={() => true} onContinue={() => {}} onOlder={older} more={() => !view.complete()} head={() => view.head} onTrim={trim} readers={view.readers} /> : null}</View>
      <Text testID="counts" accessibilityLabel={`${reads()} ${trims()} ${view.first()} ${view.last()}`}>counts</Text>
    </View>
  </Window>
));
