import { host, mount, View } from "nsh";
import { ThreadView } from "../net/core";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { Flow } from "./Flow";

/** A finished thread in the view Core's client keeps, which the host adds to, cuts and pages back into. */
function Fixture() {
  const view = new ThreadView("s", "main");
  view.page([]);
  host.on<ThreadEvent[]>("push", (events) => void view.pushMany(events));
  host.on<number>("trim", (seq) => void view.trim(seq));
  host.on<ThreadEvent[]>("before", (events) => void view.prepend(events));
  return (
    <View class="flex-1 bg-background">
      <Flow events={view.events} status={() => "waiting"} onOpen={() => {}} online={() => true} onContinue={() => {}} onOlder={(ready) => ready()} more={() => false} head={() => view.head} />
    </View>
  );
}

mount(() => <Fixture />);
