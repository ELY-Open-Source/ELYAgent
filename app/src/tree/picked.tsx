import { computed, effect, platform, signal, Text, untracked, View, type PressEvent } from "nsh";
import { t } from "nsh/i18n";
import { failureText } from "../panel/files";
import type { Update } from "../protocol/Update";
import type { DeleteTarget } from "../session/DeleteDialog";
import { ActionKey, hairline, IconKey } from "../settings/controls";
import { escapeLayer } from "../ui/escape";
import { space } from "../ui/tokens";
import type { SidebarRow } from "./model";
import { body } from "./Rows";

type Deps = {
  rows: () => readonly SidebarRow[];
  /** The open session, from which a first Shift press reaches. */
  open: () => string | null;
  locked: () => boolean;
  online: (machine: string) => boolean;
  update?: (target: { machine: string; session: string }, change: Omit<Update, "session">) => Promise<void>;
  /** Shows why some were not changed; null as a new try starts. */
  onError: (reason: string | null) => void;
  onDelete?: (target: DeleteTarget) => void;
};

/** The sessions picked on the desktop: Ctrl/Cmd and a press adds or drops one, Shift and a press takes the rows from the last one on, a plain press or Escape lets go. Only those whose rows are on the list, of a machine online, count, so nothing unseen is archived or deleted. */
export function createPicked(deps: Deps) {
  const marked = signal<ReadonlySet<string>>(new Set());
  const busy = signal(false);
  let from: string | null = null;
  const own = (r: { machine: { id: string }; session: { id: string } }) => `${r.machine.id}:${r.session.id}`;
  const listed = () => deps.rows().flatMap((r) => (r.kind === "session" && r.machine.online ? [r] : []));
  const list = computed(() => (marked().size === 0 ? [] : listed().filter((r) => marked().has(own(r)))));
  const on = computed(() => new Set(list().map(own)));
  const some = computed(() => list().length > 0);
  const clear = () => {
    from = null;
    if (marked().size > 0) marked.set(new Set());
  };
  effect(() => {
    if (some()) escapeLayer({ close: clear, text: false });
  });

  /** Takes a press on a row; false when it is a plain one, which opens the session. */
  const press = (id: string, e: PressEvent): boolean => {
    if (deps.locked()) return false;
    const mod = platform.os === "macos" ? e.modifiers.platform : e.modifiers.control;
    if (!mod && !e.modifiers.shift) {
      clear();
      return false;
    }
    if (busy()) return true;
    const ids = listed().map(own);
    if (e.modifiers.shift) {
      const start = [from, deps.open(), id].find((x) => x !== null && ids.includes(x))!;
      const [a, b] = [ids.indexOf(start), ids.indexOf(id)].sort((x, y) => x - y);
      marked.set(new Set([...(mod ? on() : []), ...ids.slice(a, b + 1)]));
      from = start;
      return true;
    }
    const next = new Set(on());
    if (!next.delete(id)) next.add(id);
    marked.set(next);
    from = id;
    return true;
  };

  /** Archives them one at a time, or takes them out when all are archived; those that fail stay picked and are named. */
  const archive = async (archived: boolean) => {
    if (busy() || deps.locked() || !deps.update) return;
    busy.set(true);
    deps.onError(null);
    const failed: string[] = [];
    for (const r of untracked(list)) {
      try {
        if (Boolean(r.session.archived) !== archived) {
          if (!deps.online(r.machine.id)) throw new Error("machine offline");
          await deps.update({ machine: r.machine.id, session: r.session.id }, { archived });
        }
        const next = new Set(marked());
        next.delete(own(r));
        marked.set(next);
      } catch (e) {
        console.error(`app: session.update failed for ${own(r)}: ${e}`);
        failed.push(`${r.session.title}: ${failureText(e)}`);
      }
    }
    busy.set(false);
    if (failed.length) deps.onError(failed.join("\n"));
  };
  const remove = () => {
    const [first, ...also] = untracked(list).map((r) => ({ machine: r.machine.id, session: r.session }));
    if (first && !busy()) deps.onDelete?.({ ...first, also, listed: (machine, session) => deps.rows().some((r) => r.kind === "session" && r.machine.id === machine && r.session.id === session) });
  };
  /** What the bar and a picked row's menu offer. */
  const actions = () => {
    const archived = !list().every((r) => r.session.archived);
    return [
      { id: "archive", label: t(archived ? "session.archive" : "session.unarchive"), run: () => void archive(archived) },
      ...(deps.onDelete ? [{ id: "delete", label: t("session.delete.confirm"), run: remove }] : []),
    ];
  };
  return { has: (id: string) => on().has(id), press, clear, list, some, busy, actions };
}

/** Under the list while sessions are picked: how many, and what to do with them. */
export function PickedBar(props: { n: () => number; busy: () => boolean; actions: () => { id: string; label: string; run: () => void }[]; onClear: () => void }) {
  return (
    <View testID="picked-bar" style={{ gap: space(1), paddingTop: space(2), borderTopWidth: 1, borderColor: hairline() }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), paddingLeft: space(2) }}>
        <Text testID="picked-count" class="text-foreground" style={{ ...body, flex: 1, minWidth: 0, numberOfLines: 1 }}>
          {t(props.n() === 1 ? "tree.selected.one" : "tree.selected.other", { n: props.n() })}
        </Text>
        <IconKey testID="picked-clear" glyph="close" label={t("session.delete.cancel")} onPress={props.onClear} />
      </View>
      <View style={{ flexDirection: "row", gap: space(2), paddingHorizontal: space(2) }}>
        <Each of={props.actions()} key={(a) => a.id}>
          {(a) => <ActionKey testID={`picked-${a().id}`} label={a().label} variant={a().id === "delete" ? "danger" : "subtle"} disabled={props.busy()} onPress={() => a().run()} />}
        </Each>
      </View>
    </View>
  );
}
