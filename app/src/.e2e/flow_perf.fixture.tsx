import { mount, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Flow } from "../flow/Flow";
import { ThreadView } from "../net/core";
import type { ThreadEvent } from "../protocol/ThreadEvent";

/** `calls`: tool calls alone, of four events each; `subagent`: the same under one call that goes on. */
let shape = "mixed";
/** A thread of long turns: text and thoughts in chunks, then tool calls of three updates each. */
function event(i: number): ThreadEvent {
  const [seq, at, k] = [i + 1, i * 10, i % 20];
  if (i % 5000 === 0) return { seq, at, type: "user", text: `q${i}`, turn: i / 5000 + 1 } as ThreadEvent;
  if (shape !== "mixed") {
    if (shape === "subagent" && i % 5000 === 1) return { seq, at, type: "tool", id: `task${Math.floor(i / 5000)}`, kind: "other", title: "Task", status: "in_progress" } as ThreadEvent;
    return { seq, at, type: "tool", id: `t${i >> 2}`, kind: "read", title: "Read a.rs", status: i % 4 === 3 ? "completed" : "in_progress", ...(shape === "subagent" ? { parent: `task${Math.floor(i / 5000)}` } : {}) } as ThreadEvent;
  }
  if (k < 8) return { seq, at, type: "text", text: "word " } as ThreadEvent;
  if (k < 11) return { seq, at, type: "thought", text: "hm " } as ThreadEvent;
  return { seq, at, type: "tool", id: `t${Math.floor(i / 20)}-${k >> 2}`, kind: "read", title: "Read a.rs", status: "completed" } as ThreadEvent;
}

const done = signal("");
const shown = signal(false);
const view = new ThreadView("s", "main");
const frame = () => new Promise<void>((next) => requestAnimationFrame(() => next()));

/** The middle and 95th percentile of what `n` pushed events take, alone and with the frame they show in. */
async function stream(from: number, n: number): Promise<string> {
  const [alone, whole]: number[][] = [[], []];
  for (let i = from; i < from + n; i++) {
    const t = performance.now();
    view.push(event(i));
    alone.push(performance.now() - t);
    await frame();
    whole.push(performance.now() - t);
  }
  const at = (list: number[], q: number) => list.sort((a, b) => a - b)[Math.floor(list.length * q)].toFixed(2);
  return `event ${at(alone, 0.5)}/${at(alone, 0.95)} ms, frame ${at(whole, 0.5)}/${at(whole, 0.95)} ms, ${view.events().length} held`;
}

void Storage.getItem("events").then(async (count) => {
  const [n, kind] = [parseInt(count!, 10), count!.split(" ")[1]];
  if (kind) shape = kind;
  view.page(Array.from({ length: n }, (_, i) => event(i)));
  const t = performance.now();
  shown.set(true);
  await frame();
  await frame();
  const open = performance.now() - t;
  const first = await stream(n, 60);
  await new Promise((next) => setTimeout(next, 2000));
  done.set(`DONE ${n} ${shape}: open ${open.toFixed(0)} ms | first ${first} | then ${await stream(n + 60, 300)}`);
});

mount(() => (
  <Window id="main" title="flow perf">
    <View class="flex-1">
      <Text>{done()}</Text>
      {shown() ? (
        <Flow
          events={view.events}
          status={() => "running"}
          onOpen={() => {}}
          online={() => true}
          onContinue={() => {}}
          onOlder={(ready) => ready()}
          more={() => !view.complete()}
          head={() => view.head}
          onTrim={(seq) => view.trim(seq)}
        />
      ) : null}
    </View>
  </Window>
));
