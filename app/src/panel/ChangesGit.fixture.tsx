import { host, mount, signal, Text, View } from "nsh";
import type { GitState } from "../protocol/GitState";
import { ChangesPanel } from "./ChangesPanel";
import { GitBar } from "./GitBar";

const STATE: GitState = { branch: "main", upstream: "origin/main", ahead: 0, changed: 0, pr: null, pr_error: null };

/** The changes tab holding its git area as the app gives it; `calls` lists what the area asked. */
function Fixture() {
  const calls = signal<string[]>([]);
  const online = signal(true);
  const turn = signal(1);
  host.on<boolean>("online", (on) => online.set(Boolean(on)));
  host.on("turn", () => turn.set(turn() + 1));
  const target = () => ({ machine: "m", session: "s" });
  const running = () => false;
  const onGit = async (_: unknown, action: { kind: string }) => {
    calls.set([...calls(), action.kind]);
    return STATE;
  };
  return (
    <View class="flex-1 bg-background">
      <Text testID="calls" accessibilityLabel={calls().join(",")}>calls</Text>
      <ChangesPanel
        target={target}
        turn={turn}
        running={running}
        online={online}
        onDiff={async () => ({ text: "" }) as never}
        more={() => false}
        onOlder={() => {}}
        git={<GitBar target={target} online={online} running={running} stamp={() => String(turn())} title={() => "Title"} onGit={onGit} />}
      />
    </View>
  );
}

mount(() => <Fixture />);
