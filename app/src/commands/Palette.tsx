import { cleanup, computed, effect, keymap, reduceMotion, Scroll, signal, Text, token, untracked, View, type ScrollRef } from "nsh";
import { t } from "nsh/i18n";
import { failureText } from "../panel/files";
import { hairline, rowFocus, rowHover } from "../settings/controls";
import { escapeLayer, modalOpen } from "../ui/escape";
import { Input, PlainDialog } from "../ui/kit";
import { radius, row, space, type } from "../ui/tokens";
import { COMMANDS, type CommandId, type Shortcuts } from "./shortcuts";

/** What a command is called now, whether it can run now, and what it does. */
export type Command = { label: () => string; can: () => boolean; run: () => void };
export type Commands = Readonly<Record<CommandId, Command>>;

const ROOM = 8;
/** The widest the palette gets. */
const WIDTH = 576;

/** Binds each command's keystroke from the table while no dialog is open and no keystroke is being recorded; a key runs its command only when it can run, and a keystroke that cannot bind is kept in the table's `broken`. */
export function bindCommands(commands: Commands, shortcuts: Shortcuts) {
  effect(() => {
    if (modalOpen() || shortcuts.recording() !== null) return;
    const broken: Partial<Record<CommandId, string>> = {};
    for (const id of COMMANDS) {
      const keys = shortcuts.keys(id);
      if (keys === null) continue;
      try {
        cleanup(keymap.bind(keys, () => (commands[id].can() ? commands[id].run() : undefined)));
      } catch (e) {
        console.error(`shortcuts: binding ${keys} to ${id} failed: ${e}`);
        broken[id] = failureText(e);
      }
    }
    untracked(() => shortcuts.broken.set(broken));
  });
}

/** The command palette: a field that filters the commands that can run now and their list, over a plain scrim; arrows and Return run the chosen one. */
export function CommandPalette(props: { open: () => boolean; commands: Commands; shortcuts: Shortcuts; onClose: () => void }) {
  const query = signal("");
  /** The rows last shown: a closed palette fades out with them and follows no command. */
  let last: CommandId[] = [];
  const rows = computed(() => {
    if (!props.open()) return last;
    const q = query().trim().toLowerCase();
    return (last = COMMANDS.filter((id) => id !== "palette" && props.commands[id].can() && props.commands[id].label().toLowerCase().includes(q)));
  });
  /** The chosen command and its label then: it changes only when the user types, moves or points, and Return runs nothing once the label changed. */
  const pick = signal<{ id: CommandId; label: string } | null>(null);
  const chosen = () => pick()?.id ?? null;
  const choose = (id: CommandId | undefined) => pick.set(id === undefined ? null : { id, label: props.commands[id].label() });
  /** What of the list shows; no height until an opened list is laid out, at its top. */
  const view = { top: 0, height: 0 };
  effect(() => {
    if (!props.open()) return;
    untracked(() => {
      Object.assign(view, { top: 0, height: 0 });
      query.set("");
      choose(rows()[0]);
    });
    escapeLayer({ close: props.onClose, text: true, modal: true });
    const keys = props.shortcuts.keys("palette");
    if (keys !== null) cleanup(keymap.bind(keys, props.onClose, { when: "always" }));
  });
  const run = (id: CommandId | null, label: string) => {
    if (id === null || !rows().includes(id) || !props.commands[id].can() || props.commands[id].label() !== label) return;
    props.onClose();
    props.commands[id].run();
  };
  let list: ScrollRef | undefined;
  const step = (d: number) => {
    const n = rows().length;
    if (!n) return;
    const i = rows().indexOf(chosen()!);
    choose(rows()[i < 0 ? (d > 0 ? 0 : n - 1) : (i + d + n) % n]);
  };
  effect(() => {
    const i = rows().indexOf(chosen()!);
    if (i < 0) return;
    const y = i * row.text;
    untracked(() => {
      if (view.height === 0) return;
      if (y < view.top) list?.scrollTo({ y, animated: false });
      else if (y + row.text > view.top + view.height) list?.scrollTo({ y: y + row.text - view.height, animated: false });
    });
  });
  effect(() => {
    if (!props.open()) return;
    cleanup(keymap.bind({ up: () => step(-1), down: () => step(1) }, { when: "always" }));
  });
  const small = { fontSize: type.small.size, lineHeight: type.small.line };
  return (
    <PlainDialog
      open={props.open()}
      animation={reduceMotion() ? "none" : "fade"}
      accessibilityLabel={t("palette.title")}
      onCancel={props.onClose}
      backdropTestID="palette-backdrop"
      backdropStyle={{ backgroundColor: `${token("background").slice(0, 7)}BF` }}
      class="bg-card"
      style={{ width: "100%", maxWidth: WIDTH, alignSelf: "center", marginVertical: "auto", borderWidth: 1, borderColor: hairline(), borderRadius: radius.panel }}
    >
      <View testID="palette" style={{ gap: space(2), padding: space(2) }}>
        <Input
          testID="palette-field"
          submitBehavior="submit"
          autoFocus
          accessibilityLabel={t("palette.field")}
          placeholder={t("palette.field")}
          value={query()}
          onChange={(e) => {
            query.set(e.value);
            choose(rows()[0]);
          }}
          onSubmit={() => run(chosen(), pick()?.label ?? "")}
          class="text-foreground"
          style={{
            fontSize: type.body.size,
            lineHeight: type.body.line,
            height: row.control,
            paddingHorizontal: space(2),
            borderWidth: 1,
            borderColor: hairline(),
            borderRadius: radius.control,
            placeholderColor: token("muted-foreground"),
            caretColor: token("ring"),
          }}
        />
        {rows().length === 0 ? (
          <Text testID="palette-empty" class="text-muted-foreground" style={{ ...small, height: row.text, paddingHorizontal: space(2) }}>
            {t("palette.empty")}
          </Text>
        ) : null}
        <Scroll
          testID="palette-rows"
          ref={(r) => (list = r)}
          onLayout={(e) => (view.height = e.bounds.size.height)}
          onScroll={(e) => {
            view.top = e.offset.y;
            view.height = e.size.height;
          }}
          style={{ maxHeight: row.text * ROOM }}
        >
          <Each of={rows()} key={(id) => id}>
            {(id) => {
              const keys = () => props.shortcuts.keys(id());
              const on = () => chosen() === id();
              return (
                <View
                  testID={`palette:${id()}`}
                  role="button"
                  accessibilityLabel={props.commands[id()].label()}
                  accessibilityState={{ selected: on() }}
                  onMouseMove={() => choose(id())}
                  onPress={() => run(id(), props.commands[id()].label())}
                  hoverStyle={{ backgroundColor: rowHover() }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space(3),
                    height: row.text,
                    paddingHorizontal: space(2),
                    borderRadius: radius.control,
                    backgroundColor: on() ? rowFocus() : "transparent",
                  }}
                >
                  <Text class="text-foreground" style={{ ...small, flex: 1, minWidth: 0, numberOfLines: 1 }}>
                    {props.commands[id()].label()}
                  </Text>
                  {keys() !== null ? (
                    <Text class="text-muted-foreground" style={{ ...small, fontFamily: token("font-mono"), numberOfLines: 1 }}>
                      {keymap.label(keys()!)}
                    </Text>
                  ) : null}
                </View>
              );
            }}
          </Each>
        </Scroll>
      </View>
    </PlainDialog>
  );
}
