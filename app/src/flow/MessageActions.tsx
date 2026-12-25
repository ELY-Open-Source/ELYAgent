import { Clipboard, cleanup, effect, platform, setAccessibilityFocus, signal, Text, untracked, View, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { Failed } from "../net/core";
import { ActionKey, IconKey } from "../settings/controls";
import { escapeLayer } from "../ui/escape";
import { tactile } from "../ui/motion";
import { Dialog } from "../ui/kit";
import { space, type } from "../ui/tokens";

/** Space between a block, its actions and a rewind's note; on the desktop the actions take none. */
export const NOTE_GAP = platform.desktop ? 0 : space(1);
/** The space between rows, where the actions stand on the desktop, taking none of it. */
const REACH = space(4);
export const reach = platform.desktop ? { paddingBottom: REACH, marginBottom: -REACH } : null;
const row = { flexDirection: "row", alignItems: "center", gap: space(1), ...(platform.desktop ? ({ position: "absolute", bottom: 0, height: REACH } as const) : null) } as const;

export type MessageActionsProps = {
  id: string;
  text: () => string;
  /** The turn the message started; rewinding needs its checkpoint, so it shows only with a number while `rewindable` holds. */
  turn: () => number | null;
  /** The folder has checkpoints, Core has not said this turn lacks one, and the files are not already rewound to it. */
  rewindable: () => boolean;
  /** The pointer is over the message; on the desktop the actions show only then or while one has the focus. */
  hovered: () => boolean;
  online: () => boolean;
  /** A turn runs; Core refuses a rewind then. */
  running: () => boolean;
  onEdit?: (text: string) => void;
  onRewind?: (turn: number) => Promise<void>;
  onUndo?: () => Promise<void>;
  /** Core says the files are rewound to before this message's turn, undoable. */
  rewound: () => boolean;
  /** That rewind failed part way. */
  partly?: () => boolean;
};

const COPIED_MS = 1500;
const small = { fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight } as const;

/** Core's words for a failed call, after the app's own line. */
const raw = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Puts a message's text on the clipboard and says for a moment how it went. */
function copier(id: string, text: () => string) {
  const copied = signal<"copied" | "failed" | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  const copy = async () => {
    clearTimeout(timer);
    let got: "copied" | "failed";
    try {
      got = (await Clipboard.writeText(text())) === "failed" ? "failed" : "copied";
    } catch (err) {
      console.error(`flow: copying message ${id} failed: ${err}`);
      got = "failed";
    }
    if (got === "failed") console.error(`flow: the clipboard refused message ${id}`);
    copied.set(got);
    timer = setTimeout(() => copied.set(null), COPIED_MS);
  };
  return { copied, copy };
}

function CopiedNote(props: { id: string; copied: () => "copied" | "failed" | null }) {
  return (
    <>
      {props.copied() ? (
        <Text testID={`copied:${props.id}`} accessibilityLiveRegion="polite" class={props.copied() === "failed" ? "text-destructive" : "text-muted-foreground"} style={small}>
          {t(props.copied() === "failed" ? "flow.message.copy_failed" : "flow.message.copied")}
        </Text>
      ) : null}
    </>
  );
}

/** Under a finished turn's answer: copy, and when it ended. */
export function AnswerActions(props: { id: string; text: () => string; at: () => string; hovered: () => boolean }) {
  const { copied, copy } = copier(props.id, props.text);
  const shown = () => !platform.desktop || props.hovered() || copied() !== null;
  return (
    <View testID={`actions:${props.id}`} focusWithinStyle={{ opacity: 1 }} style={{ ...row, left: 0, marginLeft: platform.desktop ? -space(1) : -space(2), opacity: shown() ? 1 : 0, ...tactile("opacity") }}>
      <IconKey testID={`copy:${props.id}`} small={platform.desktop} glyph={copied() === "copied" ? "check" : "copy"} label={t("flow.answer.copy")} onPress={() => void copy()} />
      <Text testID={`at:${props.id}`} class="text-muted-foreground" style={{ ...small, fontVariant: ["tabular-nums"] }}>
        {props.at()}
      </Text>
      <CopiedNote id={props.id} copied={copied} />
    </View>
  );
}

/** Copy, edit and resend, and rewind files under a user message, with the rewind's confirmation and the undo after it. */
export function MessageActions(props: MessageActionsProps) {
  const { copied, copy } = copier(props.id, () => props.text());

  const asking = signal(false);
  const busy = signal(false);
  const error = signal<{ text: string; raw: string | null } | null>(null);
  const undoError = signal<string | null>(null);
  effect(() => {
    props.rewound();
    untracked(() => undoError.set(null));
  });
  let cancelRef: ViewRef | undefined;
  const close = () => {
    if (!busy()) asking.set(false);
  };
  effect(() => {
    if (!asking()) return;
    untracked(() => error.set(null));
    escapeLayer({ close, text: true, modal: true });
    if (cancelRef) {
      cancelRef.focus();
      setAccessibilityFocus(cancelRef);
    }
  });
  const rewind = async () => {
    const turn = props.turn();
    if (turn === null || !props.onRewind || busy()) return;
    busy.set(true);
    error.set(null);
    try {
      await props.onRewind(turn);
      busy.set(false);
      asking.set(false);
    } catch (err) {
      console.error(`flow: rewinding files to before turn ${turn} failed: ${err}`);
      busy.set(false);
      error.set(err instanceof Failed && err.failure.kind === "running" ? { text: t("flow.rewind.running"), raw: null } : { text: t("flow.rewind.failed"), raw: raw(err) });
    }
  };
  const undo = async () => {
    if (!props.onUndo || busy()) return;
    busy.set(true);
    undoError.set(null);
    try {
      await props.onUndo();
    } catch (err) {
      console.error(`flow: undoing the rewind of message ${props.id} failed: ${err}`);
      undoError.set(raw(err));
    }
    busy.set(false);
  };

  const canRewind = () => props.turn() !== null && props.onRewind !== undefined && props.rewindable();
  const shown = () => !platform.desktop || props.hovered() || copied() !== null;
  return (
    <>
      <View
        testID={`actions:${props.id}`}
        focusWithinStyle={{ opacity: 1 }}
        style={{ ...row, right: 0, opacity: shown() ? 1 : 0, ...tactile("opacity") }}
      >
        <CopiedNote id={props.id} copied={copied} />
        <IconKey testID={`copy:${props.id}`} small={platform.desktop} glyph={copied() === "copied" ? "check" : "copy"} label={t("flow.message.copy")} onPress={() => void copy()} />
        {props.onEdit ? <IconKey testID={`edit:${props.id}`} small={platform.desktop} glyph="edit" label={t("flow.message.edit")} onPress={() => props.onEdit?.(props.text())} /> : null}
        {canRewind() ? <IconKey testID={`rewind:${props.id}`} small={platform.desktop} glyph="turnBack" label={t("flow.message.rewind")} disabled={!props.online()} onPress={() => asking.set(true)} /> : null}
      </View>
      {props.rewound() ? (
        <View testID={`rewound:${props.id}`} style={{ alignItems: "flex-end", gap: space(1), marginTop: space(1) - NOTE_GAP }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
            <Text class="text-muted-foreground" style={small}>
              {t(props.partly?.() ? "flow.rewound.partial" : "flow.rewound")}
            </Text>
            <ActionKey testID={`undo:${props.id}`} label={t("flow.rewound.undo")} variant="subtle" disabled={busy() || !props.online() || props.running()} onPress={() => void undo()} />
          </View>
          {undoError() !== null ? (
            <View testID={`undo-error:${props.id}`} role="alert" style={{ alignItems: "flex-end" }}>
              <Text class="text-destructive" style={small}>
                {t("flow.rewound.undo_failed")}
              </Text>
              <Text class="text-muted-foreground" style={small}>
                {undoError()!}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
      <Dialog open={asking()} title={t("flow.rewind.title")} size="small" onClose={close}>
        <View testID={`rewind-dialog:${props.id}`} style={{ gap: space(3) }}>
          <Text class="text-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.body.weight }}>
            {t("flow.rewind.body")}
          </Text>
          {props.running() || error() ? (
            <View testID={`rewind-error:${props.id}`} role="alert" style={{ gap: space(1) }}>
              <Text class="text-destructive" style={small}>
                {props.running() && !error() ? t("flow.rewind.running") : error()!.text}
              </Text>
              {error()?.raw ? (
                <Text class="text-muted-foreground" style={small}>
                  {error()!.raw!}
                </Text>
              ) : null}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space(2), paddingTop: space(1) }}>
            <ActionKey
              ref={(r) => {
                cancelRef = r;
                if (r && untracked(asking)) {
                  r.focus();
                  setAccessibilityFocus(r);
                }
              }}
              testID={`rewind-cancel:${props.id}`}
              label={t("flow.rewind.cancel")}
              variant="subtle"
              insideCard
              disabled={busy()}
              onPress={close}
            />
            <ActionKey testID={`rewind-confirm:${props.id}`} label={t("flow.rewind.confirm")} variant="danger" disabled={busy() || !props.online() || props.running() || !canRewind()} onPress={() => void rewind()} />
          </View>
        </View>
      </Dialog>
    </>
  );
}
