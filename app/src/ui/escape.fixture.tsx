import { cleanup, Keyboard, mount, signal, Text, View } from "nsh";
import { escapeLayer } from "./escape";
import { Input } from "./kit";

type Open = { slot: number; text: boolean };
const SLOTS = [0, 1, 2, 3];

/** One open layer: its Escape binding, a field of its own and its close button. */
function Layer(props: { layer: Open; focus: () => string | null; setFocus: (f: string | null) => void; onClose: () => void }) {
  const id = `field-${props.layer.slot}`;
  escapeLayer({ close: props.onClose, text: props.layer.text, own: () => props.focus() === id });
  cleanup(() => props.focus() === id && props.setFocus(null));
  return (
    <View style={{ flexDirection: "row" }}>
      <Input testID={id} value="" onFocus={() => props.setFocus(id)} onBlur={() => props.focus() === id && props.setFocus(null)} style={{ width: 80 }} />
      <View testID={`close-${props.layer.slot}`} role="button" focusable onPress={props.onClose}>
        <Text>close</Text>
      </View>
    </View>
  );
}

function Fixture() {
  const layers = signal<Open[]>([]);
  const focus = signal<string | null>(null);
  const close = (slot: number) => layers.set(layers().filter((l) => l.slot !== slot));
  return (
    <View testID="fixture" class="flex-1 bg-background">
      <Input testID="field-base" value="" onFocus={() => focus.set("field-base")} onBlur={() => focus() === "field-base" && focus.set(null)} style={{ width: 80 }} />
      <View testID="blur" role="button" focusable onPress={() => Keyboard.dismiss()}>
        <Text>blur</Text>
      </View>
      {SLOTS.map((slot) =>
        [true, false].map((text) => (
          <View testID={`open-${slot}-${text}`} role="button" focusable onPress={() => !layers().some((l) => l.slot === slot) && layers.set([...layers(), { slot, text }])}>
            <Text>open</Text>
          </View>
        )),
      )}
      <Each of={layers()} key={(l) => l.slot}>
        {(layer) => <Layer layer={layer()} focus={focus} setFocus={(f) => focus.set(f)} onClose={() => close(layer().slot)} />}
      </Each>
      <Text testID="state" accessibilityLabel={`${layers().map((l) => `${l.slot}${l.text ? "t" : "f"}`).join(",")}|${focus() ?? "-"}`}>state</Text>
    </View>
  );
}

mount(() => <Fixture />);
