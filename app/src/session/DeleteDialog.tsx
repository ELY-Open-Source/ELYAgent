import { computed, effect, setAccessibilityFocus, signal, Text, untracked, View, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import type { Session } from "../protocol/Session";
import { ActionKey } from "../settings/controls";
import { escapeLayer } from "../ui/escape";
import { Dialog } from "../ui/kit";
import { space, type } from "../ui/tokens";

export type DeleteTarget = {
  machine: string;
  session: Session;
  /** Those deleted with it, when several were picked. */
  also?: readonly { machine: string; session: Session }[];
  /** For picked ones, whether a session is on the list now: only what the user can see is deleted. */
  listed?: (machine: string, session: string) => boolean;
};

export type DeleteDialogProps = {
  target: () => DeleteTarget | null;
  online: (machineId: string) => boolean;
  /** Deletes one session. */
  onConfirm: (target: DeleteTarget) => Promise<void>;
  onClose: () => void;
};

/** Modal confirmation dialog for deleting desktop sessions, one after another, of which those that fail stay to be tried again: guards in-flight requests, keeps Escape scoped to the modal, and surfaces failures without swallowing them. */
export function DeleteDialog(props: DeleteDialogProps) {
  const busy = signal(false);
  const error = signal<string | null>(null);
  let cancelRef: ViewRef | undefined;
  let lastKey: string | null = null;
  let seq = 0;

  /** The sessions of `target` already deleted, and the picked ones that left the list or went offline while the dialog asked, which do not come back. */
  const gone = signal<ReadonlySet<string>>(new Set());
  const own = (d: { machine: string; session: Session }) => `${d.machine}:${d.session.id}`;
  const all = () => {
    const cur = props.target();
    return cur ? [{ machine: cur.machine, session: cur.session }, ...(cur.also ?? [])] : [];
  };
  /** One that failed stays, offline too, while it is listed. */
  const stands = (d: { machine: string; session: Session }) => {
    const listed = props.target()?.listed;
    return busy() || !listed || (listed(d.machine, d.session.id) && (error() !== null || props.online(d.machine)));
  };
  const left = () => all().filter((d) => !gone().has(own(d)) && stands(d));
  const isOpen = computed(() => props.target() !== null);
  const targetOnline = () => left().some((d) => props.online(d.machine));

  effect(() => {
    const key = props.target() ? all().map(own).join() : null;
    if (key === lastKey) return;
    lastKey = key;
    ++seq;
    untracked(() => {
      busy.set(false);
      error.set(null);
      gone.set(new Set());
      if (key && cancelRef) {
        cancelRef.focus();
        setAccessibilityFocus(cancelRef);
      }
    });
  });

  effect(() => {
    const lost = all().filter((d) => !gone().has(own(d)) && !stands(d));
    if (lost.length === 0) return;
    untracked(() => {
      gone.set(new Set([...gone(), ...lost.map(own)]));
      if (left().length === 0) props.onClose();
    });
  });

  const dismiss = () => {
    if (busy() || !props.target()) return;
    error.set(null);
    props.onClose();
  };

  effect(() => {
    if (isOpen()) escapeLayer({ close: dismiss, text: true, modal: true });
  });

  const submit = async () => {
    const list = left();
    if (busy() || !targetOnline()) return;
    const run = ++seq;
    busy.set(true);
    error.set(null);
    for (const one of list) {
      try {
        if (!props.online(one.machine)) throw new Error("machine offline");
        await props.onConfirm(one);
        if (run !== seq) return;
        gone.set(new Set([...gone(), own(one)]));
      } catch (e) {
        console.error(`app: session.delete failed for ${own(one)}: ${e}`);
        if (run !== seq) return;
        error.set(t("session.delete.failed"));
      }
    }
    busy.set(false);
    if (error() === null) props.onClose();
  };

  return (
    <Dialog
      open={isOpen()}
      title={all().length > 1 ? t(left().length === 1 ? "tree.delete.many.one" : "tree.delete.many.other", { n: left().length }) : t("session.delete.title")}
      variant="destructive"
      size="small"
      onClose={dismiss}
    >
      <View testID="delete-session-dialog" style={{ gap: space(3) }}>
        <Text
          testID="delete-session-name"
          class="text-foreground"
          style={{
            fontSize: type.body.size,
            lineHeight: type.body.line,
            fontWeight: all().length > 1 ? type.body.weight : type.bodyStrong.weight,
          }}
        >
          {all().length <= 1 ? (props.target()?.session.title ?? "") : error() && !busy() ? left().map((d) => d.session.title).join("\n") : t("tree.delete.many.confirm")}
        </Text>
        {error() ? (
          <Text
            testID="delete-session-error"
            role="alert"
            class="text-destructive"
            style={{
              fontSize: type.small.size,
              lineHeight: type.small.line,
              fontWeight: type.small.weight,
            }}
          >
            {error()!}
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space(2), paddingTop: space(1) }}>
          <ActionKey
            ref={(r) => {
              cancelRef = r;
              if (r && untracked(isOpen)) {
                r.focus();
                setAccessibilityFocus(r);
              }
            }}
            testID="delete-session-cancel"
            label={t("session.delete.cancel")}
            variant="subtle"
            insideCard
            disabled={busy()}
            onPress={dismiss}
          />
          <ActionKey
            testID="delete-session-confirm"
            label={t("session.delete.confirm")}
            variant="danger"
            disabled={busy() || !targetOnline()}
            onPress={() => void submit()}
          />
        </View>
      </View>
    </Dialog>
  );
}
