import { cleanup, createAnimatedValue, effect, platform, reduceMotion, safeAreaInsets, setAccessibilityFocus, signal, Text, token, View, windowSize, type JSX, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { Icon } from "../ui/kit";
import { crossFade, duration, NUDGE, rise } from "../ui/motion";
import { columnPadX, icon, radius, row, space, type } from "../ui/tokens";

export type ThreadHeaderProps = {
  /** Changes on navigation to a different thread; live title updates keep the same key. */
  transitionKey: () => string;
  /** A new session's draft: going to it leaves focus to the input, where its first message is written. */
  draft: () => boolean;
  title: () => string;
  /** The folder of a main thread, shown before its title as a path; null on a Worker thread or a draft. */
  folder: () => string | null;
  /** Main session title shown in the back button on a Worker thread; null on a main thread. */
  parentTitle: () => string | null;
  /** When true on phone Level 2, shows a back arrow even without a Worker parentTitle. */
  showBack?: () => boolean;
  /** Moves focus to the title on initial mount (used for phone overlays so focus leaves the covered layer). */
  focusOnMount?: boolean;
  onBack?: () => void;
  /** Controls after the title, outside its fade. */
  trailing?: () => JSX.Element | null;
  /** Hands tests a reader of the title's live opacity. */
  onDebugShown?: (read: () => Promise<number>) => void;
};

const BACK_MAX_WIDTH = 220;
const FOLDER_MAX_WIDTH = 240;

/** Conversation header: a new thread's path and title fade in from a small nudge in place (A54). */
export function ThreadHeader(props: ThreadHeaderProps) {
  const insets = safeAreaInsets();
  const displayedTitle = signal(props.title());
  const displayedParent = signal(props.parentTitle());
  const displayedFolder = signal(props.folder());
  const shown = createAnimatedValue(1);
  const offset = createAnimatedValue(0);
  props.onDebugShown?.(() => shown.getValue());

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
    if ((prevKey !== null || props.focusOnMount) && !props.draft()) focusTitle();
    const show = () => {
      displayedTitle.set(props.title());
      displayedParent.set(props.parentTitle());
      displayedFolder.set(props.folder());
    };
    if (prevKey !== null && reduceMotion()) {
      fading = true;
      void crossFade(shown, () => id === moves, () => {
        fading = false;
        show();
      }).then(() => {
        if (id === moves) fading = false;
      });
      return;
    }
    fading = false;
    show();
    if (prevKey === null) return;
    shown.set(0);
    offset.set(NUDGE / 2);
    void rise(shown, offset, duration("sheet"));
  });

  cleanup(() => {
    ++moves;
  });

  const padX = () => columnPadX(windowSize().width);
  const innerWidth = () =>
    Math.max(160, (windowSize().width || 390) - Math.max(0, insets().left) - Math.max(0, insets().right) - padX() * 2);

  const folderMaxWidth = () => {
    if (platform.desktop) return FOLDER_MAX_WIDTH;
    return Math.max(space(16), Math.min(120, Math.round(innerWidth() * 0.35)));
  };

  const backMaxWidth = () => {
    if (platform.desktop) return BACK_MAX_WIDTH;
    return Math.max(space(20), Math.min(160, Math.round(innerWidth() * 0.45)));
  };

  return (
    <View testID="thread-header" style={{ flexDirection: "row", alignItems: "center", gap: space(2), paddingHorizontal: padX(), paddingTop: space(4), paddingBottom: space(2) }}>
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space(2), minHeight: row.control, opacity: shown, translate: [0, offset] }}>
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
              borderRadius: radius.control,
            }}
          >
            <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", rotate: "180deg" }}>
              <Icon glyph="arrowRight" variant="muted" size="small" label={null} />
            </View>
            <View style={{ flexShrink: 1, minWidth: 0, overflow: "hidden" }}>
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
              borderRadius: radius.control,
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
            }}
          >
            <Text class="text-muted-foreground" style={{ flexShrink: 1, numberOfLines: 1, fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.body.weight }}>
              {displayedFolder()!}
            </Text>
            <Text class="text-muted-foreground" style={{ flexShrink: 0, fontFamily: token("font-mono"), fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.body.weight }}>
              /
            </Text>
          </View>
        ) : null}
        <View
          ref={(el) => {
            titleRef = el;
            if (el && pendingFocus) focusTitle();
          }}
          testID="thread-title"
          role="header"
          focusable
          accessibilityLabel={displayedTitle()}
          style={{
            flex: 1,
            minWidth: 0,
            overflow: "hidden",
          }}
        >
          <Text
            class="text-foreground"
            style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1 }}
          >
            {displayedTitle()}
          </Text>
        </View>
      </View>
      {props.trailing?.() ?? null}
    </View>
  );
}
