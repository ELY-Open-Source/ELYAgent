import { computed, createAnimatedValue, effect, platform, reduceMotion, Scroll, signal, Text, token, View } from "nsh";
import { t } from "nsh/i18n";
import { sendKeys, type SendKey } from "../commands/shortcuts";
import type { QueueAction } from "../protocol/QueueAction";
import type { Queued } from "../protocol/Queued";
import { ActionKey, hairline, IconKey } from "../settings/controls";
import { Input } from "../ui/kit";
import { duration, fade, nudge, slide, tactile } from "../ui/motion";
import { chatColumn } from "../ui/chatWidth";
import { lines, radius, row, space, type } from "../ui/tokens";
import type { QueueEdit } from "./state";

export type QueueProps = {
  items: () => readonly Queued[];
  running: () => boolean;
  online: () => boolean;
  /** The agent takes a message into its running turn. */
  steers: () => boolean;
  /** Starts a change; the caller keeps the session's one change in flight and its error, so both outlive the cards. */
  onAction: (id: string, action: QueueAction) => void;
  /** True while a change of this session's queue is on its way. */
  busy: () => boolean;
  /** The message being edited and its unsaved text, kept by the caller per session. */
  editing: () => QueueEdit | null;
  onEditing: (next: QueueEdit | null) => void;
  /** The height the list may take before it scrolls, in points. */
  room: () => number;
  /** On a compact height only the message being edited shows, without the heading. */
  compact: () => boolean;
  /** The desktop's send key, which saves the edit (null: return types a line break). */
  sendKey: () => SendKey | null;
};

const INSET = platform.desktop ? space(3) : space(4);

/** The messages waiting for the turn to end, as cards over the input: edit, move, remove, or send one now. */
export function Queue(props: QueueProps) {
  const editing = props.editing;
  const act = props.onAction;
  const busy = props.busy;
  const off = () => busy() || !props.online();
  const save = () => {
    const e = editing();
    if (e && !off() && e.text.trim()) act(e.id, { kind: "edit", text: e.text });
  };
  const reveal = createAnimatedValue(0);
  void (reduceMotion() ? fade(reveal, 1) : slide(reveal, 1, duration("sheet")));
  return (
    <View
      testID="queue"
      class="bg-card"
      style={{
        ...chatColumn(),
        borderWidth: 1,
        borderColor: hairline(),
        borderRadius: radius.panel,
        padding: props.compact() ? space(2) : INSET,
        gap: space(2),
        opacity: reveal,
        translate: reduceMotion() ? undefined : [0, nudge(reveal)],
      }}
    >
      {props.compact() ? null : (
        <Text class="text-muted-foreground" style={{ fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}>
          {t("queue.title", { n: props.items().length })}
        </Text>
      )}
      <Scroll testID="queue-list" style={{ flexShrink: 1, maxHeight: Math.max(row.text, props.room()) }} contentStyle={{ gap: space(2) }}>
      <Each of={props.compact() ? props.items().filter((q) => q.id === editing()?.id) : props.items()} key={(q) => q.id}>
        {(item, index) => {
          const id = item().id;
          const open = computed(() => editing()?.id === id);
          const focused = signal(false);
          const hovered = signal(false);
          effect(() => {
            if (!open()) focused.set(false);
          });
          const returns = sendKeys(props.sendKey, focused, save);
          return (
            <View testID={`queue-item:${id}`} onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)} style={{ gap: space(1), paddingTop: index() ? space(2) : 0 }}>
              {open() ? (
                <View style={{ gap: space(2) }}>
                  <Input
                    testID={`queue-input:${id}`}
                    multiline
                    accessibilityLabel={t("queue.edit")}
                    value={editing()?.text ?? ""}
                    disabled={off()}
                    submitBehavior={returns()}
                    onSubmit={save}
                    onFocus={() => focused.set(true)}
                    onBlur={() => focused.set(false)}
                    onChange={(e) => props.onEditing({ id, text: e.value, was: editing()?.was ?? item().text })}
                    class="text-card-foreground"
                    style={{ fontSize: type.body.size, lineHeight: type.body.line, minHeight: type.body.line * lines.min, maxHeight: type.body.line * lines.max, caretColor: token("ring") }}
                  />
                  <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space(2) }}>
                    <ActionKey testID={`queue-discard:${id}`} label={t("queue.discard")} insideCard disabled={busy()} onPress={() => props.onEditing(null)} />
                    <ActionKey
                      testID={`queue-save:${id}`}
                      label={t("queue.save")}
                      insideCard
                      disabled={off() || !(editing()?.text.trim())}
                      onPress={save}
                    />
                  </View>
                </View>
              ) : (
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space(1), rowGap: space(1) }}>
                  <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 160, minWidth: 0, gap: space(0.5) }}>
                    <Text testID={`queue-text:${id}`} class="text-card-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, numberOfLines: 2 }}>
                      {item().text}
                    </Text>
                    {item().files?.length ? (
                      <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                        {t("queue.files", { n: item().files!.length })}
                      </Text>
                    ) : null}
                  </View>
                  <View focusWithinStyle={{ opacity: 1 }} style={{ flexDirection: "row", alignItems: "center", gap: space(1), marginLeft: "auto", opacity: !platform.desktop || hovered() ? 1 : 0, ...tactile("opacity") }}>
                  <IconKey testID={`queue-up:${id}`} glyph="chevronUp" label={t("queue.up")} disabled={off() || index() === 0} onPress={() => act(id, { kind: "move", to: index() - 1 })} />
                  <IconKey
                    testID={`queue-down:${id}`}
                    glyph="chevronDown"
                    label={t("queue.down")}
                    disabled={off() || index() === props.items().length - 1}
                    onPress={() => act(id, { kind: "move", to: index() + 1 })}
                  />
                  <IconKey testID={`queue-edit:${id}`} glyph="edit" label={t("queue.edit")} disabled={off() || editing() !== null} onPress={() => props.onEditing({ id, text: item().text, was: item().text })} />
                  <IconKey testID={`queue-remove:${id}`} glyph="trash" label={t("queue.remove")} disabled={off()} onPress={() => act(id, { kind: "cancel" })} />
                  {props.running() && props.steers() ? <ActionKey testID={`queue-steer:${id}`} label={t("composer.queue.steer")} insideCard disabled={off()} onPress={() => act(id, { kind: "steer" })} /> : null}
                  <ActionKey
                    testID={`queue-send:${id}`}
                    label={t(props.running() ? "queue.stop_send" : "queue.send_now")}
                    insideCard
                    disabled={off()}
                    onPress={() => act(id, { kind: "send" })}
                  />
                  </View>
                </View>
              )}
            </View>
          );
        }}
      </Each>
      </Scroll>
    </View>
  );
}
