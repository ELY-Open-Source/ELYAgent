import { host, mount, signal, Text, untracked, View } from "nsh";
import { ChangesPanel } from "./ChangesPanel";

/** The changes tab over a fake Core: host `diff` sets the text the next read gives (null fails it), `turn` and `session` move what is shown, and `asked` tells each read's session and turn. */
function Fixture() {
  const turn = signal(1);
  const session = signal("a");
  let text: string | null = "";
  host.on<{ text: string | null }>("diff", (next) => void (text = next.text));
  host.on<number>("turn", (n) => turn.set(n));
  host.on<string>("session", (s) => session.set(s));
  const asked = signal<string[]>([]);
  const read = async (target: { session: string }, turn: number) => {
    asked.set([...untracked(asked), `${target.session}/${turn}`]);
    if (text === null) throw new Error("refused");
    return { text } as never;
  };
  return (
    <View class="flex-1 bg-background">
      <ChangesPanel target={() => ({ machine: "m", session: session() })} turn={turn} running={() => false} online={() => true} onDiff={read} more={() => false} onOlder={() => {}} />
      <Text testID="asked" accessibilityLabel={asked().join()}>asked</Text>
    </View>
  );
}

mount(() => <Fixture />);
