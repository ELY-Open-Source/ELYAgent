import { mount, signal, Storage, Text, View } from "nsh";
import type { TitleBarArea, WindowMode, WindowRef, WindowState } from "nsh/desktop";
import { WindowBar } from "./WindowBar";

function Fixture() {
  const focused = signal(true);
  const mode = signal<WindowMode>("normal");
  const area = signal<TitleBarArea>({ height: 36, left: 0, right: 0 });
  const actions = signal<string[]>([]);

  Storage.getItem("insets").then((raw) => {
    if (!raw) return;
    const [h, l, r] = raw.split(",").map(Number);
    area.set({ height: h || 36, left: l || 0, right: r || 0 });
  });

  const fakeWin = {
    id: "main",
    main: true,
    parent: null,
    state: () =>
      ({
        mode: mode(),
        minimized: false,
        visible: true,
        focused: focused(),
      }) as WindowState,
    titleBar: () => area(),
    minimize: () => actions.set([...actions(), "minimize"]),
    setMode: (next: WindowMode) => {
      mode.set(next);
      actions.set([...actions(), `mode:${next}`]);
    },
  } as unknown as WindowRef;

  return (
    <View testID="fixture" class="flex-1 bg-background">
      <WindowBar win={fakeWin} onClose={() => actions.set([...actions(), "close"])} />
      <View style={{ flexDirection: "row", gap: 8, padding: 8 }}>
        <View testID="btn-blur" role="button" focusable onPress={() => focused.set(false)}>
          <Text>blur</Text>
        </View>
        <View testID="btn-focus" role="button" focusable onPress={() => focused.set(true)}>
          <Text>focus</Text>
        </View>
        <Text testID="actions">{`actions:${actions().join(",")}`}</Text>
      </View>
    </View>
  );
}

mount(() => <Fixture />);
