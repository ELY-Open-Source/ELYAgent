import { computed, createAnimatedValue, effect, reduceMotion, signal, Text, untracked, View, type JSX, type PanEvent, type Signal } from "nsh";
import { land, nearer, tactile } from "../ui/motion";
import { type } from "../ui/tokens";
import { lit, ROW_H, small } from "./Rows";

/** A key's width: the longest label in either language, at the least a finger's. */
const KEY = 80;

/** On a phone, a row dragged left bares its `actions`' keys at its end and rests there, one row at a time (`swiped`). Until it is open only a drag left takes it: one up or down stays the list's, and going back from the screen's left edge starts the other way. */
export function Swipe(props: { id: string; own: string; swiped: Signal<string | null>; enabled: () => boolean; actions: () => { id: string; label: string; run: () => void }[]; children?: JSX.Element }) {
  const width = () => KEY * props.actions().length;
  /** Computed, so another row opening or closing does not put back one being dragged. */
  const open = computed(() => props.swiped() === props.own);
  /** The keys are made as a drag starts and go once the row is back over them. */
  const bared = signal(false);
  const x = createAnimatedValue(untracked(open) ? -untracked(width) : 0);
  let moves = 0;
  const rest = () => {
    const move = ++moves;
    const end = open() ? -width() : 0;
    if (end !== 0) bared.set(true);
    const back = () => move === moves && end === 0 && bared.set(false);
    if (!reduceMotion()) return void land(x, end).then(back);
    x.set(end);
    back();
  };
  const onStart = () => {
    moves++;
    bared.set(true);
    if (!open()) props.swiped.set(null);
  };
  effect(() => {
    const [on, able] = [open(), props.enabled()];
    untracked(() => {
      if (on && !able) props.swiped.set(null);
      else if (on || bared()) rest();
    });
  });
  const onEnd = (e: PanEvent) => {
    const stays = e.cancelled ? open() : nearer(e.value?.x ?? e.translation.x, e.velocity.x, [0, -width()]) !== 0;
    if (stays === open()) rest();
    else props.swiped.set(stays ? props.own : null);
  };
  /** The row goes no farther than its keys, nor to the right of its place. */
  const moved = (from: number) => x.interpolate({ inputRange: [-width(), 0], outputRange: [from - width(), from], extrapolate: "clamp" });
  return (
    <View
      testID={`swipe:${props.id}`}
      pan={props.enabled() ? { x } : undefined}
      panActivation={open() ? { activeOffsetX: 10, failOffsetY: 10 } : { direction: "left" }}
      onPanStart={props.enabled() ? onStart : undefined}
      onPanEnd={props.enabled() ? onEnd : undefined}
      style={{ height: ROW_H, overflow: "hidden" }}
    >
      <View style={{ translate: [moved(0), 0] }}>{props.children}</View>
      {bared() ? (
      <View
        accessibilityElementsHidden={!open()}
        importantForAccessibility={open() ? "auto" : "no-hide-descendants"}
        style={{ position: "absolute", top: 0, right: 0, width: width(), height: ROW_H, flexDirection: "row", translate: [moved(width()), 0], pointerEvents: open() ? "auto" : "none" }}
      >
        <Each of={props.actions()} key={(a) => a.id}>
          {(a) => (
            <View
              testID={`swipe-${a().id}:${props.id}`}
              role="button"
              accessibilityLabel={a().label}
              onPress={() => {
                props.swiped.set(null);
                a().run();
              }}
              activeStyle={{ opacity: 0.78 }}
              style={{ width: KEY, height: ROW_H, alignItems: "center", justifyContent: "center", backgroundColor: lit(), ...tactile("opacity") }}
            >
              <Text class="text-foreground" style={{ ...small, numberOfLines: 1, fontWeight: type.smallStrong.weight }}>
                {a().label}
              </Text>
            </View>
          )}
        </Each>
      </View>
      ) : null}
    </View>
  );
}
