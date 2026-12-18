import { cleanup, computed, createAnimatedValue, effect, keymap, reduceMotion, Scroll, signal, Text, token, untracked, View, type ScrollRef } from "nsh";
import { t } from "nsh/i18n";
import type { Command } from "../protocol/Command";
import type { FileEntry } from "../protocol/FileEntry";
import type { FileMatches } from "../protocol/FileMatches";
import { hairline, rowFocus, rowHover } from "../settings/controls";
import { Spinner } from "../ui/kit";
import { duration, fade, nudge, slide } from "../ui/motion";
import { row, space, type } from "../ui/tokens";

/** What the text asks a menu for: a "/" word alone at the start, or an "@" word that starts the text or follows a space and reaches the caret; the word runs from `start` to `end`. */
export type Trigger = { kind: "command" | "file"; query: string; start: number; end: number };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Where the text writes `paths`: a file as a whole `@path` word, a folder (ending in "/") as the start of one; longer paths claim their text first. */
export function spans(text: string, paths: readonly string[]): { path: string; start: number; end: number }[] {
  const taken = new Uint8Array(text.length);
  const out: { path: string; start: number; end: number }[] = [];
  for (const p of [...new Set(paths)].sort((x, y) => y.length - x.length)) {
    for (const m of text.matchAll(new RegExp(`(^|\\s)@${escape(p)}${p.endsWith("/") ? "" : "(?=\\s|$)"}`, "g"))) {
      const a = m.index! + m[1].length;
      const b = a + 1 + p.length;
      if (taken[a] || taken[b - 1]) continue;
      taken.fill(1, a, b);
      out.push({ path: p, start: a, end: b });
    }
  }
  return out;
}

const run = (text: string, from: number) => {
  const re = /\S*/y;
  re.lastIndex = from;
  return from + re.exec(text)![0].length;
};

/** The menu's word at `caret`: a path the menu wrote (`paths`) with what follows it when the caret is in it, else an "@" word that starts the text or follows a space. */
export function trigger(text: string, caret = text.length, paths: readonly string[] = []): Trigger | null {
  const slash = /^\/(\S*)$/.exec(text);
  if (slash) return { kind: "command", query: slash[1], start: 0, end: text.length };
  for (const s of spans(text, paths)) {
    if (s.start >= caret) continue;
    const end = run(text, s.end);
    if (caret <= end) return { kind: "file", query: text.slice(s.start + 1, caret), start: s.start, end };
  }
  let start = caret;
  while (start > 0 && !/\s/.test(text[start - 1])) start--;
  return text[start] === "@" && start < caret ? { kind: "file", query: text.slice(start + 1, caret), start, end: run(text, caret) } : null;
}

/** The menu's word at the selection: none while text is selected, or for the word Escape `closed` in this same text. */
export function menuWord(text: string, sel: { start: number; end: number } | null, paths: readonly string[], closed: { text: string; start: number } | null): Trigger | null {
  if (sel && sel.start !== sel.end) return null;
  const word = trigger(text, Math.min(sel?.start ?? text.length, text.length), paths);
  return word && closed && closed.text === text && closed.start === word.start ? null : word;
}

/** The text with the `@` word replaced by `@value`, a space after a file unless one follows, and the caret after it; a folder's value ends in "/" and keeps the menu open. */
export function mention(text: string, at: Trigger, value: string): { text: string; caret: number } {
  const tail = text.slice(at.end);
  const dir = value.endsWith("/");
  const head = `${text.slice(0, at.start)}@${value}${dir || /^\s/.test(tail) ? "" : " "}`;
  return { text: head + tail, caret: head.length + (!dir && /^\s/.test(tail) ? 1 : 0) };
}

/** The paths the text still names (`spans`), so a path inside a longer one's word is not named there. */
export function mentioned(text: string, paths: readonly string[]): string[] {
  const named = new Set(spans(text, paths).map((s) => s.path));
  return paths.filter((p) => named.has(p));
}

/** The ranges of `path` (a trailing "/" aside) that `query` matches as Core ranks, both lower-cased whole: in the file name, else in the path, else each character in order; empty when it does not match. */
export function marks(path: string, query: string): [number, number][] {
  if (!query) return [];
  const chars = Array.from(path.replace(/\/$/, ""));
  const offs = [0];
  for (const c of chars) offs.push(offs[offs.length - 1] + c.length);
  const lower = Array.from(chars.join("").toLowerCase());
  const src = chars.flatMap((c, i) => Array.from(c.toLowerCase(), () => i));
  const q = Array.from(query.toLowerCase());
  const span = (a: number, b: number): [number, number] => [offs[src[a]], offs[src[b - 1] + 1]];
  const find = (from: number) => {
    for (let i = from; i + q.length <= lower.length; i++) if (q.every((c, k) => lower[i + k] === c)) return i;
    return -1;
  };
  const inName = find(lower.lastIndexOf("/") + 1);
  const at = inName >= 0 ? inName : find(0);
  if (at >= 0) return [span(at, at + q.length)];
  const out: [number, number][] = [];
  let i = 0;
  for (const c of q) {
    while (i < lower.length && lower[i] !== c) i++;
    if (i === lower.length) return [];
    const [a, b] = span(i, i + 1);
    const last = out[out.length - 1];
    if (last && last[1] >= a) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
    i++;
  }
  return out;
}

/** How long typing must pause before the "@" menu asks Core again. */
const DEBOUNCE = 120;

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

/** Core's matches in its order that still match `query`, files and folders, a folder's path ending in "/". */
export function matchFiles(list: readonly FileEntry[], query: string): string[] {
  return list
    .map((f) => (f.dir ? `${f.path}/` : f.path))
    .filter((p) => !query || marks(p, query).length > 0)
    .slice(0, ROWS);
}

type Row = { value: string; label: string; detail?: string };

/** `label` with the ranges `query` matches marked in the accent. */
function Marked(props: { label: string; query: string }) {
  const parts = () => {
    const out: { text: string; mark: boolean }[] = [];
    let at = 0;
    for (const [a, b] of marks(props.label, props.query)) {
      if (a > at) out.push({ text: props.label.slice(at, a), mark: false });
      out.push({ text: props.label.slice(a, b), mark: true });
      at = b;
    }
    if (at < props.label.length) out.push({ text: props.label.slice(at), mark: false });
    return out;
  };
  return <Each of={parts()} key="index">{(p) => (p().mark ? <Text class="text-accent" style={{ fontWeight: type.smallStrong.weight }}>{p().text}</Text> : <Text>{p().text}</Text>)}</Each>;
}

/** The "/" or "@" menu over the input: arrows move, Return or Tab picks, Escape closes. */
export function Suggest(props: {
  trigger: () => Trigger;
  commands: () => readonly Command[];
  /** Asks Core for the session folder's best matches; called for each query the "@" menu shows. */
  files: (query: string) => Promise<FileMatches>;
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
  const listed = signal<{ entries: readonly FileEntry[] } | "loading" | "failed">(kind === "file" ? "loading" : { entries: [] });
  let asked = 0;
  if (kind === "file") {
    let first = true;
    effect(() => {
      const query = props.trigger().query;
      const ask = ++asked;
      const timer = setTimeout(
        () =>
          props.files(query).then(
            (found) => {
              if (ask === asked) listed.set({ entries: found.entries });
            },
            (e) => {
              console.error(`composer: finding files for @${query} failed: ${e}`);
              if (ask === asked) listed.set("failed");
            },
          ),
        first ? 0 : DEBOUNCE,
      );
      first = false;
      cleanup(() => clearTimeout(timer));
    });
  }
  const query = () => props.trigger().query;
  const rows = computed<Row[]>(() => {
    if (kind === "command") return matchCommands(props.commands(), query()).map((c) => ({ value: c.name, label: `/${c.name}`, detail: c.description }));
    const l = listed();
    return typeof l === "string" ? [] : matchFiles(l.entries, query()).map((p) => ({ value: p, label: p }));
  });
  const at = signal(0);
  const current = () => Math.min(at(), Math.max(0, rows().length - 1));
  const pick = (i: number) => {
    const r = rows()[i];
    if (r) props.onPick(kind, r.value);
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
            <Text class="text-foreground" style={{ ...small, flexShrink: 0, maxWidth: kind === "file" ? "100%" : "60%", fontFamily: token("font-mono"), numberOfLines: 1 }}>
              {kind === "file" ? <Marked label={r().label} query={query()} /> : r().label}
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
