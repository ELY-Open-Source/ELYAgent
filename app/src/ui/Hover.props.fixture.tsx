import { host, mount, signal, View } from "nsh";
import type { WindowRef } from "nsh/desktop";
import { WindowBar } from "../chrome/WindowBar";
import { ComposerKey } from "../composer/Composer";

/** The caption keys and the Send key; host `focused` and `enabled` set the window's focus and whether Send can be pressed. */
function Fixture() {
  const focused = signal(true);
  const enabled = signal(true);
  host.on<boolean>("focused", (on) => focused.set(Boolean(on)));
  host.on<boolean>("enabled", (on) => enabled.set(Boolean(on)));
  const win = {
    state: () => ({ mode: "normal", minimized: false, visible: true, focused: focused() }),
    titleBar: () => ({ height: 36, left: 0, right: 0 }),
    minimize: () => {},
    setMode: () => {},
  } as unknown as WindowRef;
  return (
    <View class="flex-1 bg-background">
      <WindowBar win={win} onClose={() => {}} />
      <ComposerKey testID="send" glyph="send" label={() => "Send"} enabled={enabled} primary onPress={() => {}} />
    </View>
  );
}

mount(() => <Fixture />);
