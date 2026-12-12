import { cleanup, computed, createAnimatedValue, effect, reduceMotion, setAccessibilityFocus, signal, Text, token, View, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { Icon } from "../ui/kit";
import { crossFade, curve, duration, glide, late } from "../ui/motion";
import { icon, space, type } from "../ui/tokens";

export type ThreadHeaderProps = {
  /** Changes on navigation to a different thread; live title updates keep the same key. */
  transitionKey: () => string;
  /** Shared-bounds key matching the clicked sidebar row or Worker back button; null skips shared transition. */
  shareKey: () => string | null;
  /** Font size of the source title so resizing text scales smoothly instead of cross-fading. */
  originFontSize: () => number;
  title: () => string;
  /** Main session title shown in the back button on a Worker thread; null on a main thread. */
  parentTitle: () => string | null;
  /** Shared-bounds key held by the Worker back button so returning continues into the main title. */
  backShareKey: () => string | null;
  onBack?: () => void;
  /** Called with the active `shareKey` while the title is gliding, and `null` once settled. */
  onFlying?: (shareKey: string | null) => void;
};

const BACK_MAX_WIDTH = 220;

/** Conversation header paired via NSH `sharedElement` with sidebar rows and the Worker back trigger, scaling text without cross-fading. */
export function ThreadHeader(props: ThreadHeaderProps) {
  const displayedTitle = signal(props.title());
  const displayedParent = signal(props.parentTitle());
  const settledKey = signal<string | null>(null);
  /** Parity flips synchronously with `transitionKey()` so the new `<View sharedElement>` mounts in the same commit the source row unmounts. */
  const slot = computed(() => {
    const key = props.transitionKey();
    const seq = Number(key.slice(key.lastIndexOf(":") + 1));
    return Number.isFinite(seq) && seq % 2 === 1;
  });
  const sc = createAnimatedValue(1);
  const shown = createAnimatedValue(1);
  const backShown = createAnimatedValue(1);

  let titleRef: ViewRef | undefined;
  let moves = 0;
  let lastKey: string | null = null;
  let fading = false;
  let pendingFocus = false;

  const focusTitle = () => {
    if (!titleRef) {
      pendingFocus = true;
      return;
    }
    pendingFocus = false;
    titleRef.focus();
    setAccessibilityFocus(titleRef);
  };

  effect(() => {
    const key = props.transitionKey();
    const nextTitle = props.title();
    const nextParent = props.parentTitle();
    if (key === lastKey) {
      if (!fading) {
        displayedTitle.set(nextTitle);
        displayedParent.set(nextParent);
      }
      return;
    }
    const prevKey = lastKey;
    lastKey = key;
    const id = ++moves;
    const share = props.shareKey();
    focusTitle();

    if (reduceMotion()) {
      sc.set(1);
      backShown.set(1);
      props.onFlying?.(null);
      if (prevKey !== null) {
        fading = true;
        void crossFade(shown, () => id === moves, () => {
          fading = false;
          displayedTitle.set(props.title());
          displayedParent.set(props.parentTitle());
        }).then(() => {
          if (id === moves) fading = false;
        });
      } else {
        fading = false;
        displayedTitle.set(nextTitle);
        displayedParent.set(nextParent);
        if (share) {
          shown.set(0);
          void shown.timing(1, { duration: 150 });
        } else {
          shown.set(1);
        }
      }
      return;
    }

    fading = false;
    displayedTitle.set(nextTitle);
    displayedParent.set(nextParent);
    shown.set(1);
    if (!share) {
      sc.set(1);
      backShown.set(1);
      props.onFlying?.(null);
      return;
    }

    const ms = duration("sheet");
    const startScale = props.originFontSize() / type.title.size;
    sc.set(startScale);
    props.onFlying?.(share);
    const anims: Promise<unknown>[] = [glide(sc, 1, ms)];
    if (nextParent !== null) {
      backShown.set(0);
      anims.push(late(backShown, ms));
    } else {
      backShown.set(1);
    }
    Promise.all(anims).then(() => {
      if (id === moves) {
        settledKey.set(key);
        props.onFlying?.(null);
      }
    });
  });

  cleanup(() => {
    ++moves;
    props.onFlying?.(null);
  });

  const transition = () => (reduceMotion() ? null : curve(duration("sheet")));
  const activeShare = () => {
    const share = props.shareKey();
    if (reduceMotion() || !share || settledKey() === props.transitionKey()) return undefined;
    return share;
  };

  return (
    <View
      testID="thread-header"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space(3),
        paddingHorizontal: space(6),
        paddingTop: space(5),
        paddingBottom: space(3),
      }}
    >
      {displayedParent() !== null ? (
        <View
          testID="thread-back"
          role="button"
          focusable
          accessibilityLabel={t("thread.back")}
          hoverStyle={{ backgroundColor: token("muted") }}
          focusVisibleStyle={{ backgroundColor: token("muted") }}
          onPress={() => props.onBack?.()}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space(1),
            maxWidth: BACK_MAX_WIDTH,
            minHeight: space(8),
            marginLeft: -space(2),
            paddingHorizontal: space(2),
            borderRadius: token("radius"),
            opacity: backShown,
          }}
        >
          <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", rotate: "180deg" }}>
            <Icon glyph="arrowRight" variant="muted" size="small" label={null} />
          </View>
          <View
            sharedElement={reduceMotion() ? undefined : (props.backShareKey() ?? undefined)}
            sharedTransition={transition()}
            style={{ flexShrink: 1, minWidth: 0, overflow: "hidden" }}
          >
            <Text
              class="text-muted-foreground"
              style={{
                numberOfLines: 1,
                fontSize: type.small.size,
                fontWeight: type.smallStrong.weight,
              }}
            >
              {displayedParent()!}
            </Text>
          </View>
        </View>
      ) : null}
      {(() => {
        const renderTitle = () => (
          <View
            ref={(el) => {
              titleRef = el;
              if (el && pendingFocus) focusTitle();
            }}
            testID="thread-title"
            role="header"
            focusable
            accessibilityLabel={displayedTitle()}
            sharedElement={activeShare()}
            sharedTransition={transition()}
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              opacity: shown,
            }}
          >
            <View style={{ transformOrigin: "left center", scale: sc }}>
              <Text
                class="text-foreground"
                style={{ fontSize: type.title.size, fontWeight: type.title.weight, numberOfLines: 1 }}
              >
                {displayedTitle()}
              </Text>
            </View>
          </View>
        );
        return slot() ? renderTitle() : renderTitle();
      })()}
    </View>
  );
}
