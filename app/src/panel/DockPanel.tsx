import { createAnimatedValue, View, type JSX } from "nsh";
import { t } from "nsh/i18n";
import { Grip } from "../chrome/Grip";
import { hairline } from "../settings/controls";
import { escapeLayer } from "../ui/escape";
import { duration, NUDGE, rise } from "../ui/motion";
import { space } from "../ui/tokens";
import { DOCK, type PanelMode } from "./model";
import { panelTabs, TabBar } from "./Tabs";

export type DockPanelProps = {
  mode: () => PanelMode;
  onMode: (mode: PanelMode) => void;
  /** The session has Workers, or one's thread is open: only then is there a Workers tab. */
  hasWorkers?: () => boolean;
  counts?: (mode: PanelMode) => number;
  /** The width now, already kept between `DOCK.min` and `max`. */
  width: () => number;
  max: () => number;
  /** A wanted width from a drag or a key; the owner keeps it in range. */
  onWidth: (want: number) => void;
  body: (mode: PanelMode) => JSX.Element | null;
  /** Escape closes the dock as the newest open layer, from a text field too. */
  onClose: () => void;
};

const PAD = space(3);

/** The right column beside the thread: its tabs over their body, its width dragged at its left edge or stepped with the arrow keys; it fades in from a nudge when it opens (A54). */
export function DockPanel(props: DockPanelProps) {
  escapeLayer({ close: props.onClose, text: true });
  const tabs = panelTabs(props);
  const shown = createAnimatedValue(0);
  const offset = createAnimatedValue(NUDGE);
  void rise(shown, offset, duration("sheet"));

  return (
    <View
      testID="dock-panel"
      style={{ width: props.width(), borderLeftWidth: 1, borderLeftColor: hairline(), position: "relative", opacity: shown, translate: [offset, 0] }}
    >
      <View testID="panel-header" style={{ paddingHorizontal: PAD, paddingVertical: space(2), borderBottomWidth: 1, borderBottomColor: hairline() }}>
        <TabBar modes={tabs.modes} mode={tabs.mode} onSelect={props.onMode} width={() => props.width() - 1 - PAD * 2} pill={tabs.pill} focusable={() => true} counts={props.counts} />
      </View>
      <View testID="panel-body" class="flex-1" style={{ minHeight: 0, padding: PAD, opacity: tabs.shown, translate: [tabs.shift, 0] }}>
        {props.body(tabs.mode())}
      </View>
      <Grip testID="panel-resize" label={t("panel.resize")} edge="left" width={props.width} min={DOCK.min} max={props.max} step={DOCK.step} onWidth={props.onWidth} />
    </View>
  );
}
