import { cleanup, computed, createAnimatedValue, effect, platform, reduceMotion, safeAreaInsets, setAccessibilityFocus, signal, Text, token, untracked, View, windowSize, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { Icon } from "../ui/kit";
import { crossFade, curve, duration, glide, late } from "../ui/motion";
import { icon, row, space, type } from "../ui/tokens";

export type ThreadHeaderProps = {
  /** Changes on navigation to a different thread; live title updates keep the same key. */
  transitionKey: () => string;
  /** A new session's draft: going to it leaves focus to the input, where its first message is written. */
  draft: () => boolean;
  /** Shared-bounds key matching the clicked sidebar row or Worker back button; null skips shared transition. */
  shareKey: () => string | null;
  /** Font size of the source title so resizing text scales smoothly instead of cross-fading. */
  originFontSize: () => number;
  title: () => string;
  /** The folder of a main thread, shown before its title as a path; null on a Worker thread or a draft. */
  folder: () => string | null;
  /** Main session title shown in the back button on a Worker thread; null on a main thread. */
  parentTitle: () => string | null;
  /** Shared-bounds key held by the Worker back button so returning continues into the main title. */
  backShareKey: () => string | null;
  /** When true on phone Level 2, shows a back arrow even without a Worker parentTitle. */
  showBack?: () => boolean;
  /** Moves focus to the title on initial mount (used for phone overlays so focus leaves the covered layer). */
  focusOnMount?: boolean;
  onBack?: () => void;
  /** Called with the active `shareKey` while the title is gliding, and `null` once settled. */
  onFlying?: (shareKey: string | null) => void;
};

const BACK_MAX_WIDTH = 220;
const FOLDER_MAX_WIDTH = 240;
/** Space around the header, matching the conversation's. */
const PAD = platform.desktop ? space(4) : space(6);

/** Conversation header paired via NSH `sharedElement` with sidebar rows and the Worker back trigger, scaling text without cross-fading. */
export function ThreadHeader(props: ThreadHeaderProps) {
  const insets = safeAreaInsets();
  const displayedTitle = signal(props.title());
  const displayedParent = signal(props.parentTitle());
  const displayedFolder = signal(props.folder());
  const settledKey = signal<string | null>(null);
  /** Flips with every new `transitionKey()`, a draft's too, so the new `<View sharedElement>` mounts in the same commit the source row unmounts. */
  let slotKey = props.transitionKey();
  let flipped = false;
  const slot = computed(() => {
    const key = props.transitionKey();
    if (key !== slotKey) {
      slotKey = key;
      flipped = !flipped;
    }
    return flipped;
  });
  const sc = createAnimatedValue(1);
  const shown = createAnimatedValue(1);
  const backShown = createAnimatedValue(1);
  const folderShown = createAnimatedValue(1);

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
    const nextFolder = props.folder();
    if (key === lastKey) {
      if (!fading) {
        displayedTitle.set(nextTitle);
        displayedParent.set(nextParent);
        displayedFolder.set(nextFolder);
      }
      return;
    }
    const prevKey = lastKey;
    lastKey = key;
    const id = ++moves;
    const share = props.shareKey();
    if ((prevKey !== null || props.focusOnMount) && !props.draft()) focusTitle();

    if (reduceMotion()) {
      sc.set(1);
      backShown.set(1);
      folderShown.set(1);
      props.onFlying?.(null);
      if (prevKey !== null) {
        fading = true;
        void crossFade(shown, () => id === moves, () => {
          fading = false;
          displayedTitle.set(props.title());
          displayedParent.set(props.parentTitle());
          displayedFolder.set(props.folder());
        }).then(() => {
          if (id === moves) fading = false;
        });
      } else {
        fading = false;
        displayedTitle.set(nextTitle);
        displayedParent.set(nextParent);
        displayedFolder.set(nextFolder);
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
    const newFolder = nextFolder !== untracked(displayedFolder);
    displayedTitle.set(nextTitle);
    displayedParent.set(nextParent);
    displayedFolder.set(nextFolder);
    shown.set(1);
    if (!share) {
      sc.set(1);
      backShown.set(1);
      folderShown.set(1);
      props.onFlying?.(null);
      return;
    }

    const ms = duration("sheet");
    const startScale = props.originFontSize() / type.title.size;
    sc.set(startScale);
    props.onFlying?.(share);
    const anims: Promise<unknown>[] = [glide(sc, 1, ms)];
    if (nextParent !== null || props.showBack?.()) {
      backShown.set(0);
      anims.push(late(backShown, ms));
    } else {
      backShown.set(1);
    }
    if (nextFolder !== null && newFolder) {
      folderShown.set(0);
      anims.push(late(folderShown, ms));
    } else {
      folderShown.set(1);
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

  const innerWidth = () =>
    Math.max(160, (windowSize().width || 390) - Math.max(0, insets().left) - Math.max(0, insets().right) - PAD * 2);

  const folderMaxWidth = () => {
    if (platform.desktop) return FOLDER_MAX_WIDTH;
    return Math.max(space(16), Math.min(120, Math.round(innerWidth() * 0.35)));
  };

  const backMaxWidth = () => {
    if (platform.desktop) return BACK_MAX_WIDTH;
    return Math.max(space(20), Math.min(160, Math.round(innerWidth() * 0.45)));
  };

  return (
    <View testID="thread-header" style={{ paddingHorizontal: PAD, paddingTop: space(4), paddingBottom: space(2) }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), minHeight: row.control }}>
        {displayedParent() !== null ? (
          <View
            testID="thread-back"
            role="button"
            focusable
            hitSlop={platform.desktop ? undefined : 8}
            accessibilityLabel={t("thread.back")}
            hoverStyle={{ backgroundColor: token("muted") }}
            focusVisibleStyle={{ backgroundColor: token("muted") }}
            onPress={() => props.onBack?.()}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space(1),
              maxWidth: backMaxWidth(),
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
                  lineHeight: type.small.line,
                  fontWeight: type.smallStrong.weight,
                }}
              >
                {displayedParent()!}
              </Text>
            </View>
          </View>
        ) : props.showBack?.() ? (
          <View
            testID="thread-back"
            role="button"
            focusable
            hitSlop={8}
            accessibilityLabel={t("nav.back")}
            activeStyle={{ opacity: 0.6 }}
            focusVisibleStyle={{ backgroundColor: token("muted") }}
            onPress={() => props.onBack?.()}
            style={{
              width: icon.box + space(3),
              height: icon.box + space(3),
              marginLeft: -space(2),
              alignItems: "center",
              justifyContent: "center",
              borderRadius: token("radius"),
              opacity: backShown,
            }}
          >
            <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", rotate: "180deg" }}>
              <Icon glyph="arrowRight" variant="muted" size="small" label={null} />
            </View>
          </View>
        ) : null}
        {displayedFolder() !== null ? (
          <View
            testID="thread-folder"
            accessible
            accessibilityLabel={displayedFolder()!}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space(2),
              flexShrink: platform.desktop ? 0 : 1,
              minWidth: 0,
              maxWidth: folderMaxWidth(),
              opacity: folderShown,
            }}
          >
            <Text class="text-muted-foreground" style={{ flexShrink: 1, numberOfLines: 1, fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.body.weight }}>
              {displayedFolder()!}
            </Text>
            <Text class="text-muted-foreground" style={{ flexShrink: 0, fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.body.weight }}>
              /
            </Text>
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
                  style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1 }}
                >
                  {displayedTitle()}
                </Text>
              </View>
            </View>
          );
          return slot() ? renderTitle() : renderTitle();
        })()}
      </View>
    </View>
  );
}
