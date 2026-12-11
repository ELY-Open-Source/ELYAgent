import { createAnimatedValue, mount, reduceMotion, setAccessibilityFocus, signal, Text, token, View, type PanEvent, type ViewRef } from "nsh";
import { Window } from "nsh/desktop";
import { t } from "nsh/i18n";
import { IconButton } from "../ui/kit";
import { Liquid } from "../ui/liquid";
import { crossFade, curve, duration, early, glide, land, late, nearer } from "../ui/motion";
import { space, type } from "../ui/tokens";

const PAD = space(6);
const LINE = space(6);
const CARD = { width: 320, height: PAD * 2 + LINE };
const PANEL = 480;
const DROP = { r1: 20, r2: 12, reach: 160, height: space(24) };
/** How far a downward drag of the panel goes before it closes. */
const DISMISS = space(50);
/** The card's row title shows at body size and scales up into the panel's 18 px heading. */
const SMALL = type.body.size / type.title.size;

function Demo() {
  const area = signal({ width: 0, height: 0 });
  const open = signal(false);
  const lifted = signal(false);
  const split = signal(false);
  const reveal = createAnimatedValue(0);
  const shown = createAnimatedValue(1);
  const grow = createAnimatedValue(SMALL);
  const drag = createAnimatedValue(0);
  const drop = createAnimatedValue(0);
  const dropShown = createAnimatedValue(1);
  /** The card's and the drop's latest moves: an older move's late steps check these and step aside. */
  let moves = 0;
  let flings = 0;
  const panel = () => ({ width: Math.max(0, Math.min(PANEL, area().width - CARD.width - PAD * 3)), height: Math.max(0, area().height - PAD * 2) });
  const shrink = drag.interpolate({ inputRange: [-DISMISS, 0, DISMISS], outputRange: [0.82, 1, 0.82] });
  let card: ViewRef | undefined;
  let heading: ViewRef | undefined;

  const grab = () => {
    ++moves;
    lifted.set(true);
    shown.set(1);
  };
  const settle = (id: number) => id === moves && lifted.set(false);
  /** Under reduced motion the card only fades: what moves it without the finger happens while it is out of sight. */
  const fade = (id: number, change: () => void) =>
    void crossFade(shown, () => id === moves, () => {
      drag.set(0);
      lifted.set(false);
      change();
    });
  const move = (next: boolean, velocity: number, then: () => void) => {
    const id = ++moves;
    const change = () => {
      open.set(next);
      then();
    };
    if (reduceMotion())
      return fade(id, () => {
        reveal.set(next ? 1 : 0);
        grow.set(next ? 1 : SMALL);
        change();
      });
    const ms = duration("sheet");
    lifted.set(true);
    void Promise.all([land(drag, 0, velocity), new Promise((done) => setTimeout(done, ms))]).then(() => settle(id));
    card?.animateLayout(curve(ms));
    change();
    glide(grow, next ? 1 : SMALL, ms);
    (next ? late : early)(reveal, ms);
  };
  const show = () =>
    move(true, 0, () => {
      heading?.focus();
      if (heading) setAccessibilityFocus(heading);
    });
  const hide = (velocity = 0) =>
    move(false, velocity, () => {
      card?.focus();
      if (card) setAccessibilityFocus(card);
    });
  const release = (e: PanEvent) => {
    if (!e.cancelled && nearer(e.value?.y ?? 0, e.velocity.y, [0, DISMISS]) === DISMISS) return hide(e.velocity.y);
    const id = ++moves;
    if (reduceMotion()) return fade(id, () => {});
    void land(drag, 0, e.cancelled ? 0 : e.velocity.y).then(() => settle(id));
  };
  const hold = () => {
    ++flings;
    dropShown.set(1);
  };
  const fling = (end: number, velocity: number) => {
    const id = ++flings;
    if (reduceMotion())
      return void crossFade(dropShown, () => id === flings, () => {
        drop.set(end);
        split.set(end > 0);
      });
    split.set(end > 0);
    void land(drop, end, velocity);
  };
  const letGo = (e: PanEvent) => {
    if (e.cancelled) return fling(split() ? DROP.reach : 0, 0);
    fling(nearer(e.value?.x ?? 0, e.velocity.x, [0, DROP.reach]), e.velocity.x);
  };

  return (
    <View testID="motion" class="flex-1 bg-background" onLayout={(e) => area.set(e.bounds.size)}>
      <View
        testID="card"
        ref={(r) => (card = r)}
        role={open() ? undefined : "button"}
        onPress={open() ? undefined : show}
        pan={open() ? { y: drag } : undefined}
        onPanStart={open() ? grab : undefined}
        onPanEnd={open() ? release : undefined}
        class="bg-card border border-border"
        style={{
          position: "absolute",
          overflow: "hidden",
          zIndex: lifted() ? 1 : 0,
          borderRadius: token("radius"),
          ...(open() ? { left: area().width - PAD - panel().width, top: PAD, ...panel() } : { left: PAD, top: PAD, ...CARD }),
          opacity: shown,
          translate: [0, drag],
          scale: reduceMotion() ? 1 : shrink,
        }}
      >
        <Text
          ref={(r) => (heading = r)}
          role="header"
          focusable={open()}
          class="text-foreground focus-visible:text-ring"
          style={{ position: "absolute", left: PAD, top: PAD, width: CARD.width - PAD * 2, fontSize: type.title.size, fontWeight: "600", lineHeight: LINE, numberOfLines: 1, scale: grow, transformOrigin: "left center" }}
        >
          {t("motion.card")}
        </Text>
        <View accessibilityElementsHidden={!open()} style={{ position: "absolute", top: PAD - space(1), right: PAD - space(1), opacity: reveal, pointerEvents: open() ? "auto" : "none" }}>
          <IconButton testID="close" focusable={open()} glyph="close" label={t("motion.close")} variant="quiet" size="small" onPress={() => hide()} />
        </View>
        <Text
          testID="body"
          accessibilityElementsHidden={!open()}
          class="text-muted-foreground"
          style={{ position: "absolute", left: PAD, top: PAD * 2 + LINE, width: Math.max(0, panel().width - PAD * 2), fontSize: type.body.size, lineHeight: LINE, opacity: reveal }}
        >
          {t("motion.body")}
        </Text>
      </View>
      <View
        testID="drop"
        role="button"
        accessibilityLabel={t("motion.drop")}
        accessibilityState={{ expanded: split() }}
        onPress={() => fling(split() ? 0 : DROP.reach, 0)}
        pan={{ x: drop }}
        onPanStart={hold}
        onPanEnd={letGo}
        style={{ position: "absolute", left: PAD, top: PAD * 3 + CARD.height, width: CARD.width, height: DROP.height, opacity: dropShown }}
      >
        <Liquid {...DROP} width={CARD.width} at={drop} />
      </View>
    </View>
  );
}

mount(() => (
  <Window id="main" title={t("motion.title")}>
    <Demo />
  </Window>
));
