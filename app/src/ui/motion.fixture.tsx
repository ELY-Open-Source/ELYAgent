import { createAnimatedValue, host, mount, signal, Text, View } from "nsh";
import { duration, fade, slide } from "./motion";

/** One value the new screens animate: host `go` runs `[tag, way, from, to]` (`fade`, or a slide on the `screen`, `sheet` or `indicator` duration), reading it every 8 ms, and shows the reads after `tag:`. */
function App() {
  const value = createAnimatedValue(0);
  const shown = signal("");
  host.on<[string, string, number, number]>("go", async ([tag, way, from, to]) => {
    value.set(from);
    let done = false;
    void (way === "fade" ? fade(value, to) : slide(value, to, duration(way as "screen" | "sheet" | "indicator"))).then(() => (done = true));
    const reads: number[] = [];
    while (!done) {
      reads.push(await value.getValue());
      await new Promise((next) => setTimeout(next, 8));
    }
    reads.push(await value.getValue());
    shown.set(`${tag}:${JSON.stringify(reads)}`);
  });
  return (
    <View style={{ flex: 1 }}>
      <Text testID="sample">{shown()}</Text>
    </View>
  );
}

mount(App);
