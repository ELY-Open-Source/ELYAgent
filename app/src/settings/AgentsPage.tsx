import {
  cleanup,
  computed,
  createAnimatedValue,
  effect,
  platform,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { t } from "nsh/i18n";
import { acceptCatalogReply, agentSignature } from "../net/catalog";
import type { AgentChange } from "../protocol/AgentChange";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import type { Catalog } from "../protocol/Catalog";
import { Icon, StatusDot } from "../ui/kit";
import { duration, fade, press, slide, tactile } from "../ui/motion";
import { dim, icon, space, type } from "../ui/tokens";
import { AgentLogin, needsLogin } from "./AgentLogin";
import { AgentModelsDrawer } from "./AgentModelsDrawer";
import {
  buildCustomDecl,
  canEnableAgent,
  classifyAgentError,
  EMPTY_CUSTOM_DRAFT,
  formatVersion,
  type AgentErrorDisplay,
  type CustomAgentDraft,
} from "./agents";
import { ActionKey, configurable, errorText, InlineInput, rowFocus, rowHover, SettingsGroup, StatusLabel, tip, ToggleSwitch } from "./controls";

export const CHECK_POLL_MS = 2000;
const SECTION_GAP = platform.desktop ? space(4) : space(6);
const FIELD_GAP = platform.desktop ? space(3) : space(4);
const box = { width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" } as const;

export type AgentsPageProps = {
  machineId: () => string | null;
  online: (machineId: string | null) => boolean;
  onList: (machineId: string, catalog?: string, refresh?: boolean) => Promise<Agents>;
  /** Applies a change and lists the agents after it, unless `relist` is false: more changes follow. */
  onUpdate: (machineId: string, change: AgentChange, relist?: boolean) => Promise<Agents | void>;
  onLogin: (machineId: string, agentId: string, method: string) => Promise<Agents>;
  /** The app's own list of the machine's agents, null while unknown: it shows before the page's own read returns, and again whenever anyone reads it anew. */
  listed?: (machineId: string) => readonly AgentInfo[] | null;
  /** An agent's model catalog as the machine's shared store holds it, ahead of the page's own: a probe an earlier page began still shows. */
  catalog?: (machineId: string | null, agentId: string) => Catalog | null;
  /** Override poll interval for self-check and retry updates (tests use a short interval). */
  pollMs?: number;
};

type AgentRowProps = {
  id: string;
  narrow: () => boolean;
  info: () => AgentInfo | undefined;
  catalog: () => Catalog | undefined;
  loadingCatalog: () => boolean;
  signing: () => string | null;
  catalogError: () => AgentErrorDisplay | null;
  loginError: () => AgentErrorDisplay | null;
  busy: () => boolean;
  onEnable: (on: boolean) => void;
  onRemove: () => void;
  onLoadCatalog: () => void;
  onLogin: (method: string) => void;
  onModel: (model: string, on: boolean) => void;
  onEnableAll: (modelIds: string[]) => void;
  onAddModel: (model: string) => Promise<boolean>;
};

function AgentRow(props: AgentRowProps) {
  const expanded = signal(false);
  const drawerMounted = signal(false);
  const drawerOpacity = createAnimatedValue(0);
  let drawerMoves = 0;
  cleanup(() => {
    ++drawerMoves;
  });

  const installed = computed(() => (props.info()?.found ?? null) !== null);
  const enabledOn = computed(() => props.info()?.enabled.on ?? false);
  const checking = computed(() => props.info()?.checking ?? false);
  const isCustom = computed(() => {
    const cur = props.info();
    return cur !== undefined && !cur.builtin;
  });
  const fit = computed(() => props.info()?.fit ?? "unusable");
  const enableAllowed = () => {
    const cur = props.info();
    return cur ? canEnableAgent(cur) : false;
  };
  const version = computed(() => {
    const cur = props.info();
    if (!cur) return { text: "", full: null };
    const ver = formatVersion(cur);
    return { text: ver.text ?? t(ver.key!), full: ver.full };
  });
  const enabledModelsCount = () => props.info()?.enabled.models.length ?? 0;
  const modelsLabel = () => {
    const count = enabledModelsCount();
    if (count === 1) return t("agents.models.one");
    return count > 1 ? t("agents.models.count", { count }) : t("agents.models");
  };
  const isExpanded = computed(() => enabledOn() && expanded());
  let ready = false;
  effect(() => {
    const open = isExpanded();
    const to = open ? 1 : 0;
    untracked(() => {
      if (!ready) {
        ready = true;
        drawerOpacity.set(to);
        drawerMounted.set(open);
        return;
      }
      const id = ++drawerMoves;
      if (reduceMotion()) {
        if (open) {
          const wasMounted = drawerMounted();
          drawerMounted.set(true);
          if (!wasMounted) drawerOpacity.set(0);
          void fade(drawerOpacity, 1);
        } else {
          void fade(drawerOpacity, 0).then(() => {
            if (id === drawerMoves) drawerMounted.set(false);
          });
        }
        return;
      }
      if (open) {
        drawerMounted.set(true);
        drawerOpacity.set(0);
        void slide(drawerOpacity, 1, duration("sheet"));
      } else {
        drawerMounted.set(false);
        drawerOpacity.set(0);
      }
    });
  });

  const dotVariant = () => {
    if (checking()) return "busy" as const;
    if (!installed()) return "offline" as const;
    return enabledOn() ? ("online" as const) : ("idle" as const);
  };

  const displayName = () => props.info()?.decl.name ?? props.id;

  const metaNodes = () => (
    <>
      <View
        testID={`agent-version-${props.id}`}
        accessible
        accessibilityLabel={version().full ?? version().text}
        tooltip={version().full === null ? undefined : tip(version().full!)}
        style={{ flexShrink: 1, minWidth: 0 }}
      >
        <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
          {version().text}
        </Text>
      </View>
      {checking() ? (
        <StatusLabel testID={`agent-checking-${props.id}`} label={t("agents.checking")} variant="busy" />
      ) : fit() === "unusable" ? (
        <Text
          testID={`agent-fit-${props.id}`}
          class="text-destructive"
          style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}
        >
          {t("agents.fit.unusable")}
        </Text>
      ) : null}
    </>
  );

  const actionNodes = () => (
    <>
      {enabledOn() ? (
        <View
          testID={`agent-models-btn-${props.id}`}
          role="button"
          focusable
          hitSlop={platform.desktop ? undefined : 6}
          accessibilityLabel={modelsLabel()}
          accessibilityState={{ expanded: isExpanded() }}
          onPress={() => {
            const next = !expanded();
            expanded.set(next);
            if (next && props.catalog() === undefined && !props.loadingCatalog()) {
              props.onLoadCatalog();
            }
          }}
          hoverStyle={{ backgroundColor: rowHover() }}
          activeStyle={press()}
          focusVisibleStyle={{ backgroundColor: rowFocus() }}
          style={{
            height: platform.desktop ? space(7) : space(9),
            flexDirection: "row",
            alignItems: "center",
            gap: space(1),
            paddingHorizontal: space(2),
            borderRadius: space(1),
            ...tactile("background-color, opacity, transform"),
          }}
        >
          <Text
            class={isExpanded() ? "text-foreground" : "text-muted-foreground"}
            style={{
              fontSize: type.smallStrong.size,
              lineHeight: type.smallStrong.line,
              fontWeight: type.smallStrong.weight,
              numberOfLines: 1,
            }}
          >
            {modelsLabel()}
          </Text>
          <View style={{ ...box, rotate: isExpanded() ? "0deg" : "-90deg" }}>
            <Icon glyph="chevronDown" size="small" variant="muted" label={null} />
          </View>
        </View>
      ) : null}
      {isCustom() && configurable ? (
        <ActionKey
          testID={`agent-remove-${props.id}`}
          label={t("agents.remove")}
          variant="danger"
          disabled={props.busy()}
          onPress={props.onRemove}
        />
      ) : null}
    </>
  );

  const enableSwitch = () => (
    <ToggleSwitch
      testID={`agent-enable-${props.id}`}
      accessibilityLabel={displayName()}
      accessibilityHint={t("agents.enable")}
      checked={enabledOn}
      disabled={() => !enabledOn() && !enableAllowed()}
      busy={props.busy}
      onChange={props.onEnable}
    />
  );

  return (
    <View testID={`agent-row-${props.id}`} style={{ overflow: "hidden" }}>
      <View
        style={{
          paddingHorizontal: space(4),
          paddingVertical: platform.desktop ? space(2) : space(3),
          minHeight: platform.desktop ? space(11) : space(13),
          gap: props.narrow() ? space(2) : 0,
          opacity: installed() ? 1 : dim,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(3) }}>
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space(2), flexWrap: props.narrow() ? "nowrap" : "wrap" }}>
            <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              <StatusDot label="" variant={dotVariant()} size="small" />
            </View>
            <Text
              testID={`agent-name-${props.id}`}
              class={installed() ? "text-foreground" : "text-muted-foreground"}
              style={{
                ...(props.narrow() ? { flexShrink: 1, minWidth: 0, numberOfLines: 1 } : null),
                fontSize: type.bodyStrong.size,
                lineHeight: type.bodyStrong.line,
                fontWeight: type.bodyStrong.weight,
              }}
            >
              {displayName()}
            </Text>
            {props.narrow() ? null : metaNodes()}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), flexShrink: 0 }}>
            {props.narrow() ? null : actionNodes()}
            {configurable ? enableSwitch() : null}
          </View>
        </View>

        {props.narrow() ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: space(2), paddingLeft: space(5) }}>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space(2) }}>{metaNodes()}</View>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space(2) }}>{actionNodes()}</View>
          </View>
        ) : null}
      </View>

      {needsLogin(props.info()) && configurable ? (
        <AgentLogin id={props.id} info={props.info} signing={props.signing} loading={props.loadingCatalog} busy={props.busy} error={props.loginError} onLogin={props.onLogin} />
      ) : null}

      {drawerMounted() ? (
        <AgentModelsDrawer
          id={props.id}
          info={props.info}
          catalog={props.catalog}
          isExpanded={isExpanded}
          drawerOpacity={drawerOpacity}
          loadingCatalog={props.loadingCatalog}
          catalogError={props.catalogError}
          busy={props.busy}
          onLoadCatalog={props.onLoadCatalog}
          onModel={props.onModel}
          onEnableAll={props.onEnableAll}
          onAddModel={props.onAddModel}
        />
      ) : null}
    </View>
  );
}

function FormField(props: { testID: string; label: string; value: () => string; onChange: (v: string) => void; flex?: number; disabled?: boolean }) {
  return (
    <View style={{ ...(props.flex !== undefined ? { flex: props.flex } : null), minWidth: 0 }}>
      <InlineInput
        testID={props.testID}
        disabled={props.disabled}
        accessibilityLabel={props.label}
        placeholder={props.label}
        value={props.value}
        onChange={props.onChange}
      />
    </View>
  );
}

/** Settings Agents page: PATH-detected agents & versions, per-agent/model switches, manual models, and custom ACP agents with auto self-check. */
export function AgentsPage(props: AgentsPageProps) {
  const agents = signal<AgentInfo[]>([]);
  const agentIds = signal<string[]>([]);
  const loading = signal(false);
  const pageError = signal<AgentErrorDisplay | null>(null);
  const catalogs = signal<ReadonlyMap<string, { catalog: Catalog; signature: string }>>(new Map());
  const latestSigs = signal<ReadonlyMap<string, string>>(new Map());
  // The signature each running catalog request started under; a request from another CLI version does not block a new one.
  const catalogLoading = signal<ReadonlyMap<string, { sig: string | undefined; login: string | undefined }>>(new Map());
  const loadingNow = (id: string) => catalogLoading().has(id) && catalogLoading().get(id)!.sig === latestSigs().get(id);
  const signingNow = (id: string) => (loadingNow(id) ? (catalogLoading().get(id)!.login ?? null) : null);
  const catalogErrors = signal<ReadonlyMap<string, AgentErrorDisplay>>(new Map());
  const loginErrors = signal<ReadonlyMap<string, AgentErrorDisplay>>(new Map());
  const busyAgents = signal<ReadonlySet<string>>(new Set());
  const narrow = signal(!platform.desktop);

  const customOpen = signal(false);
  const customMounted = signal(false);
  const customOpacity = createAnimatedValue(0);
  const customDraft = signal<CustomAgentDraft>({ ...EMPTY_CUSTOM_DRAFT });
  const customError = signal<AgentErrorDisplay | null>(null);
  const customBusy = signal(false);

  let loadSeq = 0;
  /** The `loadSeq` of the page's list read on its way. */
  let reading: number | null = null;
  let listSeq = 0;
  let machineGen = 0;
  let customMoves = 0;
  let lastMachine: string | null = null;
  let lastOnline = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const catalogSeqs = new Map<string, number>();

  const resetCustom = () => {
    ++customMoves;
    customOpen.set(false);
    customMounted.set(false);
    customOpacity.set(0);
  };

  const setCustomOpen = (next: boolean) => {
    if (next === customOpen()) return;
    customOpen.set(next);
    const id = ++customMoves;
    if (reduceMotion()) {
      if (next) {
        const wasMounted = customMounted();
        customMounted.set(true);
        if (!wasMounted) customOpacity.set(0);
        void fade(customOpacity, 1);
      } else {
        void fade(customOpacity, 0).then(() => {
          if (id === customMoves) customMounted.set(false);
        });
      }
      return;
    }
    if (next) {
      customMounted.set(true);
      customOpacity.set(0);
      void slide(customOpacity, 1, duration("sheet"));
    } else {
      customMounted.set(false);
      customOpacity.set(0);
    }
  };

  const invalidateCatalog = (id: string) => {
    catalogSeqs.set(id, (catalogSeqs.get(id) ?? 0) + 1);
    if (catalogs().has(id)) {
      const next = new Map(catalogs());
      next.delete(id);
      catalogs.set(next);
    }
    dropErrors(id);
    if (catalogLoading().has(id)) {
      const next = new Map(catalogLoading());
      next.delete(id);
      catalogLoading.set(next);
    }
  };

  const catalogFor = (id: string): Catalog | undefined => props.catalog?.(props.machineId(), id) ?? catalogs().get(id)?.catalog;

  // Errors belong to the CLI version they came from.
  const dropErrors = (id: string) => {
    for (const errors of [catalogErrors, loginErrors]) {
      if (!errors().has(id)) continue;
      const next = new Map(errors());
      next.delete(id);
      errors.set(next);
    }
  };

  const setAgentsList = (list: AgentInfo[]) => {
    listSeq += 1;
    const nextSigs = new Map<string, string>();
    for (const item of list) {
      nextSigs.set(item.decl.id, agentSignature(item));
    }
    for (const [id, sig] of latestSigs()) {
      if (!nextSigs.has(id)) invalidateCatalog(id);
      else if (nextSigs.get(id) !== sig) dropErrors(id);
    }
    latestSigs.set(nextSigs);

    // Prune entries whose signature no longer matches, and seed cached catalogs returned inline on `AgentInfo.catalog`.
    const curCats = catalogs();
    let changed = false;
    const nextCats = new Map<string, { catalog: Catalog; signature: string }>();
    for (const [id, entry] of curCats) {
      if (nextSigs.get(id) === entry.signature) nextCats.set(id, entry);
      else changed = true;
    }
    for (const item of list) {
      if (!item.catalog) continue;
      const sig = nextSigs.get(item.decl.id)!;
      const existing = nextCats.get(item.decl.id);
      if (!existing || existing.signature !== sig || JSON.stringify(existing.catalog) !== JSON.stringify(item.catalog)) {
        nextCats.set(item.decl.id, { catalog: item.catalog, signature: sig });
        changed = true;
      }
    }
    if (changed) catalogs.set(nextCats);

    agents.set(list);
    const nextIds = list.map((a) => a.decl.id);
    const prevIds = agentIds();
    if (prevIds.length !== nextIds.length || prevIds.some((v, i) => v !== nextIds[i])) {
      agentIds.set(nextIds);
    }
  };

  const clearPoll = () => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const schedulePoll = (machine: string, seq: number, gen: number, active: boolean) => {
    clearPoll();
    if (!active) return;
    pollTimer = setTimeout(() => {
      if (seq !== loadSeq || gen !== machineGen || props.machineId() !== machine || !props.online(machine)) return;
      void fetchAgents(machine, false);
    }, props.pollMs ?? CHECK_POLL_MS);
  };

  const fetchAgents = async (machine: string, showLoading: boolean, refresh = false) => {
    const seq = (reading = ++loadSeq);
    const gen = machineGen;
    clearPoll();
    if (showLoading) {
      loading.set(true);
      pageError.set(null);
    }
    try {
      const res = await props.onList(machine, undefined, refresh);
      if (seq !== loadSeq || gen !== machineGen || props.machineId() !== machine) return;
      setAgentsList(res.agents);
      pageError.set(null);
      schedulePoll(machine, seq, gen, res.agents.some((a) => a.checking));
    } catch (e) {
      console.error(`settings.agents: agents.list failed for ${machine}: ${e}`);
      if (seq !== loadSeq || gen !== machineGen || props.machineId() !== machine) return;
      pageError.set(classifyAgentError(e));
      schedulePoll(machine, seq, gen, true);
    } finally {
      if (reading === seq) reading = null;
      if (seq === loadSeq && gen === machineGen) loading.set(false);
    }
  };

  const shared = computed(() => {
    const machine = props.machineId();
    return machine ? (props.listed?.(machine) ?? null) : null;
  });

  effect(() => {
    const machine = props.machineId();
    const isOnline = props.online(machine);
    const machineChanged = machine !== lastMachine;
    const cameOnline = isOnline && !lastOnline;
    lastMachine = machine;
    lastOnline = isOnline;

    if (machineChanged) {
      ++machineGen;
      ++loadSeq;
      listSeq = 0;
      clearPoll();
      setAgentsList([]);
      pageError.set(null);
      catalogs.set(new Map());
      latestSigs.set(new Map());
      catalogLoading.set(new Map());
      catalogErrors.set(new Map());
      loginErrors.set(new Map());
      busyAgents.set(new Set());
      resetCustom();
      customDraft.set({ ...EMPTY_CUSTOM_DRAFT });
      customError.set(null);
      customBusy.set(false);
    }

    if (!machine || !isOnline) {
      ++loadSeq;
      clearPoll();
      if (customOpen() || customMounted()) resetCustom();
      loading.set(false);
      return;
    }

    if (machineChanged || cameOnline) {
      const cached = untracked(shared);
      if (cached) {
        setAgentsList([...cached]);
        void fetchAgents(machine, false, true);
      } else {
        void fetchAgents(machine, true, true);
      }
    }
  });

  /** Follows the shared list; when a read that is not the page's own lost it, reads it once more. */
  let had = false;
  effect(() => {
    const list = shared();
    untracked(() => {
      const [machine, lost] = [props.machineId(), had && !list];
      had = list !== null;
      if (list) setAgentsList([...list]);
      else if (lost && machine && props.online(machine) && reading !== loadSeq) void fetchAgents(machine, false);
    });
  });

  cleanup(() => {
    ++machineGen;
    ++loadSeq;
    ++customMoves;
    clearPoll();
  });

  const withAgentBusy = async (agentId: string, gen: number, fn: () => Promise<void>) => {
    if (busyAgents().has(agentId)) return;
    const next = new Set(busyAgents());
    next.add(agentId);
    busyAgents.set(next);
    try {
      await fn();
    } finally {
      if (gen === machineGen) {
        const done = new Set(busyAgents());
        done.delete(agentId);
        busyAgents.set(done);
      }
    }
  };

  const applyUpdated = (machine: string, gen: number, res: Agents) => {
    const seq = ++loadSeq;
    clearPoll();
    setAgentsList(res.agents);
    pageError.set(null);
    loading.set(false);
    schedulePoll(machine, seq, gen, res.agents.some((a) => a.checking));
  };

  const mutate = async (machine: string, agentId: string, change: AgentChange) => {
    const gen = machineGen;
    pageError.set(null);
    await withAgentBusy(agentId, gen, async () => {
      let updated: Agents | void;
      try {
        updated = await props.onUpdate(machine, change);
      } catch (e) {
        console.error(`settings.agents: agents.update(${change.op}) failed for ${machine}/${agentId}: ${e}`);
        if (gen === machineGen && props.machineId() === machine) {
          pageError.set(classifyAgentError(e));
          agents.set([...agents()]);
        }
        return;
      }
      if (gen !== machineGen || props.machineId() !== machine) return;
      if (change.op === "remove") invalidateCatalog(agentId);
      if (updated) applyUpdated(machine, gen, updated);
      else await fetchAgents(machine, false);
    });
  };

  /** Reads an agent's catalog, or signs in by `login` first; a sign-in failure shows on the agent row, and a success clears the catalog error too. */
  const loadCatalog = async (machine: string, agentId: string, login?: string) => {
    if (loadingNow(agentId)) return;
    const gen = machineGen;
    const cseq = (catalogSeqs.get(agentId) ?? 0) + 1;
    catalogSeqs.set(agentId, cseq);
    const startListSeq = listSeq;
    const startSig = latestSigs().get(agentId);
    const refresh = catalogFor(agentId) !== undefined;
    const nextLoading = new Map(catalogLoading());
    nextLoading.set(agentId, { sig: startSig, login });
    catalogLoading.set(nextLoading);
    const errors = login === undefined ? catalogErrors : loginErrors;
    const clearErr = (from: typeof errors) => {
      const clearedErr = new Map(from());
      clearedErr.delete(agentId);
      from.set(clearedErr);
    };
    clearErr(errors);

    try {
      const res = login === undefined ? await props.onList(machine, agentId, refresh) : await props.onLogin(machine, agentId, login);
      if (gen !== machineGen || catalogSeqs.get(agentId) !== cseq || props.machineId() !== machine) return;
      if (login !== undefined) clearErr(catalogErrors);
      // Only read `res.catalog` after shared signature validation; `res.agents` was snapshotted before the slow ACP probe.
      if (res.catalog) {
        const replyInfo = res.agents.find((a) => a.decl.id === agentId);
        const signature = acceptCatalogReply(replyInfo, startListSeq, listSeq, latestSigs().get(agentId));
        if (signature) {
          const nextCats = new Map(catalogs());
          nextCats.set(agentId, { catalog: res.catalog, signature });
          catalogs.set(nextCats);
        }
      }
      if (login !== undefined || agents().find((a) => a.decl.id === agentId)?.login) void fetchAgents(machine, false);
    } catch (e) {
      console.error(`settings.agents: ${login === undefined ? "catalog load" : `login (${login})`} failed for ${machine}/${agentId}: ${e}`);
      if (gen !== machineGen || catalogSeqs.get(agentId) !== cseq || props.machineId() !== machine) return;
      if (latestSigs().get(agentId) !== startSig) return console.warn(`settings.agents: ${machine}/${agentId} changed since the request; its error is dropped`);
      const nextErr = new Map(errors());
      const shown = classifyAgentError(e);
      nextErr.set(agentId, shown);
      errors.set(nextErr);
      if (shown.key === "agents.error.needs_login" && login === undefined) void fetchAgents(machine, false);
    } finally {
      if (gen === machineGen && catalogSeqs.get(agentId) === cseq) {
        const done = new Map(catalogLoading());
        done.delete(agentId);
        catalogLoading.set(done);
      }
    }
  };

  /** Shows an update error on the agent row unless the agent's declaration or version changed since the request began. */
  const showUpdateError = (machine: string, gen: number, agentId: string, startSig: string | undefined, e: unknown) => {
    if (gen !== machineGen || props.machineId() !== machine) return;
    if (latestSigs().get(agentId) !== startSig) return console.warn(`settings.agents: ${machine}/${agentId} changed since the request; its error is dropped`);
    const nextErr = new Map(catalogErrors());
    nextErr.set(agentId, classifyAgentError(e));
    catalogErrors.set(nextErr);
  };

  /** Sends every change even once the page is left, so the composer's list ends up whole; only this page's own state stops there, and a page that shows the machine by then follows `listed`. */
  const enableAllModels = async (machine: string, agentId: string, modelIds: string[]) => {
    if (modelIds.length === 0) return;
    const gen = machineGen;
    const startSig = latestSigs().get(agentId);
    pageError.set(null);
    await withAgentBusy(agentId, gen, async () => {
      let lastUpdated: Agents | void = undefined;
      let refused = false;
      for (const model of modelIds) {
        try {
          lastUpdated = await props.onUpdate(machine, { op: "model", agent: agentId, model, on: true }, model === modelIds[modelIds.length - 1]);
        } catch (e) {
          console.error(`settings.agents: enable_all(${model}) failed for ${machine}/${agentId}: ${e}`);
          showUpdateError(machine, gen, agentId, startSig, e);
          lastUpdated = undefined;
          refused = true;
          break;
        }
      }
      if (gen !== machineGen || props.machineId() !== machine) {
        if (refused) await props.onList(machine).catch((e) => console.error(`settings.agents: agents.list failed for ${machine}: ${e}`));
        return;
      }
      if (lastUpdated) applyUpdated(machine, gen, lastUpdated);
      else await fetchAgents(machine, false);
    });
  };

  const addManualModel = async (machine: string, agentId: string, model: string): Promise<boolean> => {
    const gen = machineGen;
    const startSig = latestSigs().get(agentId);
    let ok = false;
    const clearedErr = new Map(catalogErrors());
    clearedErr.delete(agentId);
    catalogErrors.set(clearedErr);

    await withAgentBusy(agentId, gen, async () => {
      let updated: Agents | void;
      try {
        updated = await props.onUpdate(machine, { op: "add_model", agent: agentId, model });
      } catch (e) {
        console.error(`settings.agents: add_model(${model}) failed for ${machine}/${agentId}: ${e}`);
        showUpdateError(machine, gen, agentId, startSig, e);
        return;
      }
      ok = true;
      if (gen !== machineGen || props.machineId() !== machine) return;
      if (updated) applyUpdated(machine, gen, updated);
      else await fetchAgents(machine, false);
    });
    return ok;
  };

  const submitCustom = async () => {
    const machine = props.machineId();
    if (!machine || !props.online(machine) || customBusy()) return;
    const gen = machineGen;
    const decl = buildCustomDecl(customDraft());
    if (!decl) {
      customError.set({ key: "agents.error.invalid", raw: null });
      return;
    }
    customBusy.set(true);
    customError.set(null);
    try {
      const updated = await props.onUpdate(machine, { op: "add", decl });
      if (gen !== machineGen || props.machineId() !== machine) return;
      invalidateCatalog(decl.id);
      setCustomOpen(false);
      customDraft.set({ ...EMPTY_CUSTOM_DRAFT });
      if (updated) applyUpdated(machine, gen, updated);
      else await fetchAgents(machine, false);
    } catch (e) {
      console.error(`settings.agents: add custom agent ${decl.id} failed for ${machine}: ${e}`);
      if (gen === machineGen && props.machineId() === machine) customError.set(classifyAgentError(e));
    } finally {
      if (gen === machineGen) customBusy.set(false);
    }
  };

  const updateDraft = (patch: Partial<CustomAgentDraft>) => {
    customDraft.set({ ...customDraft(), ...patch });
    if (customError() !== null) customError.set(null);
  };

  const machine = () => props.machineId();
  const available = computed(() => {
    const m = props.machineId();
    return Boolean(m) && props.online(m);
  });
  const showEmptyLoading = computed(() => loading() && agentIds().length === 0);
  const rowDir = () => (narrow() ? "column" : "row") as "column" | "row";

  return (
    <View
      testID="settings-agents-root"
      onLayout={(e) => {
        if (e.bounds.size.width > 0) narrow.set(e.bounds.size.width < 480);
      }}
      style={{ gap: SECTION_GAP }}
    >
      {!available() ? (
        <View testID="agents-offline" style={{ paddingVertical: space(2) }}>
          <Text class="text-muted-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.body.weight }}>
            {t("agents.offline")}
          </Text>
        </View>
      ) : (
        <View testID="settings-agents" style={{ gap: SECTION_GAP }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(2), flexWrap: "wrap" }}>
            <ActionKey
              testID="agents-refresh"
              label={t("agents.refresh")}
              variant="subtle"
              icon="loop"
              disabled={loading()}
              onPress={() => {
                const m = machine();
                if (m) void fetchAgents(m, true, true);
              }}
            />
            {configurable ? (
              <ActionKey
                testID="agents-custom-toggle"
                label={t(customOpen() ? "agents.custom.cancel" : "agents.custom.open")}
                icon={customOpen() ? "close" : "plus"}
                onPress={() => {
                  setCustomOpen(!customOpen());
                  customError.set(null);
                }}
              />
            ) : null}
          </View>

          {customMounted() ? (
            <SettingsGroup
              testID="agents-custom-form"
              hidden={!customOpen()}
              style={{ padding: space(4), gap: FIELD_GAP, opacity: customOpacity, pointerEvents: customOpen() ? "auto" : "none" }}
            >
              <View style={{ flexDirection: rowDir(), gap: FIELD_GAP }}>
                <FormField testID="custom-agent-id" label={t("agents.custom.id")} value={() => customDraft().id} onChange={(id) => updateDraft({ id })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
                <FormField testID="custom-agent-name" label={t("agents.custom.name")} value={() => customDraft().name} onChange={(name) => updateDraft({ name })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
              </View>
              <View style={{ flexDirection: rowDir(), gap: FIELD_GAP }}>
                <FormField testID="custom-agent-detect" label={t("agents.custom.detect")} value={() => customDraft().detect} onChange={(detect) => updateDraft({ detect })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
                <FormField
                  testID="custom-agent-command"
                  label={t("agents.custom.command")}
                  value={() => customDraft().command}
                  onChange={(command) => updateDraft({ command })}
                  flex={narrow() ? undefined : 2}
                  disabled={customBusy() || !customOpen()}
                />
              </View>
              <View style={{ flexDirection: rowDir(), gap: FIELD_GAP }}>
                <FormField testID="custom-agent-main-mode" label={t("agents.custom.main_mode")} value={() => customDraft().mainMode} onChange={(mainMode) => updateDraft({ mainMode })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
                <FormField testID="custom-agent-main-args" label={t("agents.custom.main_args")} value={() => customDraft().mainArgs} onChange={(mainArgs) => updateDraft({ mainArgs })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
              </View>
              <View style={{ flexDirection: rowDir(), gap: FIELD_GAP }}>
                <FormField testID="custom-agent-worker-mode" label={t("agents.custom.worker_mode")} value={() => customDraft().workerMode} onChange={(workerMode) => updateDraft({ workerMode })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
                <FormField testID="custom-agent-worker-args" label={t("agents.custom.worker_args")} value={() => customDraft().workerArgs} onChange={(workerArgs) => updateDraft({ workerArgs })} flex={narrow() ? undefined : 1} disabled={customBusy() || !customOpen()} />
              </View>
              {customError() !== null ? (
                <Text
                  testID="agents-custom-error"
                  class="text-destructive"
                  style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
                >
                  {errorText(customError()!)}
                </Text>
              ) : null}
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space(2) }}>
                <ActionKey
                  testID="custom-agent-submit"
                  label={t("agents.custom.submit")}
                  variant="primary"
                  disabled={customBusy() || !customOpen()}
                  onPress={() => void submitCustom()}
                />
              </View>
            </SettingsGroup>
          ) : null}

          {pageError() !== null ? (
            <Text
              testID="agents-error"
              class="text-destructive"
              style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
            >
              {errorText(pageError()!)}
            </Text>
          ) : null}

          {showEmptyLoading() ? (
            <View style={{ paddingVertical: space(2) }}>
              <StatusLabel testID="agents-loading" label={t("agents.loading")} variant="busy" />
            </View>
          ) : (
            <SettingsGroup testID="agents-list">
              <Each of={agentIds()} key={(id) => id}>
                {(idRef) => {
                  const id = untracked(idRef);
                  return (
                    <AgentRow
                      id={id}
                      narrow={narrow}
                      info={() => agents().find((a) => a.decl.id === id)}
                      catalog={() => catalogFor(id)}
                      loadingCatalog={() => loadingNow(id)}
                      signing={() => signingNow(id)}
                      catalogError={() => catalogErrors().get(id) ?? null}
                      loginError={() => loginErrors().get(id) ?? null}
                      busy={() => busyAgents().has(id)}
                      onEnable={(on) => {
                        const m = machine();
                        if (m) void mutate(m, id, { op: "enable", id, on });
                      }}
                      onRemove={() => {
                        const m = machine();
                        if (m) void mutate(m, id, { op: "remove", id });
                      }}
                      onLoadCatalog={() => {
                        const m = machine();
                        if (m) void loadCatalog(m, id);
                      }}
                      onLogin={(method) => {
                        const m = machine();
                        if (m) void loadCatalog(m, id, method);
                      }}
                      onModel={(model, on) => {
                        const m = machine();
                        if (m) void mutate(m, id, { op: "model", agent: id, model, on });
                      }}
                      onEnableAll={(modelIds) => {
                        const m = machine();
                        if (m) void enableAllModels(m, id, modelIds);
                      }}
                      onAddModel={(model) => {
                        const m = machine();
                        return m ? addManualModel(m, id, model) : Promise.resolve(false);
                      }}
                    />
                  );
                }}
              </Each>
            </SettingsGroup>
          )}
        </View>
      )}
    </View>
  );
}
