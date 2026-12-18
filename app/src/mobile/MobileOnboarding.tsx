import {
  batch,
  cleanup,
  createAnimatedValue,
  keyboardFrame,
  reduceMotion,
  safeAreaInsets,
  Scroll,
  setAccessibilityFocus,
  signal,
  Text,
  token,
  View,
  type JSX,
  type ViewRef,
} from "nsh";
import { BackHandler } from "nsh/mobile";
import { t } from "nsh/i18n";
import type { Link } from "../protocol/Link";
import type { LinkChoice } from "../protocol/LinkChoice";
import { ConnectionPage } from "../settings/ConnectionPage";
import { hairline, rowFocus, rowHover, SettingsGroup, SettingsSeam } from "../settings/controls";
import { Icon } from "../ui/kit";
import { duration, NUDGE, slide, tactile } from "../ui/motion";
import { content, dim, icon, radius, row, space, type } from "../ui/tokens";
import { createSwipeLayer } from "./MobileShell";

type Method = "cloudflare" | "tailscale";

const METHODS: readonly Method[] = ["cloudflare", "tailscale"];
const METHOD_LABEL: Record<Method, "connection.cloudflare" | "connection.tailscale"> = {
  cloudflare: "connection.cloudflare",
  tailscale: "connection.tailscale",
};
const METHOD_DESC: Record<Method, "onboarding.cloudflare.desc" | "onboarding.tailscale.desc"> = {
  cloudflare: "onboarding.cloudflare.desc",
  tailscale: "onboarding.tailscale.desc",
};
const METHOD_ICON: Record<Method, "link" | "screen"> = {
  cloudflare: "link",
  tailscale: "screen",
};
const HALF_FADE = 75;
const PAD = space(6);
const box = { width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" } as const;
const lit = () => token("muted");

export type MobileOnboardingProps = {
  onGet: () => Promise<Link>;
  onSet: (choice: LinkChoice) => Promise<{ login: string | null; id?: string | null }>;
  onLinked: () => void;
  /** Called as soon as setup completes so App can mount MobileShell underneath the exit transition. */
  onRevealing: () => void;
  /** Called once the exit transition finishes so App can unmount MobileOnboarding. */
  onDone: () => void;
  /** Optional overrides for headless and fixture tests. */
  onOpenUrl?: (url: string) => Promise<{ opened: boolean }>;
  inAppAuth?: () => Promise<boolean>;
  renderAuthWebView?: (url: string, onError: (detail: string) => void) => JSX.Element;
  pollMs?: number;
  back?: typeof BackHandler;
  /** Optional soft-keyboard height override (defaults to `keyboardFrame().height`). */
  keyboardHeight?: () => number;
  /** Optional debug reader for AnimatedValue inspection in paused-clock motion tests. */
  onDebugMotion?: (read: () => Promise<{ detailX: number; detailShown: number; chooseOpacity: number; exitX: number; exitShown: number; exitCover: number }>) => void;
};

/** Mobile first-launch connection setup: choose Cloudflare or Tailscale with continuous navigation into pairing or in-app sign-in. */
export function MobileOnboarding(props: MobileOnboardingProps) {
  const area = signal({ width: 0, height: 0 });
  const step = signal<Method | null>(null);
  const wanted = signal<Method | null>(null);
  const saving = signal(false);
  const authOpen = signal(false);
  const completing = signal(false);

  const insets = safeAreaInsets();
  const topPad = () => Math.max(0, insets().top);
  const bottomPad = () => Math.max(0, insets().bottom);
  const leftPad = () => Math.max(0, insets().left);
  const rightPad = () => Math.max(0, insets().right);
  const kb = () => Math.max(0, props.keyboardHeight ? props.keyboardHeight() : keyboardFrame().height);
  const width = () => Math.max(1, area().width || 390);

  const chooseOpacity = createAnimatedValue(1);
  const exitX = createAnimatedValue(0);
  const exitOpacity = createAnimatedValue(1);
  const exitCover = createAnimatedValue(1);

  let titleRef: ViewRef | undefined;
  let detailTitleRef: ViewRef | undefined;
  let rowRefs: Partial<Record<Method, ViewRef>> = {};
  let navMoves = 0;
  let done = false;
  let disposed = false;

  const focusNode = (ref: ViewRef | undefined) => {
    if (!ref || disposed) return;
    ref.focus();
    setAccessibilityFocus(ref);
  };

  const focusDetailTitle = () => focusNode(detailTitleRef);
  const focusChoiceRow = (m: Method) => focusNode(rowRefs[m]);

  const finishSwipeBack = () => {
    if (done || disposed) return;
    const prev = step();
    const id = ++navMoves;
    batch(() => {
      wanted.set(null);
      step.set(null);
      saving.set(false);
      authOpen.set(false);
    });
    chooseOpacity.set(1);
    if (prev) queueMicrotask(() => {
      if (id === navMoves && !done && !disposed) focusChoiceRow(prev);
    });
  };

  const detailSwipe = createSwipeLayer(width, finishSwipeBack, () => {
    if (done || disposed) return;
    if (step() !== null) chooseOpacity.set(0);
  });

  props.onDebugMotion?.(async () => ({
    detailX: await detailSwipe.x.getValue(),
    detailShown: await detailSwipe.shown.getValue(),
    chooseOpacity: await chooseOpacity.getValue(),
    exitX: await exitX.getValue(),
    exitShown: await exitOpacity.getValue(),
    exitCover: await exitCover.getValue(),
  }));

  const openMethod = (m: Method) => {
    if (done || completing() || saving() || wanted() === m) return;
    const id = ++navMoves;
    wanted.set(m);
    if (reduceMotion()) {
      void chooseOpacity.timing(0, { duration: HALF_FADE }).then(() => {
        if (id !== navMoves || done || disposed) return;
        batch(() => {
          step.set(m);
          detailSwipe.reset();
        });
        detailSwipe.shown.set(0);
        void detailSwipe.shown.timing(1, { duration: HALF_FADE }).then(() => {
          if (id === navMoves && !done && !disposed) focusDetailTitle();
        });
      });
      return;
    }
    step.set(m);
    detailSwipe.animateIn();
    chooseOpacity.set(0);
    queueMicrotask(() => {
      if (id === navMoves && !done && !disposed) focusDetailTitle();
    });
  };

  const closeMethod = (fromPredictive = false) => {
    if (done || completing() || saving() || wanted() === null || detailSwipe.closing()) return;
    if (!fromPredictive && detailSwipe.dragging()) return;
    const prev = step() ?? wanted();
    const id = ++navMoves;
    wanted.set(null);
    if (fromPredictive) {
      detailSwipe.reset();
      batch(() => {
        step.set(null);
        authOpen.set(false);
      });
      chooseOpacity.set(1);
      if (prev) queueMicrotask(() => focusChoiceRow(prev));
      return;
    }
    if (reduceMotion()) {
      if (step() === null) {
        void chooseOpacity.timing(1, { duration: HALF_FADE }).then(() => {
          if (id === navMoves && !done && !disposed && prev) focusChoiceRow(prev);
        });
        return;
      }
      void detailSwipe.shown.timing(0, { duration: HALF_FADE }).then(() => {
        if (id !== navMoves || done || disposed) return;
        batch(() => {
          step.set(null);
          authOpen.set(false);
          detailSwipe.reset();
        });
        chooseOpacity.set(0);
        void chooseOpacity.timing(1, { duration: HALF_FADE }).then(() => {
          if (id === navMoves && !done && !disposed && prev) focusChoiceRow(prev);
        });
      });
      return;
    }
    authOpen.set(false);
    chooseOpacity.set(1);
    detailSwipe.animateOut(() => {
      if (id !== navMoves || done || disposed) return;
      step.set(null);
      if (prev) focusChoiceRow(prev);
    });
  };

  const handleComplete = () => {
    if (done || disposed) return;
    done = true;
    ++navMoves;
    detailSwipe.dispose();
    completing.set(true);
    props.onRevealing();
    if (reduceMotion()) {
      void exitOpacity.timing(0, { duration: HALF_FADE }).then(() => {
        if (!disposed) props.onDone();
      });
      return;
    }
    // The content leaves before the background, so the workspace under it never shows through it.
    const ms = duration("screen");
    void slide(exitX, -NUDGE, ms);
    void slide(exitOpacity, 0, ms)
      .then(() => (disposed ? undefined : slide(exitCover, 0, ms)))
      .then(() => {
        if (!disposed) props.onDone();
      });
  };

  const detailClosing = () => step() !== null && wanted() === null;
  const canSwipeDetail = () =>
    !done && step() !== null && wanted() !== null && !saving() && !authOpen() && !completing() && !detailSwipe.closing();

  const onDetailPanStart = () => {
    if (!canSwipeDetail() || disposed) return;
    ++navMoves;
    chooseOpacity.set(1);
    detailSwipe.onStart();
  };

  const onDetailPanEnd = (e: Parameters<typeof detailSwipe.onEnd>[0]) => {
    if (!detailSwipe.dragging()) return;
    detailSwipe.onEnd(e);
  };

  const backHandler = props.back ?? BackHandler;
  let predictiveCommitted = false;
  const stopBackPress = backHandler.on("press", () => {
    const fromPredictive = predictiveCommitted;
    predictiveCommitted = false;
    if (done || authOpen() || completing()) return false;
    if (detailSwipe.closing()) return true;
    if (wanted() === null) return false;
    if (saving()) {
      detailSwipe.cancelProgress();
      return true;
    }
    closeMethod(fromPredictive);
    return true;
  });

  const stopBackProgress = backHandler.on("progress", (e) => {
    if (!canSwipeDetail() || disposed) return;
    if (e.phase === "start" || e.phase === "move") {
      predictiveCommitted = false;
      chooseOpacity.set(1);
      detailSwipe.setProgress(e.progress);
    } else if (e.phase === "cancel") {
      predictiveCommitted = false;
      detailSwipe.cancelProgress();
    } else if (e.phase === "end") {
      predictiveCommitted = true;
      detailSwipe.setProgress(e.progress);
    }
  });

  queueMicrotask(() => {
    if (step() === null && !disposed) focusNode(titleRef);
  });

  cleanup(() => {
    disposed = true;
    ++navMoves;
    stopBackPress();
    stopBackProgress();
    detailSwipe.dispose();
  });

  const chooseHidden = () => step() !== null && !detailSwipe.dragging();

  return (
    <View
      testID="mobile-onboarding"
      class="bg-background"
      onLayout={(e) => area.set(e.bounds.size)}
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: 40,
        opacity: exitCover,
        pointerEvents: completing() ? "none" : "auto",
      }}
    >
      <View style={{ flex: 1, opacity: exitOpacity, translate: [exitX, 0] }}>
        <View
          testID="onboarding-choose"
          accessibilityElementsHidden={chooseHidden()}
          importantForAccessibility={chooseHidden() ? "no-hide-descendants" : "auto"}
          style={{
            flex: 1,
            minHeight: 0,
            paddingTop: topPad(),
            paddingLeft: leftPad(),
            paddingRight: rightPad(),
            paddingBottom: bottomPad(),
            pointerEvents: step() === null && wanted() === null && !completing() ? "auto" : "none",
            translate: [
              !reduceMotion() && detailSwipe.dragging()
                ? detailSwipe.x.interpolate({
                    inputRange: [0, width()],
                    outputRange: [-NUDGE, 0],
                    extrapolate: "clamp",
                  })
                : 0,
              0,
            ],
          }}
        >
          <Scroll class="flex-1" style={{ minHeight: 0 }}>
            <View
              style={{
                width: "100%",
                maxWidth: content,
                alignSelf: "center",
                paddingHorizontal: PAD,
                paddingTop: space(10),
                paddingBottom: PAD,
                gap: space(6),
              }}
            >
              <View style={{ gap: space(3) }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), opacity: chooseOpacity }}>
                  <View
                    class="bg-card"
                    style={{
                      width: space(9),
                      height: space(9),
                      borderRadius: radius.control,
                      borderWidth: 1,
                      borderColor: hairline(),
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Icon glyph="screen" size="small" variant="accent" label={null} />
                  </View>
                  <Text
                    class="text-muted-foreground"
                    style={{
                      fontFamily: token("font-mono"),
                      fontSize: type.small.size,
                      lineHeight: type.small.line,
                      fontWeight: type.smallStrong.weight,
                      letterSpacing: 0.8,
                    }}
                  >
                    {t("app.name").toUpperCase()}
                  </Text>
                </View>

                <View style={{ gap: space(2) }}>
                  <View
                    ref={(el) => {
                      titleRef = el;
                    }}
                    testID="onboarding-title"
                    role="header"
                    focusable={step() === null}
                    accessibilityLabel={t("settings.tab.connection")}
                    class="focus-visible:text-ring"
                    style={{ opacity: chooseOpacity }}
                  >
                    <Text
                      class="text-foreground"
                      style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1 }}
                    >
                      {t("settings.tab.connection")}
                    </Text>
                  </View>
                  <Text
                    class="text-muted-foreground"
                    style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.body.weight, opacity: chooseOpacity }}
                  >
                    {t("onboarding.subtitle")}
                  </Text>
                </View>
              </View>

              <SettingsGroup testID="onboarding-methods">
                {METHODS.map((choice, idx) => {
                  const labelKey = METHOD_LABEL[choice];
                  const descKey = METHOD_DESC[choice];
                  const labelNode = () => (
                    <Text
                      class="text-foreground"
                      style={{
                        fontSize: type.bodyStrong.size,
                        lineHeight: type.bodyStrong.line,
                        fontWeight: type.bodyStrong.weight,
                        numberOfLines: 1,
                      }}
                    >
                      {t(labelKey)}
                    </Text>
                  );
                  return (
                    <View>
                      {idx > 0 ? <SettingsSeam /> : null}
                      <View
                        ref={(el) => {
                          rowRefs[choice] = el;
                        }}
                        testID={`onboarding-choose-${choice}`}
                        role="button"
                        focusable={step() === null}
                        disabled={step() !== null || completing()}
                        accessibilityLabel={t(labelKey)}
                        hoverStyle={{ backgroundColor: rowHover() }}
                        activeStyle={{ opacity: 0.7 }}
                        focusVisibleStyle={{ backgroundColor: rowFocus() }}
                        onPress={() => openMethod(choice)}
                        style={{
                          minHeight: space(18),
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space(3),
                          paddingHorizontal: space(4),
                          paddingVertical: space(4),
                          ...tactile("background-color, opacity"),
                        }}
                      >
                        <View
                          class="bg-background"
                          style={{
                            width: space(9),
                            height: space(9),
                            borderRadius: radius.control,
                            borderWidth: 1,
                            borderColor: hairline(),
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                            opacity: chooseOpacity,
                          }}
                        >
                          <Icon glyph={METHOD_ICON[choice]} size="small" variant="accent" label={null} />
                        </View>
                        <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
                          <View testID={`onboarding-row-label-${choice}`} style={{ minWidth: 0, opacity: chooseOpacity }}>
                            {labelNode()}
                          </View>
                          <Text
                            class="text-muted-foreground"
                            style={{
                              fontSize: type.small.size,
                              lineHeight: type.small.line,
                              fontWeight: type.small.weight,
                              opacity: chooseOpacity,
                            }}
                          >
                            {t(descKey)}
                          </Text>
                        </View>
                        <View style={{ ...box, flexShrink: 0, opacity: chooseOpacity }}>
                          <Icon glyph="arrowRight" size="small" variant="muted" label={null} />
                        </View>
                      </View>
                    </View>
                  );
                })}
              </SettingsGroup>
            </View>
          </Scroll>
        </View>

        {step() !== null ? (
          <View
            testID="onboarding-detail"
            pan={canSwipeDetail() || detailSwipe.dragging() ? { x: detailSwipe.x } : undefined}
            panActivation={canSwipeDetail() || detailSwipe.dragging() ? { edge: "left" } : undefined}
            onPanStart={onDetailPanStart}
            onPanEnd={onDetailPanEnd}
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              zIndex: 2,
              opacity: detailSwipe.cover,
              pointerEvents: completing() || detailSwipe.closing() || detailClosing() ? "none" : "auto",
              translate: [
                detailSwipe.x.interpolate({
                  inputRange: [0, width()],
                  outputRange: [0, width()],
                  extrapolate: "clamp",
                }),
                0,
              ],
            }}
          >
            <View
              accessibilityElementsHidden={true}
              importantForAccessibility="no-hide-descendants"
              class="bg-background"
              style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, pointerEvents: "none" }}
            />
            <View
              testID="onboarding-edge"
              accessibilityElementsHidden={true}
              importantForAccessibility="no-hide-descendants"
              style={{ position: "absolute", left: 0, top: topPad() + 140, width: 16, height: 120, zIndex: 1 }}
            />
            <View
              class="flex-1"
              style={{
                minHeight: 0,
                paddingTop: topPad(),
                paddingLeft: leftPad(),
                paddingRight: rightPad(),
                paddingBottom: kb(),
                pointerEvents: detailSwipe.dragging() ? "box-only" : "auto",
                opacity: detailSwipe.shown,
              }}
            >
              <View
                style={{
                  width: "100%",
                  maxWidth: content,
                  alignSelf: "center",
                  paddingHorizontal: PAD,
                  paddingTop: space(4),
                  paddingBottom: space(2),
                  gap: space(3),
                }}
              >
                <View>
                  <View
                    testID="onboarding-back"
                    role="button"
                    focusable={!saving()}
                    disabled={saving()}
                    hitSlop={8}
                    accessibilityLabel={t("nav.back")}
                    accessibilityState={{ disabled: saving() }}
                    activeStyle={{ opacity: 0.6 }}
                    focusVisibleStyle={{ backgroundColor: lit() }}
                    onPress={() => closeMethod(false)}
                    style={{
                      alignSelf: "flex-start",
                      minHeight: row.control,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space(1),
                      marginLeft: -space(2),
                      paddingHorizontal: space(2),
                      borderRadius: space(1),
                      opacity: saving() ? dim : 1,
                    }}
                  >
                    <View style={{ ...box, rotate: "180deg" }}>
                      <Icon glyph="arrowRight" size="small" variant="muted" label={null} />
                    </View>
                    <Text
                      class="text-muted-foreground"
                      style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight, numberOfLines: 1 }}
                    >
                      {t("settings.tab.connection")}
                    </Text>
                  </View>
                </View>

                <View
                  ref={(el) => {
                    detailTitleRef = el;
                  }}
                  testID="onboarding-detail-title"
                  role="header"
                  focusable
                  accessibilityLabel={t(METHOD_LABEL[step()!])}
                  class="focus-visible:text-ring"
                >
                  <Text
                    class="text-foreground"
                    style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1 }}
                  >
                    {t(METHOD_LABEL[step()!])}
                  </Text>
                </View>
                <Text
                  class="text-muted-foreground"
                  style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}
                >
                  {t(METHOD_DESC[step()!])}
                </Text>
              </View>

              <Scroll testID="onboarding-scroll" keyboardShouldPersistTaps="handled" class="flex-1" style={{ minHeight: 0 }}>
                <View
                  style={{
                    width: "100%",
                    maxWidth: content,
                    alignSelf: "center",
                    paddingHorizontal: PAD,
                    paddingTop: space(4),
                    paddingBottom: (kb() > 0 ? 0 : bottomPad()) + PAD,
                  }}
                >
                  <ConnectionPage
                    fixedMethod={step()!}
                    online={() => true}
                    onGet={props.onGet}
                    onSet={props.onSet}
                    onLinked={props.onLinked}
                    onComplete={handleComplete}
                    onSavingChange={saving.set}
                    onAuthOverlayChange={authOpen.set}
                    suppressSubmit={() => detailSwipe.dragging() || detailSwipe.closing() || detailClosing() || completing()}
                    onOpenUrl={props.onOpenUrl}
                    inAppAuth={props.inAppAuth}
                    renderAuthWebView={props.renderAuthWebView}
                    pollMs={props.pollMs}
                  />
                </View>
              </Scroll>
            </View>
          </View>
        ) : null}
      </View>
    </View>
  );
}
