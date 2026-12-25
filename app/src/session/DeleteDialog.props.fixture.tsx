import { host, mount, signal, Text, View } from "nsh";
import type { Session } from "../protocol/Session";
import { DeleteDialog, type DeleteTarget } from "./DeleteDialog";

type State = { listed: string[]; away: string[]; refused: string[] };

/** The delete dialog alone: host `ask` opens it for sessions `machine:id`, alone or as a picked list; `state` says which are listed, which machines are offline and which deletions fail; from its `cut`-th call on, machine `m2` is offline. */
function Fixture() {
  const target = signal<DeleteTarget | null>(null);
  const state = signal<State>({ listed: [], away: [], refused: [] });
  const calls = signal<string[]>([]);
  let cut = 0;
  const of = (own: string) => ({ machine: own.split(":")[0], session: { id: own.split(":")[1], title: `<${own}>` } as Session });
  host.on<State>("state", (next) => state.set(next));
  host.on<number>("cut", (n) => (cut = n));
  host.on<{ owns: string[]; picked: boolean }>("ask", ({ owns, picked }) => {
    const [first, ...also] = owns.map(of);
    calls.set([]);
    target.set({ ...first, ...(picked ? { also, listed: (machine: string, id: string) => state().listed.includes(`${machine}:${id}`) } : {}) });
  });
  return (
    <View class="flex-1">
      <Text>{`calls:${calls().join()}`}</Text>
      <DeleteDialog
        target={target}
        online={(machine) => !state().away.includes(machine)}
        onConfirm={async ({ machine, session }) => {
          const own = `${machine}:${session.id}`;
          calls.set([...calls(), own]);
          if (calls().length === cut) state.set({ ...state(), away: ["m2"] });
          if (state().refused.includes(own)) throw new Error("refused");
        }}
        onClose={() => target.set(null)}
      />
    </View>
  );
}

mount(() => <Fixture />);
