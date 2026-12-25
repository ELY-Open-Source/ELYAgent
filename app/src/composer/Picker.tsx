import { cleanup, computed, createAnimatedValue, effect, keymap, OffscreenCanvas, Overlay, platform, reduceMotion, setAccessibilityFocus, signal, Text, token, untracked, View, windowSize, type ListRef, type ViewRef } from "nsh";
import { hairline, tip } from "../settings/controls";
import { menuUp } from "../ui/escape";
import { Icon, List } from "../ui/kit";
import { crossFade, duration, slide, tactile } from "../ui/motion";
import { dim, icon, radius, row, space, type } from "../ui/tokens";

export type PickerItem = {
  value: string;
  label: string;
  /** What screen readers hear in place of `label`. */
  spoken?: string;
  group?: string | null;
  disabled?: boolean;
};

export type PickerProps = {
  testID: string;
  label: () => string;
  display: () => string;
  /** The chosen value as screen readers hear it. */
  spoken?: () => string | null;
  empty: () => string;
  items: () => readonly PickerItem[];
  value: () => string | null;
  disabled: () => boolean;
  onSelect: (value: string) => void;
  /** Called immediately when the menu opens, so the caller can refresh choices without delaying the expansion. */
  onOpen?: () => void;
  /** Called when the user clicks an enabled trigger whose list is currently empty (e.g. recovering from an initial list failure). */
  onEmptyPress?: () => void;
  /** Reactive gate for `onEmptyPress`; defaults to true when `onEmptyPress` is provided. */
  canRecover?: () => boolean;
  /** On a phone, which has no hover, the button's name wraps to show whole. */
  wraps?: boolean;
  /** Which side of the trigger the expanded menu grows toward; defaults to "top". */
  placement?: "top" | "bottom";
  /** Optional scope key (e.g. sessionKey); changing it closes any open menu immediately so choices never apply to a different scope. */
  resetKey?: () => string;
  /** Optional connectivity gate; going offline closes any open or fading-out menu immediately. */
  online?: () => boolean;
  /** Optional visibility gate: stays mounted while an open menu finishes its closing fade, then unmounts cleanly. */
  present?: () => boolean;
  /** Called instead of focusing the trigger when closing finishes while `present()` is false. */
  onVanish?: () => void;
};

type MenuRow =
  | { kind: "group"; key: string; label: string; gap: boolean }
  | { kind: "item"; key: string; item: PickerItem; index: number; gap: boolean };

export const MIN_MENU_WIDTH = 220;
const MAX_MENU_WIDTH = 360;
/** The room a menu keeps from the window's edges. */
export const MENU_MARGIN = space(3);
/** A menu button's page x and width. */
type Spot = { x: number; width: number };
/** A menu grows from its button's left edge, or from its right edge when the right lacks the widest menu and the left has more room; `room` keeps it inside the window, also from a button scrolled partly out of it, which NSH 0.9.0's Windows host does not do across. */
export function menuSide(at: Spot) {
  const right = windowSize().width - MENU_MARGIN - at.x;
  const left = at.x + at.width - MENU_MARGIN;
  const widest = Math.min(MAX_MENU_WIDTH, windowSize().width - 2 * MENU_MARGIN);
  return right < MAX_MENU_WIDTH && left > right ? { align: "end" as const, room: Math.min(widest, left) } : { align: "start" as const, room: Math.min(widest, right) };
}
/** Where a menu button sits; `locate(onReady)` checks generation and runs `onReady` in the same microtask; `reposition()` refreshes coordinates without cancelling pending opens. */
export function spotOf(trigger: () => Pick<ViewRef, "measure"> | undefined) {
  const spot = signal<Spot>({ x: 0, width: 0 }, { equals: (a, b) => a.x === b.x && a.width === b.width });
  let seq = 0;
  let alive = true;
  const apply = (laid: Awaited<ReturnType<ViewRef["measure"]>> | undefined) => {
    if (laid) spot.set({ x: laid.pagePosition.x, width: laid.bounds.size.width });
  };
  const cancel = () => {
    ++seq;
  };
  const dispose = () => {
    alive = false;
    ++seq;
  };
  const reposition = async () => {
    const mine = seq;
    const laid = await trigger()?.measure();
    if (!alive || mine !== seq) return;
    apply(laid);
  };
  const locate = async (onReady: () => void) => {
    const mine = ++seq;
    const laid = await trigger()?.measure();
    if (!alive || mine !== seq) return;
    apply(laid);
    onReady();
  };
  return { spot, locate, reposition, cancel, dispose };
}
export const MAX_MENU_HEIGHT = 320;
/** A menu button's slot in its row: it shrinks only when the button has a line to itself and still does not fit. */
export const TRIGGER = { flexShrink: 1, minWidth: 0 } as const;
/** The widest a menu button gets; a longer name ends in an ellipsis. */
const TRIGGER_WIDTH = 240;
const GROUP_HEIGHT = platform.desktop ? space(6) : space(7);
export const ITEM_HEIGHT = platform.desktop ? row.text : space(9);
/** Space before a menu row's mark and after its label. */
export const ROW_INSET = platform.desktop ? space(2) : space(3);
const GROUP_GAP = space(2);

let pen: ReturnType<OffscreenCanvas["getContext"]> | undefined;
/** The width `text` takes uncut on one line at the small size. */
function fullWidth(text: string, weight: number): number {
  pen ??= new OffscreenCanvas(1, 1).getContext("2d");
  // The canvas keeps every call since it was last cleared whole.
  pen!.clearRect(0, 0, 1, 1);
  pen!.font = `${weight} ${type.small.size}px "${token("font-sans")}"`;
  return pen!.measureText(text).width;
}

/** A one-line name's full text as a desktop tooltip while its box cuts it short: `onLayout` goes on the text, `tooltip` on what the pointer rests on (T200). */
function cutName(text: () => string, weight: () => number) {
  const width = signal(0);
  const cut = computed(() => platform.desktop && width() > 0 && fullWidth(text(), weight()) > width() + 0.5);
  return { onLayout: (e: { bounds: { size: { width: number } } }) => width.set(e.bounds.size.width), tooltip: () => (cut() ? <View style={{ maxWidth: windowSize().width - 2 * MENU_MARGIN }}>{tip(text())}</View> : undefined) };
}

/** Builds flat virtual-list rows and exact row indexes (accounting for group headers) for a menu. */
function buildLayout(list: readonly PickerItem[]) {
  const rows: MenuRow[] = [];
  const itemRowIndex = new Map<string, number>();
  let lastGroup: string | null | undefined;
  let totalHeight = space(2);
  list.forEach((item, index) => {
    const groupChanged = index > 0 && item.group !== lastGroup;
    const showGroup = item.group != null && item.group !== lastGroup;
    lastGroup = item.group;
    if (showGroup) {
      rows.push({ kind: "group", key: `g:${index}:${item.group}`, label: item.group!, gap: groupChanged });
      totalHeight += GROUP_HEIGHT + (groupChanged ? GROUP_GAP : 0);
    }
    const itemGap = groupChanged && !showGroup;
    itemRowIndex.set(item.value, rows.length);
    rows.push({ kind: "item", key: `i:${item.value}`, item, index, gap: itemGap });
    totalHeight += ITEM_HEIGHT + (itemGap ? GROUP_GAP : 0);
  });
  return { rows, itemRowIndex, listHeight: Math.min(MAX_MENU_HEIGHT, totalHeight) };
}

/** Whether `item` is the menu's value, or one of its values when a menu checks a row per group. */
function chosen(value: string | readonly string[] | null, item: string): boolean {
  return Array.isArray(value) ? value.includes(item) : value === item;
}

export type MenuListProps = {
  testID: string;
  items: () => readonly PickerItem[];
  value: () => string | readonly string[] | null;
  /** The most the list may take: the room the overlay leaves. */
  maxHeight: () => number;
  /** Show the leading checkmark gutter (default true; false for action menus with no selected value). */
  showCheck?: boolean;
  /** True while the menu is fading out after a selection: blocks further pointer and keyboard picks. */
  closing?: () => boolean;
  onChoose: (value: string) => void;
};

/** Menu rows with arrow keys; stays mounted while `items()` refreshes so List cells and keyboard focus survive updates. */
export function MenuList(props: MenuListProps) {
  const layout = computed(() => buildLayout(props.items()));
  const firstEnabled = (list: readonly PickerItem[]) => list.findIndex((i) => !i.disabled);
  const initialItems = props.items();
  const initialValue = props.value();
  const matchedIdx = initialItems.findIndex((i) => typeof initialValue === "string" && i.value === initialValue && !i.disabled);
  const fallbackIdx = firstEnabled(initialItems);
  const initialIdx = matchedIdx >= 0 ? matchedIdx : Math.max(0, fallbackIdx);
  const initialVal = initialItems[initialIdx] && !initialItems[initialIdx].disabled ? initialItems[initialIdx].value : null;
  const initialRow = initialVal !== null ? (layout().itemRowIndex.get(initialVal) ?? 0) : 0;

  let listRef: ListRef | undefined;
  /** The rows' laid-out height, where names wrap; null until measured. */
  const wrapped = signal<number | null>(null);
  let focusedValue: string | null = initialVal;
  let focusedIndex = initialIdx;
  let pendingFocus: string | null = initialVal;
  const mounted = new Map<ViewRef, string>();

  const focusNode = (el: ViewRef, val: string) => {
    pendingFocus = null;
    focusedValue = val;
    focusedIndex = Math.max(0, props.items().findIndex((i) => i.value === val));
    el.focus();
    setAccessibilityFocus(el);
  };

  const focusItem = (val: string) => {
    const list = props.items();
    const idx = list.findIndex((i) => i.value === val);
    if (idx < 0 || list[idx].disabled) return;
    focusedValue = val;
    focusedIndex = idx;
    const rowIdx = layout().itemRowIndex.get(val);
    if (rowIdx !== undefined) listRef?.scrollToIndex({ index: rowIdx, animated: false });
    for (const [el, shown] of mounted) {
      if (shown === val) {
        focusNode(el, val);
        return;
      }
    }
    pendingFocus = val;
  };

  effect(() => {
    const list = props.items();
    if (!list.length) return;
    if (focusedValue !== null) {
      const kept = list.findIndex((i) => i.value === focusedValue && !i.disabled);
      if (kept >= 0) {
        focusedIndex = kept;
        return;
      }
    }
    const clamped = Math.min(Math.max(0, focusedIndex), list.length - 1);
    const next = list.slice(clamped).find((i) => !i.disabled) ?? list.find((i) => !i.disabled);
    if (next) focusItem(next.value);
    else {
      focusedValue = null;
      pendingFocus = null;
    }
  });

  const step = (delta: number) => {
    const list = props.items();
    if (!list.length) return;
    const cur = focusedValue !== null ? list.findIndex((i) => i.value === focusedValue) : -1;
    let idx = cur < 0 ? (delta > 0 ? 0 : list.length - 1) : (cur + delta + list.length) % list.length;
    for (let tried = 0; tried < list.length; tried++) {
      if (!list[idx].disabled) {
        focusItem(list[idx].value);
        return;
      }
      idx = (idx + delta + list.length) % list.length;
    }
  };

  keymap.bind({
    down: () => { if (!props.closing?.()) step(1); },
    up: () => { if (!props.closing?.()) step(-1); },
    home: () => {
      if (props.closing?.()) return;
      const first = props.items().find((i) => !i.disabled);
      if (first) focusItem(first.value);
    },
    end: () => {
      if (props.closing?.()) return;
      const list = props.items();
      for (let i = list.length - 1; i >= 0; i--) {
        if (!list[i].disabled) {
          focusItem(list[i].value);
          return;
        }
      }
    },
  });

  return (
    <List
      ref={(r) => (listRef = r)}
      keyboardShouldPersistTaps="handled"
      each={layout().rows}
      keyExtractor={(row) => row.key}
      initialScrollIndex={initialRow}
      onContentSizeChange={platform.desktop ? undefined : (e) => wrapped.set(e.size.height)}
      style={{ height: Math.min(wrapped() ?? layout().listHeight, MAX_MENU_HEIGHT, props.maxHeight()) }}
      contentStyle={{ paddingVertical: space(1) }}
    >
      {(row) => {
        const kind = computed(() => row().kind);
        const group = () => row() as Extract<MenuRow, { kind: "group" }>;
        const entry = () => row() as Extract<MenuRow, { kind: "item" }>;
        const selected = () => chosen(props.value(), entry().item.value);
        const itemDisabled = () => Boolean(entry().item.disabled);
        const showCheck = props.showCheck ?? true;
        const name = cutName(() => (kind() === "item" ? entry().item.label : ""), () => (kind() === "item" && selected() ? type.smallStrong.weight : type.small.weight));
        let itemEl: ViewRef | undefined;
        effect(() => {
          if (!itemEl) return;
          if (kind() !== "item") {
            mounted.delete(itemEl);
            return;
          }
          const val = entry().item.value;
          mounted.set(itemEl, val);
          if (pendingFocus === val && !itemDisabled()) focusNode(itemEl, val);
        });
        cleanup(() => {
          if (itemEl) mounted.delete(itemEl);
        });
        return (
          <View>
            {kind() === "group" ? (
              <View style={{ height: GROUP_HEIGHT + (group().gap ? GROUP_GAP : 0), justifyContent: "flex-end", paddingHorizontal: ROW_INSET, paddingBottom: space(1) }}>
                <Text
                  class="text-muted-foreground"
                  style={{
                    fontSize: type.small.size,
                    lineHeight: type.small.line,
                    fontWeight: type.smallStrong.weight,
                    numberOfLines: 1,
                  }}
                >
                  {group().label}
                </Text>
              </View>
            ) : (
              <View style={entry().gap ? { paddingTop: GROUP_GAP } : undefined}>
                <View
                  ref={(el) => {
                    if (itemEl && itemEl !== el) mounted.delete(itemEl);
                    itemEl = el;
                    if (!el) return;
                    const val = entry().item.value;
                    mounted.set(el, val);
                    if (pendingFocus === val && !itemDisabled()) focusNode(el, val);
                  }}
                  testID={`${props.testID}:item:${entry().index}`}
                  role="menuitem"
                  disabled={itemDisabled()}
                  focusable={!itemDisabled()}
                  accessibilityLabel={entry().item.spoken ?? entry().item.label}
                  accessibilityState={{ selected: selected(), disabled: itemDisabled() }}
                  tooltip={name.tooltip()}
                  hoverStyle={itemDisabled() ? undefined : { backgroundColor: token("muted") }}
                  activeStyle={itemDisabled() ? undefined : { opacity: 0.78 }}
                  focusVisibleStyle={itemDisabled() ? undefined : { backgroundColor: token("muted") }}
                  onFocus={() => {
                    focusedValue = entry().item.value;
                    focusedIndex = entry().index;
                  }}
                  onPress={() => {
                    if (!itemDisabled() && !props.closing?.()) props.onChoose(entry().item.value);
                  }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space(2),
                    minHeight: ITEM_HEIGHT,
                    paddingVertical: platform.desktop ? 0 : space(1),
                    paddingHorizontal: ROW_INSET,
                    opacity: itemDisabled() ? dim : 1,
                    ...tactile("background-color, opacity"),
                  }}
                >
                  {showCheck ? (
                    <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
                      {selected() ? <Icon glyph="check" variant="accent" size="small" label={null} /> : null}
                    </View>
                  ) : null}
                  <Text
                    class={selected() || !showCheck ? "text-foreground" : "text-muted-foreground"}
                    onLayout={name.onLayout}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      numberOfLines: platform.desktop ? 1 : undefined,
                      fontSize: type.small.size,
                      lineHeight: type.small.line,
                      fontWeight: selected() ? type.smallStrong.weight : type.small.weight,
                    }}
                  >
                    {entry().item.label}
                  </Text>
                </View>
              </View>
            )}
          </View>
        );
      }}
    </List>
  );
}

/** A menu's way out, in milliseconds, and the scale it grows from and goes back to at its button. */
export const LEAVE = 120;
export const GROW = 0.96;

/** The open state of a menu that takes its button's place: it grows from its button and goes back to it, turning around where it is when asked to; it cross-fades under reduced motion, and closes at once when the session changes, the connection drops or it may no longer be open. */
export function createMenu(props: {
  canOpen: () => boolean;
  onOpen?: () => void;
  /** The user closed the menu; `focus` goes back to its button. */
  onClosed: (focus: () => void) => void;
  resetKey?: () => string;
  online?: () => boolean;
}) {
  const open = signal(false);
  const closing = signal(false);
  const box = signal({ width: 0, height: 0 });
  const shell = createAnimatedValue(1);
  const reveal = createAnimatedValue(1);
  let trigger: ViewRef | undefined;
  const { spot, locate, reposition, cancel, dispose } = spotOf(() => trigger);
  let moves = 0;
  /** Target open state, updated ahead of reduced-motion cross-fade so rapid presses reverse immediately. */
  let target = false;

  const holds: ((on: boolean) => void)[] = [];
  const fading = (on: boolean) => {
    for (const hold of holds) hold(on);
    closing.set(on);
  };
  const focus = () => {
    if (!trigger) return;
    trigger.focus();
    setAccessibilityFocus(trigger);
  };
  const land = (next: boolean) => {
    if (!next) fading(false);
    open.set(next);
    if (!next) props.onClosed(focus);
  };

  const setOpen = (next: boolean) => {
    if (next === target || (next && !props.canOpen())) return;
    target = next;
    fading(!next);
    const id = ++moves;
    if (next) props.onOpen?.();
    if (reduceMotion()) {
      void crossFade(shell, () => id === moves, () => {
        reveal.set(1);
        land(next);
      });
      return;
    }
    shell.set(1);
    if (!next) return void slide(reveal, 0, LEAVE).then(() => id === moves && land(false));
    if (!open()) reveal.set(0);
    land(true);
    void slide(reveal, 1, duration("sheet"));
  };

  const drop = () => {
    ++moves;
    cancel();
    target = false;
    fading(false);
    shell.set(1);
    reveal.set(1);
    open.set(false);
  };

  let lastKey = untracked(() => props.resetKey?.());
  effect(() => {
    const key = props.resetKey?.();
    const online = props.online ? props.online() : true;
    const ok = props.canOpen();
    if (key !== lastKey || !online) {
      lastKey = key;
      drop();
    } else if (!ok) {
      cancel();
      if (target) drop();
    }
  });
  cleanup(() => {
    dispose();
    drop();
  });

  return {
    open,
    closing,
    box,
    shell,
    reveal,
    anchor: () => trigger,
    ref: (el: ViewRef | undefined) => (trigger = el),
    side: () => menuSide(spot()),
    reposition: () => void reposition(),
    /** `read`, kept as it was when the menu closed until it is gone, so what changes meanwhile does not resize it. */
    hold: <T,>(read: () => T) => {
      const kept = signal<{ at: T } | null>(null);
      holds.push((on) => kept.set(on ? { at: untracked(read) } : null));
      return () => {
        const held = kept();
        return held ? held.at : read();
      };
    },
    /** The menu is up, or on its way. */
    wanted: () => target,
    toggle: () =>
      void locate(() => {
        if (props.canOpen()) setOpen(!target);
      }),
    close: () => setOpen(false),
    /** What the pill whose place the menu takes shows of itself. */
    pill: (off: boolean) => (open() ? 0 : off ? shell.interpolate({ inputRange: [0, 1], outputRange: [0, dim] }) : shell),
  };
}
type Menu = ReturnType<typeof createMenu>;

export type MenuPanelProps = {
  testID: string;
  label: () => string;
  items: () => readonly PickerItem[];
  value: () => string | readonly string[] | null;
  menu: Menu;
  placement: "top" | "bottom";
  showCheck?: boolean;
  onChoose: (value: string) => void;
};

/** Expanded menu overlay in place of its trigger, growing from the trigger's corner (A54). */
export function MenuPanel(props: MenuPanelProps) {
  const { menu } = props;
  menuUp();
  return (
    <Overlay
      anchor={menu.anchor()}
      placement={props.placement}
      align={menu.side().align}
      offset={-menu.box().height}
      margin={MENU_MARGIN}
      onPosition={menu.reposition}
      onPressOutside={menu.close}
      onCancel={menu.close}
    >
      <View
        testID={`${props.testID}:menu`}
        role="menu"
        accessibilityLabel={props.label()}
        class="bg-card"
        style={{
          overflow: "hidden",
          minWidth: Math.min(Math.max(menu.box().width, MIN_MENU_WIDTH), menu.side().room),
          maxWidth: menu.side().room,
          borderWidth: 1,
          borderColor: hairline(),
          borderRadius: radius.panel,
          opacity: reduceMotion() ? menu.shell : menu.reveal,
          scale: reduceMotion() ? undefined : menu.reveal.interpolate({ inputRange: [0, 1], outputRange: [GROW, 1] }),
          transformOrigin: `${menu.side().align === "end" ? "right" : "left"} ${props.placement === "top" ? "bottom" : "top"}`,
          pointerEvents: menu.closing() ? "none" : "auto",
        }}
      >
        <MenuList testID={props.testID} items={props.items} value={props.value} maxHeight={() => MAX_MENU_HEIGHT} showCheck={props.showCheck} closing={menu.closing} onChoose={props.onChoose} />
      </View>
    </Overlay>
  );
}

/** The button of a menu: what is chosen on one line and a chevron, with the whole name as a tooltip while it is cut short. */
export function MenuButton(props: {
  ref: (el: ViewRef | undefined) => void;
  testID: string;
  label: string;
  spoken?: string | null;
  text: () => string;
  muted: boolean;
  open: boolean;
  disabled: boolean;
  wraps?: boolean;
  maxWidth?: number;
  onLayout?: (e: { bounds: { size: { width: number; height: number } } }) => void;
  onPress: () => void;
}) {
  const name = cutName(props.text, () => type.smallStrong.weight);
  return (
    <View
      ref={props.ref}
      testID={props.testID}
      role="button"
      disabled={props.disabled}
      focusable={!props.disabled}
      accessibilityLabel={props.label}
      accessibilityValue={props.spoken ? { text: props.spoken } : undefined}
      accessibilityState={{ expanded: props.open, disabled: props.disabled }}
      hoverStyle={props.disabled ? undefined : { backgroundColor: token("muted") }}
      activeStyle={props.disabled ? undefined : { opacity: 0.78 }}
      focusVisibleStyle={props.disabled ? undefined : { backgroundColor: token("muted") }}
      tooltip={props.open ? undefined : name.tooltip()}
      onLayout={props.onLayout}
      onPress={props.onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space(1),
        minHeight: space(8),
        maxWidth: props.maxWidth ?? TRIGGER_WIDTH,
        marginLeft: -space(2),
        paddingHorizontal: space(2),
        borderRadius: radius.control,
        backgroundColor: props.open ? token("muted") : undefined,
        opacity: props.disabled ? dim : 1,
        ...tactile("background-color, opacity"),
      }}
    >
      <Text
        class={props.muted ? "text-muted-foreground" : "text-foreground"}
        onLayout={name.onLayout}
        style={{ flexShrink: 1, minWidth: 0, fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight, numberOfLines: props.wraps && !platform.desktop ? undefined : 1 }}
      >
        {props.text()}
      </Text>
      <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
        <Icon glyph="chevronDown" variant="muted" size="small" label={null} />
      </View>
    </View>
  );
}

/** Button that opens an opaque menu in its place: the menu grows from it, and cross-fades under reduced motion. */
export function Picker(props: PickerProps) {
  const present = () => (props.present ? props.present() : true);
  const canOpen = () => present() && !props.disabled() && props.items().length > 0;
  const canRecover = () => present() && !props.disabled() && props.items().length === 0 && Boolean(props.onEmptyPress) && (props.canRecover ? props.canRecover() : true);
  const canInteract = () => canOpen() || canRecover();

  const menu = createMenu({
    canOpen,
    onOpen: props.onOpen,
    onClosed: (focus) => {
      if (!present()) props.onVanish?.();
      else if (!props.disabled()) focus();
    },
    resetKey: props.resetKey,
    online: props.online,
  });
  const { open } = menu;

  const toggle = () => (canRecover() ? props.onEmptyPress?.() : menu.toggle());

  const choose = (value: string) => {
    if (!menu.wanted()) return;
    menu.close();
    props.onSelect(value);
  };

  const shownItems = menu.hold(() => props.items());
  const shownValue = menu.hold(() => props.value());
  const shownDisplay = menu.hold(() => props.display());
  const current = () => shownDisplay() || props.empty();
  const muted = () => !shownDisplay();

  return (
    <>
      {present() || open() ? (
        <View style={TRIGGER}>
          <View style={{ opacity: open() ? 0 : menu.shell, ...tactile("opacity") }}>
            <MenuButton
              ref={menu.ref}
              testID={props.testID}
              label={props.label()}
              spoken={props.spoken?.()}
              text={current}
              muted={muted()}
              open={open()}
              disabled={!canInteract()}
              wraps={props.wraps}
              onLayout={(e) => menu.box.set(e.bounds.size)}
              onPress={toggle}
            />
          </View>
          {open() ? (
            <MenuPanel testID={props.testID} label={props.label} items={shownItems} value={shownValue} menu={menu} placement={props.placement ?? "top"} onChoose={choose} />
          ) : null}
        </View>
      ) : null}
    </>
  );
}
