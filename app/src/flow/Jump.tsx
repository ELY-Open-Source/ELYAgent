import { createAnimatedValue, effect, platform, reduceMotion, signal, View } from "nsh";
import { t } from "nsh/i18n";
import { IconKey } from "../settings/controls";
import { duration, fade, nudge, slide } from "../ui/motion";
import { space } from "../ui/tokens";

const DOT = 6;

/** The key over the list's end that brings back its latest, with a dot once something came that is not in view. */
export function Jump(props: { away: () => boolean; news: () => boolean; onPress: () => void }) {
  const shown = createAnimatedValue(0);
  /** Shown until its fade out ends. */
  const faded = signal(true);
  const there = () => props.away() || !faded();
  let turn = 0;
  effect(() => {
    const away = props.away();
    const n = ++turn;
    void (reduceMotion() ? fade(shown, away ? 1 : 0) : slide(shown, away ? 1 : 0, duration("indicator"))).then(() => {
      if (n === turn) faded.set(!away);
    });
  });
  return (
    <View style={{ position: "absolute", left: 0, right: 0, bottom: space(3), alignItems: "center", pointerEvents: "box-none" }}>
      {there() ? (
        <View
          class="bg-card border-border"
          style={{ borderWidth: 1, borderRadius: 999, opacity: shown, translate: reduceMotion() ? undefined : [0, nudge(shown)] }}
        >
          <IconKey testID="flow-latest" glyph="chevronDown" label={t(props.news() ? "flow.latest.new" : "flow.latest")} disabled={!props.away()} onPress={props.onPress} />
          {props.news() ? <View testID="flow-latest-new" class="bg-accent" style={{ position: "absolute", top: platform.desktop ? 3 : 6, right: platform.desktop ? 3 : 6, width: DOT, height: DOT, borderRadius: DOT / 2 }} /> : null}
        </View>
      ) : null}
    </View>
  );
}
