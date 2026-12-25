import { Scroll, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { tactile } from "../ui/motion";
import { space, type } from "../ui/tokens";
import type { ComposerProps } from "./Composer";

const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;

/** Why something failed, over the input card, in a height that scrolls: the draft or the message that could not go, then a failed stop, the attachments and the queue. */
export function Notes(props: { error: ComposerProps["error"]; busy: ComposerProps["busy"]; stop: () => string | null; attach: () => readonly string[]; queue: () => string | null; room: () => number; gap: () => number; onError: (height: number) => void; onNotes: (height: number) => void }) {
  const line = (testID: string, text: string, onLayout?: (e: { bounds: { size: { height: number } } }) => void) => (
    <Text testID={testID} role="alert" onLayout={onLayout} class="text-destructive" style={{ ...small, fontWeight: type.small.weight }}>
      {text}
    </Text>
  );
  const measured = (e: { bounds: { size: { height: number } } }) => props.onError(e.bounds.size.height);
  return (
    <Scroll testID="composer-notes" style={{ flexShrink: 1, maxHeight: props.room() }} contentStyle={{ gap: props.gap() }}>
      {props.error?.() ? (
        props.busy?.() ? (
          <View testID="composer-busy" role="alert" onLayout={measured} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space(2) }}>
            <Text class="text-destructive" style={{ ...small, fontWeight: type.small.weight }}>
              {t("busy.automation", { name: props.busy()!.name })}
            </Text>
            <View testID="composer-busy-open" role="link" accessibilityLabel={t("busy.open")} onPress={() => props.busy?.()?.open()} hoverStyle={{ opacity: 0.78 }} style={tactile("opacity")}>
              <Text class="text-accent" style={{ ...small, fontWeight: type.smallStrong.weight }}>
                {t("busy.open")}
              </Text>
            </View>
          </View>
        ) : (
          line("composer-error", props.error()!, measured)
        )
      ) : null}
      {props.attach().length || props.queue() !== null || props.stop() !== null ? (
        <View onLayout={(e) => props.onNotes(e.bounds.size.height)} style={{ gap: space(2) }}>
          {props.stop() !== null ? line("stop-error", t("composer.error.stop_failed", { reason: props.stop()! })) : null}
          {props.attach().length ? line("attach-error", props.attach().join("\n")) : null}
          {props.queue() !== null ? line("queue-error", `${t("queue.failed")}\n${props.queue()}`) : null}
        </View>
      ) : null}
    </Scroll>
  );
}
