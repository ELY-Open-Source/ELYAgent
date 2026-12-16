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
};

export type DeleteDialogProps = {
  target: () => DeleteTarget | null;
  online: (machineId: string) => boolean;
  onConfirm: (target: DeleteTarget) => Promise<void>;
  onClose: () => void;
};

/** Modal confirmation dialog for deleting a desktop session: guards in-flight requests, keeps Escape scoped to the modal, and surfaces failures without swallowing them. */
export function DeleteDialog(props: DeleteDialogProps) {
  const busy = signal(false);
  const error = signal<string | null>(null);
  let cancelRef: ViewRef | undefined;
  let lastKey: string | null = null;
  let seq = 0;

  const isOpen = computed(() => props.target() !== null);
  const targetOnline = () => {
    const cur = props.target();
    return cur !== null && props.online(cur.machine);
  };

  effect(() => {
    const cur = props.target();
    const key = cur ? `${cur.machine}:${cur.session.id}` : null;
    if (key === lastKey) return;
    lastKey = key;
    ++seq;
    untracked(() => {
      busy.set(false);
      error.set(null);
      if (key && cancelRef) {
        cancelRef.focus();
        setAccessibilityFocus(cancelRef);
      }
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
    const cur = props.target();
    if (!cur || busy() || !props.online(cur.machine)) return;
    const run = ++seq;
    busy.set(true);
    error.set(null);
    try {
      await props.onConfirm(cur);
      if (run !== seq) return;
      busy.set(false);
      props.onClose();
    } catch (e) {
      console.error(`app: session.delete failed for ${cur.machine}:${cur.session.id}: ${e}`);
      if (run !== seq) return;
      error.set(t("session.delete.failed"));
      busy.set(false);
    }
  };

  return (
    <Dialog
      open={isOpen()}
      title={t("session.delete.title")}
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
            fontWeight: type.bodyStrong.weight,
          }}
        >
          {props.target()?.session.title ?? ""}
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
