import { cleanup, effect, inputModality, keymap, signal, Text, token, View, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { COMMANDS, recordKey, SEND_KEYS, sendLabel, type CommandId, type Shortcuts } from "../commands/shortcuts";
import { escapeLayer } from "../ui/escape";
import { radius, row, space, type } from "../ui/tokens";
import { ActionKey, hairline, rowHover, SegmentedPill, SettingsGroup, SettingsRow } from "./controls";

/** The shortcuts page: each command with its keystroke; a press on the key box records the next key press; a box without one is blank until the pointer is on its row or the keyboard on it. */
export function ShortcutsPage(props: { shortcuts: Shortcuts; label: (id: CommandId) => string }) {
  const s = props.shortcuts;
  const note = signal<{ text: string; error: boolean } | null>(null);
  const small = { fontSize: type.small.size, lineHeight: type.small.line };

  const stop = () => s.recording.set(null);
  effect(() => {
    if (s.recording() !== null) escapeLayer({ close: stop, text: true });
  });
  cleanup(stop);
  const start = (id: CommandId, ref: ViewRef | undefined) => {
    note.set(null);
    s.recording.set(id);
    ref?.focus();
  };
  /** Says which command, or the send key, lost `keys` to the one just set. */
  const moved = (from: CommandId | "send" | null, keys: string) =>
    note.set(from === null ? null : { text: t("settings.shortcuts.moved", { keys, command: from === "send" ? t("settings.shortcuts.send") : props.label(from) }), error: false });
  const take = (id: CommandId, e: Parameters<typeof recordKey>[0]) => {
    const got = recordKey(e);
    if ("wait" in got) return;
    if ("cancel" in got) return stop();
    if ("clear" in got) {
      s.assign(id, null);
      return stop();
    }
    if ("error" in got) {
      note.set({ text: got.error === "reserved" ? t("settings.shortcuts.reserved", { keys: got.keys }) : t("settings.shortcuts.modifier"), error: true });
      return;
    }
    const send = s.send();
    const from = s.assign(id, got.keys);
    moved(s.send() === send ? from : "send", keymap.label(got.keys));
    stop();
  };

  return (
    <View testID="settings-shortcuts" style={{ gap: space(3) }}>
      {s.sendError() !== null ? (
        <Text testID="shortcuts-send-error" class="text-destructive" style={small}>
          {t("settings.shortcuts.failed", { reason: s.sendError()! })}
        </Text>
      ) : null}
      {note() !== null || s.error() !== null ? (
        <Text testID="shortcuts-note" class={s.error() !== null || note()!.error ? "text-destructive" : "text-muted-foreground"} style={small}>
          {s.error() !== null ? t("settings.shortcuts.failed", { reason: s.error()! }) : note()!.text}
        </Text>
      ) : null}
      <SettingsGroup>
        <SettingsRow testID="shortcut-row:send" label={t("settings.shortcuts.send")}>
          <SegmentedPill indicatorTestID="shortcut-send-pill" items={SEND_KEYS.map((k) => ({ id: k, label: () => sendLabel(k), testID: `shortcut-send:${k}` }))} value={s.send} onChange={(k) => moved(s.setSend(k), sendLabel(k))} />
        </SettingsRow>
        {COMMANDS.map((id) => {
          let ref: ViewRef | undefined;
          const live = () => s.recording() === id;
          const keys = () => s.keys(id);
          const hovered = signal(false);
          const focused = signal(false);
          const blank = () => keys() === null && !live() && !hovered() && !(focused() && inputModality() === "keyboard");
          return (
            <View onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}>
              <SettingsRow testID={`shortcut-row:${id}`} label={props.label(id)}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), flexShrink: 1, minWidth: 0 }}>
                  {s.broken()[id] !== undefined ? (
                    <Text testID={`shortcut-broken:${id}`} class="text-destructive" style={{ ...small, flexShrink: 1, minWidth: 0, numberOfLines: 1 }}>
                      {t("settings.shortcuts.failed", { reason: s.broken()[id]! })}
                    </Text>
                  ) : null}
                  <View
                    ref={(r) => (ref = r)}
                    testID={`shortcut:${id}`}
                    role="button"
                    focusable
                    accessibilityLabel={t("settings.shortcuts.field", { command: props.label(id) })}
                    accessibilityValue={{ text: live() ? t("settings.shortcuts.recording") : keys() !== null ? keymap.label(keys()!) : t("settings.shortcuts.none") }}
                    onPress={() => (live() ? stop() : start(id, ref))}
                    onKeyDown={(e) => {
                      if (live()) take(id, e);
                    }}
                    onFocus={() => focused.set(true)}
                    onBlur={() => {
                      focused.set(false);
                      if (live()) stop();
                    }}
                    captureKeys={live() ? "all" : "none"}
                    hoverStyle={{ backgroundColor: rowHover() }}
                    focusVisibleStyle={{ borderColor: token("ring") }}
                    style={{
                      minWidth: space(20),
                      height: row.text,
                      paddingHorizontal: space(2),
                      alignItems: "center",
                      justifyContent: "center",
                      borderWidth: 1,
                      borderRadius: radius.key,
                      borderColor: live() ? token("ring") : blank() ? "transparent" : hairline(),
                    }}
                  >
                    {blank() ? null : (
                      <Text class={keys() === null && !live() ? "text-muted-foreground" : "text-foreground"} style={{ ...small, ...(keys() === null || live() ? null : { fontFamily: token("font-mono") }), numberOfLines: 1 }}>
                        {live() ? t("settings.shortcuts.recording") : keys() !== null ? keymap.label(keys()!) : t("settings.shortcuts.set")}
                      </Text>
                    )}
                  </View>
                </View>
              </SettingsRow>
            </View>
          );
        })}
      </SettingsGroup>
      <View style={{ flexDirection: "row" }}>
        <ActionKey
          testID="shortcuts-reset"
          label={t("settings.shortcuts.reset")}
          onPress={() => {
            stop();
            note.set(null);
            s.reset();
          }}
        />
      </View>
    </View>
  );
}
