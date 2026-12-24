import { host, mount, signal, Text, View } from "nsh";
import { Highlight, type Spot } from "./highlight";

/** The selection's fill in a column; host `target` lights a row, `height` sizes the column. */
function Fixture() {
  const target = signal<Spot | null>(null);
  const height = signal(300);
  host.on<{ spot: Spot | null }>("target", ({ spot }) => target.set(spot));
  host.on<number>("height", (h) => height.set(h));
  return (
    <View>
      <View style={{ width: 200, height: height(), position: "relative" }}>
        <Highlight target={target} testID="fill" />
      </View>
      <Text testID="lit" accessibilityLabel={target() ? `${target()!.key} ${target()!.y}` : ""}>lit</Text>
    </View>
  );
}

mount(() => <Fixture />);
