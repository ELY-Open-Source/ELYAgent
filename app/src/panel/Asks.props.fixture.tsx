import { host, mount, signal, Text, View } from "nsh";
import { Failed } from "../net/core";
import type { Answer } from "../protocol/Answer";
import type { ErrorKind } from "../protocol/ErrorKind";
import { FollowupPanel } from "./FollowupPanel";
import { FollowupStore } from "./followup";

/** The follow-up panel; host `next` gives what the coming questions come to, null for an answer; host `text` types a letter many times over; `asked` shows how long each question sent was. */
function Fixture() {
  const store = new FollowupStore();
  const online = signal(true);
  const forkable = signal<boolean | null>(null);
  let next: ErrorKind | null = null;
  host.on<ErrorKind | null>("next", (kind) => (next = kind));
  host.on<{ unit: string; count: number }>("text", ({ unit, count }) => store.setDraft("m:s", unit.repeat(count)));
  host.on<boolean>("online", (on) => online.set(Boolean(on)));
  host.on<boolean | null>("forkable", (can) => forkable.set(can));
  const asked = signal<number[]>([]);
  const onAsk = async (_: unknown, question: string): Promise<Answer> => {
    asked.set([...asked(), question.length]);
    if (next) throw new Failed({ kind: next, message: "refused" });
    return { text: "answer", tokens: null };
  };
  return (
    <View class="flex-1 bg-background">
      <Text testID="asked" accessibilityLabel={JSON.stringify(asked())}>
        asked
      </Text>
      <FollowupPanel target={() => ({ machine: "m", session: "s" })} store={store} online={online} forkable={forkable} onAsk={onAsk} agents={() => []} agent={() => "a"} model={() => null} level={() => null} levels={() => []} sendKey={() => "enter"} />
    </View>
  );
}

mount(() => <Fixture />);
