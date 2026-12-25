import { cleanup, computed, effect, keymap, platform, reduceMotion, Scroll, signal, Text, token, untracked, View, type ScrollRef } from "nsh";
import { t } from "nsh/i18n";
import { failureText } from "../panel/files";
import { hairline, rowFocus, rowHover } from "../settings/controls";
import { escapeLayer, modalOpen } from "../ui/escape";
import { Input, PlainDialog } from "../ui/kit";
import { radius, row, space, type } from "../ui/tokens";
import { folderName } from "../session/model";
import { JUMPS } from "./jump";
import type { Listed } from "./recent";
import { COMMANDS, DEFAULT_KEYS, type CommandId, type Shortcuts } from "./shortcuts";

/** What a command is called now, whether it can run now, and what it does. */
export type Command = { label: () => string; can: () => boolean; run: () => void };
export type Commands = Readonly<Record<CommandId, Command>>;

const ROOM = 8;
/** How many sessions the palette lists before anything is typed, and at most. */
const RECENT = 5;
const MOST = 50;
/** The widest the palette gets. */
const WIDTH = 576;

/** Binds each command's keystroke from the table, and Ctrl/Cmd with each digit no command has to `jump`, while no dialog is open and no keystroke is being recorded; a key runs its command only when it can run, Alt and an arrow go back and forward and Ctrl+Tab goes between sessions from a text field too, as in a browser; and a keystroke that cannot bind is kept in the table's `broken`. */
export function bindCommands(commands: Commands, shortcuts: Shortcuts, jump?: (n: number) => void) {
  effect(() => {
    if (modalOpen() || shortcuts.recording() !== null) return;
    const broken: Partial<Record<CommandId, string>> = {};
    for (const id of COMMANDS) {
      const keys = shortcuts.keys(id);
      if (keys === null) continue;
      try {
        const over = keys === DEFAULT_KEYS[id] && (id === "next_session" || id === "previous_session" || (platform.os !== "macos" && (id === "back" || id === "forward")));
        cleanup(keymap.bind(keys, () => (commands[id].can() ? commands[id].run() : undefined), over ? { when: "always", overFocused: true } : undefined));
      } catch (e) {
        console.error(`shortcuts: binding ${keys} to ${id} failed: ${e}`);
        broken[id] = failureText(e);
      }
    }
    for (let n = 1; jump && n <= JUMPS; n++) if (!shortcuts.holder(`mod+${n}`)) cleanup(keymap.bind(`mod+${n}`, () => jump(n)));
    untracked(() => shortcuts.broken.set(broken));
  });
}

/** A row of the palette: a command, or a session with its folder. */
type Item = { key: string; label: () => string; can: () => boolean; run: () => void; hint: () => string | null; keys: () => string | null };
/** A row, or the title over a group's rows. */
type Line = { key: string; item: Item | null; title: () => string };

/** The sessions the palette offers and what choosing one does. */
export type PaletteSessions = { recent: () => readonly Listed[]; find: (query: string) => readonly Listed[]; open: (machine: string, session: string) => void };

/** The command palette: a field over the sessions and the commands that can run now, the last used sessions first and, once something is typed, those whose title matches; arrows and Return run the chosen row. */
export function CommandPalette(props: { open: () => boolean; commands: Commands; shortcuts: Shortcuts; sessions?: PaletteSessions; onClose: () => void }) {
  const query = signal("");
  /** The lines last shown: a closed palette fades out with them and follows nothing. */
  let last: Line[] = [];
  const lines = computed(() => {
    if (!props.open()) return last;
    const q = query().trim();
    const hits = (q ? props.sessions?.find(q).slice(0, MOST) : props.sessions?.recent().slice(0, RECENT)) ?? [];
    const sessions = hits.map(({ machine, session }): Item => ({ key: `session:${machine}:${session.id}`, label: () => session.title, can: () => true, run: () => props.sessions!.open(machine, session.id), hint: () => folderName(session.dir), keys: () => null }));
    const commands = COMMANDS.filter((id) => id !== "palette" && props.commands[id].can() && props.commands[id].label().toLowerCase().includes(q.toLowerCase())).map((id): Item => ({ key: id, ...props.commands[id], hint: () => null, keys: () => props.shortcuts.keys(id) }));
    const group = (key: string, title: () => string, items: Item[]): Line[] => (items.length ? [{ key: `group:${key}`, item: null, title }, ...items.map((item) => ({ key: item.key, item, title }))] : []);
    const listed = group("commands", () => t("palette.commands"), commands);
    // Commands alone need no title.
    return (last = sessions.length ? [...group(q ? "sessions" : "recent", () => t(q ? "palette.sessions" : "palette.recent"), sessions), ...listed] : listed.slice(1));
  });
  const rows = computed(() => lines().flatMap((l) => l.item ?? []));
  const found = (key: string | null) => rows().find((r) => r.key === key);
  /** The chosen row and its label then: it changes only when the user types, moves or points, and Return runs nothing once the label changed. */
  const pick = signal<{ key: string; label: string } | null>(null);
  const chosen = () => pick()?.key ?? null;
  const choose = (item: Item | undefined) => pick.set(item ? { key: item.key, label: item.label() } : null);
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
  const run = (key: string | null, label: string) => {
    const item = found(key);
    if (!item || !item.can() || item.label() !== label) return;
    props.onClose();
    item.run();
  };
  let list: ScrollRef | undefined;
  const step = (d: number) => {
    const n = rows().length;
    if (!n) return;
    const i = rows().findIndex((r) => r.key === chosen());
    choose(rows()[i < 0 ? (d > 0 ? 0 : n - 1) : (i + d + n) % n]);
  };
  effect(() => {
    const i = lines().findIndex((l) => l.item && l.key === chosen());
    if (i < 0) return;
    const y = i * row.text;
    // The first row shows with the title over it.
    const top = rows()[0].key === chosen() ? 0 : y;
    untracked(() => {
      if (view.height === 0) return;
      if (top < view.top) list?.scrollTo({ y: top, animated: false });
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
          <Each of={lines()} key={(l) => l.key}>
            {(line) => {
              if (!untracked(line).item)
                return (
                  <Text testID={`palette-${untracked(line).key}`} role="header" class="text-muted-foreground" style={{ ...small, height: row.text, paddingHorizontal: space(2), paddingTop: (row.text - type.small.line) / 2 }}>
                    {line().title()}
                  </Text>
                );
              const item = () => line().item!;
              const on = () => chosen() === item().key;
              return (
                <View
                  testID={`palette:${item().key}`}
                  role="button"
                  accessibilityLabel={item().hint() === null ? item().label() : `${item().label()}, ${item().hint()}`}
                  accessibilityState={{ selected: on() }}
                  onMouseMove={() => choose(item())}
                  onPress={() => run(item().key, item().label())}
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
                    {item().label()}
                  </Text>
                  {item().hint() !== null ? (
                    <Text class="text-muted-foreground" style={{ ...small, flexShrink: 1, maxWidth: "40%", numberOfLines: 1 }}>
                      {item().hint()!}
                    </Text>
                  ) : null}
                  {item().keys() !== null ? (
                    <Text class="text-muted-foreground" style={{ ...small, fontFamily: token("font-mono"), numberOfLines: 1 }}>
                      {keymap.label(item().keys()!)}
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
