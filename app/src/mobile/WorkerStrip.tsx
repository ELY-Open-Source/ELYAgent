import { Scroll, Text, token, View, windowSize } from "nsh";
import type { Worker } from "../protocol/Worker";
import { hairline } from "../settings/controls";
import { columnPadX, dim, radius, space, type } from "../ui/tokens";

export type WorkerStripProps = {
  machine: () => string | null;
  session: () => string | null;
  workers: () => readonly Worker[];
  online: () => boolean;
  onOpen: (role: string) => void;
};

/** Fixed single-row horizontal Swarm Worker bar rendered under the phone main-thread header. */
export function WorkerStrip(props: WorkerStripProps) {
  const machine = () => props.machine();
  const session = () => props.session();
  const list = () => props.workers();

  return (
    <>
      {machine() && session() && list().length > 0 ? (
        <Scroll
          horizontal
          scrollbar={false}
          keyboardShouldPersistTaps="handled"
          testID="worker-strip"
          style={{ height: space(8) + space(2), flexShrink: 0 }}
          contentStyle={{
            flexDirection: "row",
            alignItems: "center",
            gap: space(2),
            paddingHorizontal: columnPadX(windowSize().width),
            paddingBottom: space(2),
          }}
        >
          {list().map((w) => {
            const role = w.role.name;
            const active = () => props.online();
            return (
              <View
                testID={`worker-jump:${role}`}
                role="button"
                focusable={active()}
                disabled={!active()}
                hitSlop={6}
                accessibilityLabel={role}
                activeStyle={active() ? { opacity: 0.7 } : undefined}
                focusVisibleStyle={{ backgroundColor: token("muted") }}
                onPress={() => {
                  if (active()) props.onOpen(role);
                }}
                class="bg-card"
                style={{
                  height: space(8),
                  paddingHorizontal: space(3),
                  borderWidth: 1,
                  borderColor: hairline(),
                  borderRadius: radius.control,
                  justifyContent: "center",
                  flexShrink: 0,
                  opacity: active() ? 1 : dim,
                }}
              >
                <Text
                  class="text-muted-foreground"
                  style={{ fontFamily: token("font-mono"), fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight, numberOfLines: 1 }}
                >
                  {role}
                </Text>
              </View>
            );
          })}
        </Scroll>
      ) : null}
    </>
  );
}
