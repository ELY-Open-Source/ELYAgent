import { mount, signal, Text, View } from "nsh";
import { space, type } from "../ui/tokens";
import { FloatPanel } from "./FloatPanel";

function Fixture() {
  const area = signal({ width: 0, height: 0 });
  const clicks = signal(0);

  return (
    <View testID="fixture" class="flex-1 bg-background" style={{ position: "relative" }} onLayout={(e) => area.set(e.bounds.size)}>
      <View style={{ padding: space(6), gap: space(3) }}>
        <View testID="bg-action" role="button" focusable onPress={() => clicks.set(clicks() + 1)}>
          <Text class="text-foreground" style={{ fontSize: type.body.size }}>{`bg-clicks:${clicks()}`}</Text>
        </View>
      </View>
      <FloatPanel
        area={area}
        followup={() => (
          <View testID="slot-followup">
            <Text class="text-foreground" style={{ fontSize: type.body.size }}>Follow-up slot</Text>
          </View>
        )}
        files={() => (
          <View testID="slot-files">
            <Text class="text-foreground" style={{ fontSize: type.body.size }}>Files slot</Text>
          </View>
        )}
      />
    </View>
  );
}

mount(() => <Fixture />);
