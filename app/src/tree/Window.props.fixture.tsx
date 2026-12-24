import { host, mount, signal, Text, View } from "nsh";
import type { Session } from "../protocol/Session";
import type { ThreadSelection } from "./model";
import { SessionTree, type TreeControls } from "./SessionTree";

const MACHINE = { id: "m", name: "Box", online: true };

/** The sidebar over the sessions the test sends (`sessions`), with the selection it sends (`selected`). */
function Fixture() {
  const sessions = signal<Session[]>([]);
  const selected = signal<ThreadSelection | null>(null);
  host.on<Session[]>("sessions", (next) => sessions.set(next));
  host.on<ThreadSelection | null>("selected", (next) => selected.set(next));
  const bad = signal(0);
  host.on<number>("bad", (n) => bad.set(n));
  let controls: TreeControls | undefined;
  host.on<string>("rename", (id) => controls?.rename("m", id));
  return (
    <View style={{ width: 280, height: 500 }}>
      <Text testID="held">{String(sessions().length)}</Text>
      <SessionTree machines={() => [{ machine: MACHINE, sessions: sessions() }]} selected={selected} onSelect={(next) => selected.set(next)} onNew={() => {}} onDelete={() => {}} onUpdate={async () => {}} controls={(c) => (controls = c)} skipped={() => [{ machine: MACHINE, sessions: Array.from({ length: bad() }, (_, i) => ({ id: `bad${i}`, reason: "expected value at line 1 column 4096" })), more: 0 }]} />
    </View>
  );
}

mount(() => <Fixture />);
