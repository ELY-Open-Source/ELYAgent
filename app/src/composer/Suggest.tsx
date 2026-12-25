import { cleanup, computed, createAnimatedValue, effect, keymap, reduceMotion, Scroll, signal, Text, token, untracked, View, type ScrollRef } from "nsh";
import { t } from "nsh/i18n";
import type { Command } from "../protocol/Command";
import type { FileEntry } from "../protocol/FileEntry";
import type { FileMatches } from "../protocol/FileMatches";
import type { SkillEntry } from "../protocol/SkillEntry";
import { hairline, rowFocus, rowHover } from "../settings/controls";
import { menuUp } from "../ui/escape";
import { Spinner } from "../ui/kit";
import { duration, fade, nudge, slide } from "../ui/motion";
import { row, space, type } from "../ui/tokens";

/** What the text asks a menu for: an "@" word that starts the text or follows a space and reaches the caret, else a text that starts with "/", all of it after the slash being the query; the word runs from `start` to `end`. */
type Trigger = { kind: "command" | "file"; query: string; start: number; end: number };


/** Where the text writes `paths`: a file as a whole `@path` word, a folder (ending in "/") as the start of one; longer paths claim their text first. */
export function spans(text: string, paths: readonly string[]): { path: string; start: number; end: number }[] {
  if (!paths.length) return [];
  const taken = new Uint8Array(text.length);
  const out: { path: string; start: number; end: number }[] = [];
  for (const p of [...new Set(paths)].sort((x, y) => y.length - x.length)) {
    for (let a = text.indexOf(`@${p}`); a >= 0; a = text.indexOf(`@${p}`, a + 1)) {
      const b = a + 1 + p.length;
      if ((a > 0 && !/\s/.test(text[a - 1])) || (!p.endsWith("/") && b < text.length && !/\s/.test(text[b]))) continue;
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

const BLOCK = 1024;
/** Where the run of text without spaces that ends at `to` starts, looked for a block at a time: letter by letter, megabytes pasted without a space would hold up every key. */
const runStart = (text: string, to: number) => {
  for (let end = to; end > 0; end -= BLOCK) {
    const words = text.slice(Math.max(0, end - BLOCK), end).split(/\s/);
    if (words.length > 1) return end - words[words.length - 1].length;
  }
  return 0;
};

/** The menu's word at `caret`: a path the menu wrote (`paths`) with what follows it when the caret is in it, else an "@" word that starts the text or follows a space, else the text after a leading "/". */
export function trigger(text: string, caret = text.length, paths: readonly string[] = []): Trigger | null {
  for (const s of spans(text, paths)) {
    if (s.start >= caret) continue;
    const end = run(text, s.end);
    if (caret <= end) return { kind: "file", query: text.slice(s.start + 1, caret), start: s.start, end };
  }
  const start = runStart(text, caret);
  if (text[start] === "@" && start < caret) return { kind: "file", query: text.slice(start + 1, caret), start, end: run(text, caret) };
  return text.startsWith("/") ? { kind: "command", query: text.slice(1), start: 0, end: text.length } : null;
}

/** Whether the "/" menu opens on `query`: a word opens it on the commands and the skills (`skills` null when there are none to ask); a query with a space is a listed command's arguments, else the skills it names. */
export function slashOpen(query: string, commands: readonly Command[], skills: SkillsState | null): boolean {
  if (!/\s/.test(query)) return commands.length > 0 || skills !== null;
  const head = query.slice(0, query.search(/\s/));
  if (commands.some((c) => c.name === head)) return false;
  return Array.isArray(skills) && matchCommands(skills, query).length > 0;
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

/** `lower` is `query` in lower case, taken once for a whole list: the query may be a long text that starts with "/". */
const rank = (name: string, query: string, lower: string) => {
  if (name === query) return 0;
  const at = name.toLowerCase().indexOf(lower);
  return at < 0 ? -1 : at === 0 ? 1 : 2;
};

/** The commands or skills whose lower-cased name holds the lower-cased `query`: the one it spells first, then those it starts, in their order. */
export function matchCommands<T extends { name: string }>(list: readonly T[], query: string): T[] {
  const lower = query.toLowerCase();
  return list
    .map((c) => ({ c, r: rank(c.name, query, lower) }))
    .filter((m) => m.r >= 0)
    .sort((a, b) => a.r - b.r)
    .map((m) => m.c);
}

/** Core's matches in its order that still match `query`, files and folders, a folder's path ending in "/". */
export function matchFiles(list: readonly FileEntry[], query: string): string[] {
  return list
    .map((f) => (f.dir ? `${f.path}/` : f.path))
    .filter((p) => !query || marks(p, query).length > 0)
    .slice(0, ROWS);
}

/** `source` names what the list is for and moves when it must be read again; null asks nothing (machine offline). */
export type Skills = { source: () => string | null; list: () => Promise<readonly SkillEntry[]> };
export type SkillsState = readonly SkillEntry[] | "loading" | "failed";

type Row = { kind: "command" | "file" | "skill"; value: string; label: string; hint?: string; detail?: string };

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
  /** The enabled skills the "/" menu lists after the commands. */
  skills: () => SkillsState | null;
  /** Asks Core for the session folder's best matches; called for each query the "@" menu shows. */
  files: (query: string) => Promise<FileMatches>;
  onPick: (kind: Row["kind"], value: string) => void;
  onClose: () => void;
  /** True while the input has the focus: only then the menu takes the arrows, Return, Tab and Escape. */
  keys: () => boolean;
  /** The height, in points, the rows may take before they scroll. */
  room: () => number;
  /** On a tight screen, or a desktop window too short for the heading, the menu drops its heading. */
  compact: () => boolean;
}) {
  menuUp();
  const kind = untracked(() => props.trigger().kind);
  const listed = signal<{ entries: readonly FileEntry[] } | "loading" | "failed">(kind === "file" ? "loading" : { entries: [] });
  let asked = 0;
  /** True from an @ query until Core answers the latest one: Return and Tab wait for its rows meanwhile. */
  const out = signal(kind === "file");
  if (kind === "file") {
    let first = true;
    effect(() => {
      const query = props.trigger().query;
      const ask = ++asked;
      out.set(true);
      const timer = setTimeout(
        () =>
          props.files(query).then(
            (found) => {
              if (ask !== asked) return;
              listed.set({ entries: found.entries });
              out.set(false);
            },
            (e) => {
              console.error(`composer: finding files for @${query} failed: ${e}`);
              if (ask !== asked) return;
              listed.set("failed");
              out.set(false);
            },
          ),
        first ? 0 : DEBOUNCE,
      );
      first = false;
      cleanup(() => clearTimeout(timer));
    });
  }
  const skills = () => (kind === "command" ? (props.skills() ?? []) : []);
  const query = () => props.trigger().query;
  const firstRows = computed<Row[]>(() => {
    if (kind === "command") return /\s/.test(query()) ? [] : matchCommands(props.commands(), query()).map((c) => ({ kind, value: c.name, label: `/${c.name}`, hint: c.hint ?? undefined, detail: c.description }));
    const l = listed();
    return typeof l === "string" ? [] : matchFiles(l.entries, query()).map((p) => ({ kind, value: p, label: p }));
  });
  const skillRows = computed<Row[]>(() => {
    const s = skills();
    return typeof s === "string" ? [] : matchCommands(s, query()).map((k) => ({ kind: "skill", value: k.name, label: `/${k.name}`, detail: k.description }));
  });
  const rows = computed(() => [...firstRows(), ...skillRows()]);
  /** The skills part shows while they load, fail or match. */
  const skillPart = () => typeof skills() === "string" || skillRows().length > 0;
  const headH = row.text - space(2);
  const at = signal(0);
  const current = () => Math.min(at(), Math.max(0, rows().length - 1));
  const pick = (i: number) => {
    const r = rows()[i];
    if (r) props.onPick(r.kind, r.value);
  };
  let list: ScrollRef | undefined;
  const view = { top: 0, height: 0 };
  const step = (d: number) => {
    const n = rows().length;
    if (!n) return;
    const i = (current() + d + n) % n;
    at.set(i);
    const y = i * row.text + (i >= firstRows().length && firstRows().length > 0 && skillPart() && !props.compact() ? headH : 0);
    if (y < view.top) list?.scrollTo({ y, animated: false });
    else if (y + row.text > view.top + view.height) list?.scrollTo({ y: y + row.text - view.height, animated: false });
  };
  effect(() => {
    if (!props.keys()) return;
    const picks = rows().length > 0 || out();
    const off = keymap.bind(
      {
        up: () => step(-1),
        down: () => step(1),
        ...(picks ? { enter: () => pick(current()), tab: () => pick(current()) } : {}),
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
    return firstRows().length || skillPart() ? null : t(kind === "command" ? "composer.commands.empty" : "composer.mention.empty");
  };
  const skillNote = () => (skills() === "loading" ? t("composer.skills.loading") : skills() === "failed" ? t("composer.skills.failed") : null);
  const small = { fontSize: type.small.size, lineHeight: type.small.line };
  const line = (r: () => Row, i: () => number) => (
    <View
      testID={r().kind === "skill" ? `suggest-skill:${r().value}` : `suggest:${r().value}`}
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
        backgroundColor: i() === current() ? rowFocus() : "transparent",
      }}
    >
      <Text class="text-foreground" style={{ ...small, flexShrink: 0, maxWidth: kind === "file" ? "100%" : "60%", ...(r().kind === "skill" ? null : { fontFamily: token("font-mono") }), numberOfLines: 1 }}>
        {kind === "file" ? <Marked label={r().label} query={query()} /> : r().label}
      </Text>
      {r().hint ? (
        <Text testID={`suggest-hint:${r().value}`} class="text-muted-foreground" style={{ ...small, flexShrink: 1, maxWidth: "30%", numberOfLines: 1 }}>
          {r().hint!}
        </Text>
      ) : null}
      {r().detail ? (
        <Text class="text-muted-foreground" style={{ ...small, flex: 1, minWidth: 0, numberOfLines: 1 }}>
          {r().detail!}
        </Text>
      ) : null}
    </View>
  );
  const reveal = createAnimatedValue(0);
  void (reduceMotion() ? fade(reveal, 1) : slide(reveal, 1, duration("indicator")));
  return (
    <View
      testID={`composer-suggest:${kind}`}
      role="list"
      accessibilityLabel={t(kind === "command" ? "composer.commands" : "composer.mention")}
      style={{ marginHorizontal: -space(2), paddingBottom: space(1), borderBottomWidth: 1, borderColor: hairline(), opacity: reveal, translate: reduceMotion() ? undefined : [0, nudge(reveal)] }}
    >
      {props.compact() ? null : (
        <Text class="text-muted-foreground" style={{ ...small, fontWeight: type.smallStrong.weight, height: headH, paddingHorizontal: space(2) }}>
          {t(kind === "file" ? "composer.mention" : !firstRows().length && skillPart() ? "composer.skills" : "composer.commands")}
        </Text>
      )}
      {note() !== null ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), height: row.text, paddingHorizontal: space(2) }}>
          {listed() === "loading" ? <Spinner size="small" label={t("composer.mention.loading")} /> : null}
          <Text testID="composer-suggest-note" class={listed() === "failed" ? "text-destructive" : "text-muted-foreground"} style={small}>
            {note()!}
          </Text>
        </View>
      ) : null}
      <Scroll
        testID="composer-suggest-rows"
        keyboardShouldPersistTaps="handled"
        ref={(r) => (list = r)}
        onLayout={(e) => (view.height = e.bounds.size.height)}
        onScroll={(e) => {
          view.top = e.offset.y;
          view.height = e.size.height;
        }}
        style={{ flexShrink: 1, maxHeight: Math.max(row.text, props.room()) }}
      >
      <Each of={firstRows()} key={(r) => r.value}>
        {(r, i) => line(r, i)}
      </Each>
      {skillPart() ? (
        <View testID="composer-suggest-skills">
          {props.compact() || !firstRows().length ? null : (
            <Text class="text-muted-foreground" style={{ ...small, fontWeight: type.smallStrong.weight, height: headH, paddingHorizontal: space(2) }}>
              {t("composer.skills")}
            </Text>
          )}
          {skillNote() !== null ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), height: row.text, paddingHorizontal: space(2) }}>
              {skills() === "loading" ? <Spinner size="small" label={t("composer.skills.loading")} /> : null}
              <Text testID="composer-suggest-skills-note" class={skills() === "failed" ? "text-destructive" : "text-muted-foreground"} style={small}>
                {skillNote()!}
              </Text>
            </View>
          ) : null}
          <Each of={skillRows()} key={(r) => r.value}>
            {(r, i) => line(r, () => firstRows().length + i())}
          </Each>
        </View>
      ) : null}
      </Scroll>
    </View>
  );
}
