import { platform, signal, Text, token, View, type JSX } from "nsh";
import type { Window } from "../protocol/Window";
import { t } from "nsh/i18n";
import { ActionKey, tip } from "../settings/controls";
import { Canvas, Icon } from "../ui/kit";
import { icon, row, space, type } from "../ui/tokens";
import { ContextRing, full } from "./ContextRing";

/** Where the session works: its folder, and whether that is on this computer. */
export type Place = { dir: string; local: boolean };

/** A folder's last two parts, which tell it apart at a glance; the whole path is in the tooltip. */
export const shortDir = (dir: string) => dir.split(/[\\/]+/).filter(Boolean).slice(-2).join("/") || dir;

/** A commit line with one branch off it, in the icons' box. */
function BranchMark() {
  return (
    <Canvas
      style={{ width: 14, height: 14 }}
      draw={(cx) => {
        cx.strokeStyle = token("muted-foreground");
        cx.lineWidth = 1.2;
        for (const [x, y] of [[4, 3], [4, 11], [10.5, 4.5]]) {
          cx.beginPath();
          cx.arc(x, y, 1.6, 0, Math.PI * 2);
          cx.stroke();
        }
        cx.beginPath();
        cx.moveTo(4, 4.6);
        cx.lineTo(4, 9.4);
        cx.moveTo(10.5, 6.1);
        cx.lineTo(10.5, 6.6);
        cx.lineTo(9.5, 7.8);
        cx.lineTo(4, 7.8);
        cx.stroke();
      }}
    />
  );
}

/** The least room a folder or a branch longer than a few letters keeps, unless the key that compacts the context is up. */
const ITEM_NEED = space(18);
/** A narrower line leaves the folder to the thread's title above, so the others stay readable. */
const FOLDER_NEED = 420;

/** The quiet line under the input card: the agent's setting, the folder, its git branch and the context in use; the folder and the branch shorten first, and the setting only once they are at their least. */
export function StatusLine(props: { setup: (width: () => number) => JSX.Element; place: () => Place | null; branch: () => string | null; context: () => Window | null; compact: (() => void) | null; onHeight: (height: number) => void }) {
  const width = signal(0);
  const compacts = () => props.compact !== null && props.context() !== null && full(props.context()!);
  const item = (testID: string, mark: JSX.Element, text: string, whole: string) => (
    <View testID={testID} accessible accessibilityLabel={whole} tooltip={platform.desktop ? tip(whole) : undefined} style={{ flexDirection: "row", alignItems: "center", gap: space(1), flexShrink: 1000, minWidth: text.length < 8 || compacts() ? space(10) : ITEM_NEED }}>
      <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>{mark}</View>
      <Text class="text-muted-foreground" style={{ flexShrink: 1, minWidth: 0, numberOfLines: 1, fontSize: type.small.size, lineHeight: type.small.line }}>
        {text}
      </Text>
    </View>
  );
  return (
    <View
      testID="composer-status"
      onLayout={(e) => {
        width.set(e.bounds.size.width);
        props.onHeight(e.bounds.size.height);
      }}
      style={{ flexDirection: "row", alignItems: "center", gap: platform.desktop ? space(3) : space(2), minHeight: row.control, paddingHorizontal: space(2) }}
    >
      <View style={{ flexDirection: "row", flexShrink: 1, minWidth: 0, paddingLeft: space(2) }}>{props.setup(width)}</View>
      {props.place() && width() >= FOLDER_NEED ? item("composer-folder", <Icon glyph="folder" size="small" variant="muted" label={null} />, shortDir(props.place()!.dir), props.place()!.dir) : null}
      {props.branch() !== null ? item("composer-branch", <BranchMark />, props.branch()!, props.branch()!) : null}
      <View style={{ flex: 1 }} />
      {compacts() ? <ActionKey testID="composer-compact" label={t("composer.context.compact")} onPress={() => props.compact?.()} /> : null}
      {props.context() ? <ContextRing window={() => props.context()!} /> : null}
    </View>
  );
}
