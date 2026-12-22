import { cleanup, host, keyboardFrame, mount, signal, Text, View } from "nsh";
import { Input } from "../ui/kit";
import { BottomDrawer } from "./BottomDrawer";

function Fixture() {
  const area = signal({ width: 390, height: 844 });
  const bgClicks = signal(0);
  const openState = signal(false);
  const draft = signal("");
  const kbOverride = signal<number | null>(null);
  cleanup(host.on("keyboard", (h) => kbOverride.set(typeof h === "number" ? h : null)));
  const workers = signal(true);
  cleanup(host.on("workers", (on) => workers.set(Boolean(on))));
  const kb = () => kbOverride() ?? keyboardFrame().height;

  return (
    <View
      testID="host"
      class="flex-1 bg-background"
      style={{ position: "relative" }}
      onLayout={(e) => area.set(e.bounds.size)}
    >
      <View
        testID="bg-action"
        role="button"
        focusable
        onPress={() => bgClicks.set(bgClicks() + 1)}
        style={{ padding: 16, marginTop: 80 }}
      >
        <Text>{`bg-clicks:${bgClicks()}`}</Text>
      </View>
      <Text testID="drawer-open-flag">{`drawer-open:${openState()}`}</Text>
      <Text testID="kb-height">{`kb:${kb()}`}</Text>
      <BottomDrawer
        area={area}
        fabBottom={() => 120}
        keyboardHeight={kb}
        onOpenChange={(open) => openState.set(open)}
        hasWorkers={workers}
        body={(m) =>
          m === "followup" ? (
            <View testID="slot-followup" style={{ flex: 1, justifyContent: "space-between", minHeight: 0 }}>
              <Text>Follow-up slot</Text>
              <View testID="slot-followup-bottom" style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
                <Input
                  testID="slot-followup-input"
                  placeholder="Ask"
                  value={draft()}
                  onChange={(e) => draft.set(e.value)}
                  style={{ flex: 1, minHeight: 36 }}
                />
                <View
                  testID="slot-followup-send"
                  role="button"
                  focusable
                  onPress={() => draft.set("")}
                  style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
                >
                  <Text>Send</Text>
                </View>
              </View>
            </View>
          ) : (
            <View testID={`slot-${m}`} style={{ flex: 1 }}>
              <Text>{`${m} slot`}</Text>
            </View>
          )
        }
      />
    </View>
  );
}

mount(() => <Fixture />);
