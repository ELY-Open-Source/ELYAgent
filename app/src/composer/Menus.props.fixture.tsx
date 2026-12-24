import { host, mount, signal, Text, View } from "nsh";
import type { GoalLimit } from "../protocol/GoalLimit";
import { GoalControl } from "./GoalControl";
import { Picker } from "./Picker";
import { SwarmControl } from "./SwarmControl";

export type At = { key: string; online: boolean; off: boolean; full: boolean };
const ITEMS = ["one", "two"].map((value) => ({ value, label: value }));

/** The three controls that open a menu in their own place, over one session: host `at` says which session, whether it is online, whether the controls are off, and whether their lists hold anything. */
function Fixture() {
  const at = signal<At>({ key: "a", online: true, off: false, full: true });
  host.on<At>("at", (next) => at.set(next));
  const calls = signal<string[]>([]);
  const limit = signal<GoalLimit>({ turns: 3 });
  const called = (what: string) => calls.set([...calls(), what]);
  const items = () => (at().full ? ITEMS : []);
  const sessionKey = () => at().key;
  const online = () => at().online;
  const disabled = () => at().off || !at().online;
  return (
    <View style={{ flex: 1, justifyContent: "flex-end", padding: 40 }}>
      <Text testID="calls" accessibilityLabel={JSON.stringify(calls())}>
        calls
      </Text>
      <Text testID="listed" accessibilityLabel={String(items().length)}>
        listed
      </Text>
      <Text testID="limit" accessibilityLabel={String(limit().turns)}>
        limit
      </Text>
      <View style={{ flexDirection: "row", gap: 80 }}>
        <Picker testID="pick" label={() => "Pick"} display={() => "one"} spoken={() => "one, agent"} empty={() => "none"} items={items} value={() => "one"} disabled={disabled} online={online} resetKey={sessionKey} onOpen={() => called("pick open")} onEmptyPress={() => called("pick retry")} onSelect={(v) => called(`pick ${v}`)} />
        <GoalControl sessionKey={sessionKey} locked={() => true} checked={() => true} running={() => false} disabled={disabled} online={online} limit={limit} onToggle={(on) => called(`goal ${on}`)} onReplace={() => called("goal replace")} onLimit={(next) => (limit.set(next), called("goal limit"))} />
        <SwarmControl sessionKey={sessionKey} locked={() => true} checked={() => false} disabled={disabled} online={online} canEditExisting={() => !disabled()} items={items} onRefresh={() => called("swarm open")} onRefreshWorkflows={() => called("swarm retry")} onDraftToggle={() => called("swarm draft")} onSessionSwarm={(w) => called(`swarm ${w}`)} />
      </View>
    </View>
  );
}

mount(() => <Fixture />);
