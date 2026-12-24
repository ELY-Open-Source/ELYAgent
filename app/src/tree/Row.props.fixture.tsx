import { host, mount, signal, Text, View } from "nsh";
import type { Session } from "../protocol/Session";
import type { ThreadSelection } from "./model";
import { SessionTree } from "./SessionTree";

const MACHINE = { id: "m", name: "Box", online: true };

/** The sidebar over the sessions the test sends (`sessions`), as wide as host `width` says; `updates` lists the changes its rows asked for. */
function Fixture() {
  const sessions = signal<Session[]>([]);
  const width = signal(280);
  const selected = signal<ThreadSelection | null>(null);
  const updates = signal<string[]>([]);
  host.on<Session[]>("sessions", (next) => sessions.set(next));
  host.on<number>("width", (w) => width.set(w));
  return (
    <View class="flex-1">
      <Text testID="updates" accessibilityLabel={updates().join("\n")}>updates</Text>
      <View style={{ width: width(), height: 600 }}>
        <SessionTree
          machines={() => [{ machine: MACHINE, sessions: sessions() }]}
          selected={selected}
          onSelect={(next) => selected.set(next)}
          onNew={() => {}}
          onDelete={() => {}}
          onUpdate={async (at, change) => updates.set([...updates(), JSON.stringify([at.session, change])])}
        />
      </View>
    </View>
  );
}

mount(() => <Fixture />);
