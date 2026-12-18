import { cleanup, computed, createAnimatedValue, effect, keymap, reduceMotion, Scroll, signal, Text, token, untracked, View, type ScrollRef } from "nsh";
import { t } from "nsh/i18n";
import type { Command } from "../protocol/Command";
import type { FileEntry } from "../protocol/FileEntry";
import type { FileMatches } from "../protocol/FileMatches";
import { hairline, rowFocus, rowHover } from "../settings/controls";
import { Spinner } from "../ui/kit";
import { duration, fade, nudge, slide } from "../ui/motion";
import { row, space, type } from "../ui/tokens";

/** What the text asks a menu for: a "/" word alone at the start, or an "@" word at its end, from `start`. */
export type Trigger = { kind: "command" | "file"; query: string; start: number };

export function trigger(text: string): Trigger | null {
  const slash = /^\/(\S*)$/.exec(text);
  if (slash) return { kind: "command", query: slash[1], start: 0 };
  const at = /(^|\s)@([^\s@]*)$/.exec(text);
  return at ? { kind: "file", query: at[2], start: at.index + at[1].length } : null;
}

/** The most rows a menu shows. */
const ROWS = 8;

const rank = (name: string, query: string) => {
  const at = name.toLowerCase().indexOf(query.toLowerCase());
  return at < 0 ? -1 : at === 0 ? 0 : 1;
};

export function matchCommands(list: readonly Command[], query: string): Command[] {
  return list
    .map((c) => ({ c, r: rank(c.name, query) }))
    .filter((m) => m.r >= 0)
    .sort((a, b) => a.r - b.r)
    .slice(0, ROWS)
    .map((m) => m.c);
}

/** Core's matches in its order, files only, without those already attached. */
export function matchFiles(list: readonly FileEntry[], taken: ReadonlySet<string>): string[] {
  return list.filter((f) => !f.dir && !taken.has(f.path)).slice(0, ROWS).map((f) => f.path);
}

type Row = { value: string; label: string; detail?: string };

/** The "/" or "@" menu over the input: arrows move, Return or Tab picks, Escape closes. */
export function Suggest(props: {
  trigger: () => Trigger;
  commands: () => readonly Command[];
  /** Asks Core for the session folder's best matches; called for each query the "@" menu shows. */
  files: (query: string) => Promise<FileMatches>;
  /** Paths already attached, left out of the "@" menu. */
  taken: () => ReadonlySet<string>;
  onPick: (kind: Trigger["kind"], value: string) => void;
  onClose: () => void;
  /** True while the input has the focus: only then the menu takes the arrows, Return, Tab and Escape. */
  keys: () => boolean;
  /** The height, in points, the rows may take before they scroll. */
  room: () => number;
  /** On a tight screen with the keyboard up the menu drops its heading. */
  compact: () => boolean;
}) {
  const kind = untracked(() => props.trigger().kind);
  const listed = signal<{ query: string; entries: readonly FileEntry[] } | "loading" | "failed">(kind === "file" ? "loading" : { query: "", entries: [] });
  let asked = 0;
  if (kind === "file") {
    effect(() => {
      const query = props.trigger().query;
      const ask = ++asked;
      untracked(() => props.files(query)).then(
        (found) => {
          if (ask === asked) listed.set({ query, entries: found.entries });
        },
        (e) => {
          console.error(`composer: finding files for @${query} failed: ${e}`);
          if (ask === asked) listed.set("failed");
        },
      );
    });
  }
  const rows = computed<Row[]>(() => {
    const q = props.trigger().query;
    if (kind === "command") return matchCommands(props.commands(), q).map((c) => ({ value: c.name, label: `/${c.name}`, detail: c.description }));
    const l = listed();
    return typeof l === "string" ? [] : matchFiles(l.entries, props.taken()).map((p) => ({ value: p, label: p }));
  });
  const at = signal(0);
  const current = () => Math.min(at(), Math.max(0, rows().length - 1));
  const pick = (i: number) => {
    const r = rows()[i];
    const l = listed();
    const stale = kind === "file" && (typeof l === "string" || l.query !== props.trigger().query);
    if (r && !stale) props.onPick(kind, r.value);
  };
  let list: ScrollRef | undefined;
  const view = { top: 0, height: 0 };
  const step = (d: number) => {
    const n = rows().length;
    if (!n) return;
    const i = (current() + d + n) % n;
    at.set(i);
    const y = i * row.text;
    if (y < view.top) list?.scrollTo({ y, animated: false });
    else if (y + row.text > view.top + view.height) list?.scrollTo({ y: y + row.text - view.height, animated: false });
  };
  effect(() => {
    if (!props.keys()) return;
    const off = keymap.bind(
      {
        up: () => step(-1),
        down: () => step(1),
        enter: () => pick(current()),
        tab: () => pick(current()),
        escape: () => props.onClose(),
      },
      { when: "always" },
    );
    cleanup(off);
  });
  const note = () => {
    const l = listed();
    if (l === "loading") return t("composer.mention.loading");
    if (l === "failed") return t("composer.mention.failed");
    return rows().length ? null : t(kind === "command" ? "composer.commands.empty" : "composer.mention.empty");
  };
  const reveal = createAnimatedValue(0);
  void (reduceMotion() ? fade(reveal, 1) : slide(reveal, 1, duration("indicator")));
  const small = { fontSize: type.small.size, lineHeight: type.small.line };
  return (
    <View
      testID={`composer-suggest:${kind}`}
      role="list"
      accessibilityLabel={t(kind === "command" ? "composer.commands" : "composer.mention")}
      style={{ paddingBottom: space(1), borderBottomWidth: 1, borderColor: hairline(), opacity: reveal, translate: reduceMotion() ? undefined : [0, nudge(reveal)] }}
    >
      {props.compact() ? null : (
        <Text class="text-muted-foreground" style={{ ...small, fontWeight: type.smallStrong.weight, height: row.text - space(2) }}>
          {t(kind === "command" ? "composer.commands" : "composer.mention")}
        </Text>
      )}
      {note() !== null ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), height: row.text }}>
          {listed() === "loading" ? <Spinner size="small" label={t("composer.mention.loading")} /> : null}
          <Text testID="composer-suggest-note" class={listed() === "failed" ? "text-destructive" : "text-muted-foreground"} style={small}>
            {note()!}
          </Text>
        </View>
      ) : null}
      <Scroll
        testID="composer-suggest-rows"
        ref={(r) => (list = r)}
        onLayout={(e) => (view.height = e.bounds.size.height)}
        onScroll={(e) => {
          view.top = e.offset.y;
          view.height = e.size.height;
        }}
        style={{ flexShrink: 1, maxHeight: Math.max(row.text, props.room()) }}
      >
      <Each of={rows()} key={(r) => r.value}>
        {(r, i) => (
          <View
            testID={`suggest:${r().value}`}
            role="button"
            accessibilityLabel={r().label}
            accessibilityState={{ selected: i() === current() }}
            onMouseEnter={() => at.set(i())}
            onPress={() => pick(i())}
            hoverStyle={{ backgroundColor: rowHover() }}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space(3),
              height: row.text,
              paddingHorizontal: space(2),
              marginHorizontal: -space(2),
              backgroundColor: i() === current() ? rowFocus() : "transparent",
            }}
          >
            <Text class="text-foreground" style={{ ...small, flexShrink: 0, maxWidth: "60%", fontFamily: token("font-mono"), numberOfLines: 1 }}>
              {r().label}
            </Text>
            {r().detail ? (
              <Text class="text-muted-foreground" style={{ ...small, flex: 1, minWidth: 0, numberOfLines: 1 }}>
                {r().detail!}
              </Text>
            ) : null}
          </View>
        )}
      </Each>
      </Scroll>
    </View>
  );
}
