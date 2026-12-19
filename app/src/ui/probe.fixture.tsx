import { host, mount, signal, Text, View } from "nsh";
import type { SpanStyle } from "nsh/test";

/** Lays host `probe` `[text, style]` out alone on one line, as wide as it reads uncut. */
function App() {
  const shown = signal<[string, SpanStyle] | null>(null);
  host.on<[string, SpanStyle]>("probe", (sample) => shown.set(sample));
  return (
    <View style={{ flex: 1 }}>
      {shown() ? (
        <View style={{ position: "absolute", left: 0, top: 0, width: 100_000, alignItems: "flex-start" }}>
          <Text
            testID="probe"
            style={{ fontSize: shown()![1].fontSize, fontWeight: shown()![1].fontWeight, lineHeight: shown()![1].lineHeight ?? undefined, letterSpacing: shown()![1].letterSpacing, fontFamily: shown()![1].fontFamily ?? undefined, fontStyle: shown()![1].italic ? "italic" : "normal" }}
          >
            {shown()![0]}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

mount(App);
