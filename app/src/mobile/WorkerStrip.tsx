import { reduceMotion, Scroll, Text, token, View, windowSize } from "nsh";
import type { Worker } from "../protocol/Worker";
import { workerBarShareId } from "../session/model";
import { hairline } from "../settings/controls";
import { curve, duration } from "../ui/motion";
import { columnPadX, dim, radius, space, type } from "../ui/tokens";

export type WorkerStripProps = {
  machine: () => string | null;
  session: () => string | null;
  workers: () => readonly Worker[];
  /** Currently open Worker overlay role, which drops sharedElement here to avoid duplicate keys. */
  activeWorker?: () => string | null;
  online: () => boolean;
  onOpen: (role: string, shareKey: string) => void;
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
            const shareKey = () => workerBarShareId(machine()!, session()!, role);
            const share = () => (reduceMotion() || props.activeWorker?.() === role ? undefined : shareKey());
            const transition = () => (reduceMotion() ? null : curve(duration("sheet")));
            const active = () => props.online();
            const label = () => (
              <Text
                class="text-muted-foreground"
                style={{ fontFamily: token("font-mono"), fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight, numberOfLines: 1 }}
              >
                {role}
              </Text>
            );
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
                  if (!active()) return;
                  props.onOpen(role, shareKey());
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
                {share() ? (
                  <View sharedElement={share()} sharedTransition={transition()} style={{ overflow: "hidden" }}>
                    {label()}
                  </View>
                ) : (
                  label()
                )}
              </View>
            );
          })}
        </Scroll>
      ) : null}
    </>
  );
}
