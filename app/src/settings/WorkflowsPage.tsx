import { cleanup, computed, effect, platform, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import type { Workflow } from "../protocol/Workflow";
import type { WorkflowSave } from "../protocol/WorkflowSave";
import { Button, IconButton, Select, TextArea, TextField } from "../ui/kit";
import { row, space, type } from "../ui/tokens";
import {
  buildWorkflow,
  classifyWorkflowError,
  DEFAULT_MODEL_VALUE,
  duplicateDraft,
  isDraftDirty,
  MAIN_ROLE,
  MAX_WORKERS,
  newWorkflowDraft,
  selectableAgents,
  selectableModels,
  toDraft,
  type RoleDraft,
  type WorkflowDraft,
  type WorkflowErrorKey,
} from "./workflows";

export type WorkflowMutationResult = {
  workflows: Workflow[] | null;
  listError?: unknown;
};

export type WorkflowsPageProps = {
  machineId: () => string | null;
  online: (machineId: string | null) => boolean;
  onListWorkflows: (machineId: string) => Promise<Workflow[]>;
  onListAgents: (machineId: string) => Promise<Agents>;
  onSave: (machineId: string, req: WorkflowSave) => Promise<WorkflowMutationResult>;
  onDelete: (machineId: string, name: string) => Promise<WorkflowMutationResult>;
};

type RoleEditorRowProps = {
  rowKey: number;
  row: () => RoleDraft | undefined;
  agents: () => readonly AgentInfo[];
  busy: () => boolean;
  onRefreshAgents: () => void;
  onChange: (patch: Partial<Omit<RoleDraft, "key">>) => void;
  onRemove: () => void;
};

function RoleEditorRow(props: RoleEditorRowProps) {
  const isMain = () => props.row()?.locked ?? false;
  const rowTag = () => (isMain() ? MAIN_ROLE : String(props.rowKey));
  const agentList = computed(() => selectableAgents(props.agents(), isMain()));
  const agentItems = computed(() =>
    agentList().map((a) => ({ value: a.decl.id, title: a.decl.name })),
  );
  const currentAgent = () => props.row()?.agent ?? "";
  const matchedAgent = () => {
    const id = currentAgent();
    return agentList().some((a) => a.decl.id === id) ? id : null;
  };
  const modelList = computed(() => {
    const id = matchedAgent();
    return id ? selectableModels(props.agents(), id) : [];
  });
  const modelItems = computed(() => [
    { value: DEFAULT_MODEL_VALUE, title: t("workflows.role.model.default") },
    ...modelList().map((m) => ({ value: m, title: m })),
  ]);
  const matchedModel = () => {
    const cur = props.row()?.model ?? "";
    if (!cur) return DEFAULT_MODEL_VALUE;
    return modelList().includes(cur) ? cur : null;
  };
  const agentPlaceholder = () => {
    if (agentItems().length > 0) return t("workflows.role.agent");
    return isMain() ? t("workflows.role.none_agent") : t("workflows.role.none_worker");
  };

  return (
    <View
      testID={`workflow-role-${rowTag()}`}
      style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end", gap: space(3) }}
    >
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: space(24), minWidth: space(22) }}>
        <TextField
          testID={`workflow-role-name-${rowTag()}`}
          label={t("workflows.role.name")}
          placeholder={t("workflows.role.name.placeholder")}
          value={props.row()?.name ?? ""}
          disabled={props.busy() || isMain()}
          onChange={(e) => {
            if (!isMain()) props.onChange({ name: e.value });
          }}
        />
      </View>
      <View
        style={{ flexGrow: 1.2, flexShrink: 1, flexBasis: space(30), minWidth: space(28) }}
        onFocusIn={props.onRefreshAgents}
        onTouchStartCapture={props.onRefreshAgents}
        onMouseUp={props.onRefreshAgents}
      >
        <Select
          testID={`workflow-role-agent-${rowTag()}`}
          label={t("workflows.role.agent")}
          items={agentItems()}
          value={matchedAgent()}
          placeholder={agentPlaceholder()}
          disabled={props.busy() || agentItems().length === 0}
          onChange={(e) => {
            if (!e.value) return;
            const prev = currentAgent();
            props.onChange(e.value === prev ? { agent: e.value } : { agent: e.value, model: "" });
          }}
        />
      </View>
      <View
        style={{ flexGrow: 1.4, flexShrink: 1, flexBasis: space(34), minWidth: space(28) }}
        onFocusIn={props.onRefreshAgents}
        onTouchStartCapture={props.onRefreshAgents}
        onMouseUp={props.onRefreshAgents}
      >
        <Select
          testID={`workflow-role-model-${rowTag()}`}
          label={t("workflows.role.model")}
          items={modelItems()}
          value={matchedModel()}
          placeholder={t("workflows.role.model")}
          disabled={props.busy() || matchedAgent() === null}
          onChange={(e) => {
            if (!e.value) return;
            props.onChange({ model: e.value === DEFAULT_MODEL_VALUE ? "" : e.value });
          }}
        />
      </View>
      <View style={{ flexGrow: 0.7, flexShrink: 1, flexBasis: space(22), minWidth: space(20) }}>
        <TextField
          testID={`workflow-role-level-${rowTag()}`}
          label={t("workflows.role.level")}
          placeholder={t("workflows.role.level.placeholder")}
          value={props.row()?.level ?? ""}
          disabled={props.busy()}
          onChange={(e) => props.onChange({ level: e.value })}
        />
      </View>
      <View style={{ width: space(8), alignItems: "center", justifyContent: "center" }}>
        {isMain() ? null : (
          <IconButton
            testID={`workflow-role-remove-${props.rowKey}`}
            glyph="close"
            label={t("workflows.role.remove")}
            variant="quiet"
            size="small"
            disabled={props.busy()}
            onPress={props.onRemove}
          />
        )}
      </View>
    </View>
  );
}

/** Settings -> Workflows page: list workflows, edit name/roles/prompt, duplicate, delete, set default; built-in `ely` is read-only. */
export function WorkflowsPage(props: WorkflowsPageProps) {
  const workflows = signal<Workflow[]>([]);
  const agents = signal<AgentInfo[]>([]);
  const draft = signal<WorkflowDraft | null>(null);
  const roleKeys = signal<number[]>([]);
  const loading = signal(false);
  const loaded = signal(false);
  const busy = signal(false);
  const pageError = signal<WorkflowErrorKey | null>(null);
  const formError = signal<WorkflowErrorKey | null>(null);

  let nextKey = 1;
  const allocKey = () => nextKey++;
  let machineGen = 0;
  let wfLoadSeq = 0;
  let agentLoadSeq = 0;
  let agentRefreshInFlight: Promise<AgentInfo[]> | null = null;
  let workflowsReady = false;
  let agentsReady = false;
  let activeMachine: string | null = null;
  let wasOnline = false;

  const setDraft = (next: WorkflowDraft | null) => {
    draft.set(next);
    roleKeys.set(next ? next.roles.map((r) => r.key) : []);
    formError.set(null);
  };

  const applyWorkflowsList = (list: Workflow[], preferredName?: string | null) => {
    const oldList = workflows();
    workflows.set(list);
    const cur = draft();
    const targetName = preferredName ?? (cur?.mode === "saved" ? cur.previous : null);
    if (preferredName === undefined && cur && cur.mode === "new") return;
    const match =
      (targetName ? list.find((w) => w.name === targetName) : undefined) ??
      list.find((w) => w.default) ??
      list[0];
    if (!match) {
      setDraft(null);
      return;
    }
    if (preferredName === undefined && cur && cur.mode === "saved" && cur.previous === match.name) {
      const prevSaved = oldList.find((w) => w.name === cur.previous);
      if (isDraftDirty(cur, prevSaved)) return;
    }
    setDraft(toDraft(match, allocKey));
  };

  const fetchAgents = (id: string, gen: number, force: boolean): Promise<AgentInfo[]> => {
    if (!force && agentRefreshInFlight) return agentRefreshInFlight;
    const seq = ++agentLoadSeq;
    const req = props
      .onListAgents(id)
      .then((res) => {
        if (gen === machineGen && seq === agentLoadSeq) {
          agents.set(res.agents);
          agentsReady = true;
          if (workflowsReady) loaded.set(true);
        }
        return res.agents;
      })
      .finally(() => {
        if (agentRefreshInFlight === req) agentRefreshInFlight = null;
      });
    agentRefreshInFlight = req;
    return req;
  };

  const refreshAgentsLive = () => {
    const id = props.machineId();
    if (!id || !props.online(id) || busy()) return;
    const gen = machineGen;
    void fetchAgents(id, gen, false).catch((e) => {
      if (gen !== machineGen) return;
      console.error(`workflows: agents refresh failed for ${id}: ${e}`);
      pageError.set(classifyWorkflowError(e));
    });
  };

  const load = (id: string, gen: number) => {
    const wfSeq = ++wfLoadSeq;
    loading.set(true);
    pageError.set(null);
    let pending = 2;
    const done = () => {
      pending -= 1;
      if (pending === 0 && gen === machineGen && wfSeq === wfLoadSeq) loading.set(false);
    };

    void props
      .onListWorkflows(id)
      .then(
        (list) => {
          if (gen !== machineGen || wfSeq !== wfLoadSeq) return;
          applyWorkflowsList(list);
          workflowsReady = true;
          if (agentsReady) loaded.set(true);
        },
        (e) => {
          if (gen !== machineGen || wfSeq !== wfLoadSeq) return;
          console.error(`workflows: load workflows failed for ${id}: ${e}`);
          pageError.set(classifyWorkflowError(e));
        },
      )
      .finally(done);

    void fetchAgents(id, gen, true)
      .catch((e) => {
        if (gen !== machineGen) return;
        console.error(`workflows: load agents failed for ${id}: ${e}`);
        pageError.set(classifyWorkflowError(e));
      })
      .finally(done);
  };

  effect(() => {
    const id = props.machineId();
    const isOnline = props.online(id);
    const switched = id !== activeMachine;
    const reconnected = !switched && isOnline && !wasOnline;
    activeMachine = id;
    wasOnline = isOnline;

    if (switched) {
      const gen = ++machineGen;
      ++wfLoadSeq;
      ++agentLoadSeq;
      agentRefreshInFlight = null;
      workflowsReady = false;
      agentsReady = false;
      workflows.set([]);
      agents.set([]);
      setDraft(null);
      loaded.set(false);
      pageError.set(null);
      busy.set(false);
      if (!id || !isOnline) {
        loading.set(false);
        return;
      }
      load(id, gen);
      return;
    }

    if (reconnected && id) {
      load(id, machineGen);
    }
  });

  cleanup(() => {
    ++machineGen;
  });

  const currentSaved = computed<Workflow | undefined>(() => {
    const d = draft();
    if (!d || d.mode !== "saved" || !d.previous) return undefined;
    return workflows().find((w) => w.name === d.previous);
  });

  const dirty = computed(() => {
    const d = draft();
    if (!d) return false;
    return isDraftDirty(d, currentSaved());
  });

  const workerCount = computed(() => {
    const d = draft();
    if (!d) return 0;
    return d.roles.filter((r) => !r.locked).length;
  });

  const selectWorkflow = (w: Workflow) => {
    if (busy()) return;
    setDraft(toDraft(w, allocKey));
    refreshAgentsLive();
  };

  const startNew = () => {
    if (busy() || !loaded()) return;
    setDraft(newWorkflowDraft(agents(), allocKey));
    refreshAgentsLive();
  };

  const startDuplicate = () => {
    const saved = currentSaved();
    if (busy() || !loaded() || !saved) return;
    setDraft(duplicateDraft(saved, workflows(), agents(), allocKey));
    refreshAgentsLive();
  };

  const cancelNew = () => {
    if (busy()) return;
    const list = workflows();
    const fallback = list.find((w) => w.default) ?? list[0];
    setDraft(fallback ? toDraft(fallback, allocKey) : null);
  };

  const updateDraft = (patch: Partial<WorkflowDraft>) => {
    const cur = draft();
    if (!cur || cur.builtin) return;
    draft.set({ ...cur, ...patch });
    formError.set(null);
  };

  const updateRole = (key: number, patch: Partial<Omit<RoleDraft, "key">>) => {
    const cur = draft();
    if (!cur || cur.builtin) return;
    draft.set({
      ...cur,
      roles: cur.roles.map((r) => (r.key === key ? { ...r, ...patch } : r)),
    });
    formError.set(null);
  };

  const addRole = () => {
    const cur = draft();
    if (!cur || cur.builtin || busy()) return;
    if (workerCount() >= MAX_WORKERS) {
      formError.set("workflows.error.max_workers");
      return;
    }
    const firstWorker = selectableAgents(agents(), false)[0]?.decl.id ?? "";
    const key = allocKey();
    draft.set({
      ...cur,
      roles: [...cur.roles, { key, locked: false, name: "", agent: firstWorker, model: "", level: "" }],
    });
    roleKeys.set([...roleKeys(), key]);
    formError.set(null);
    refreshAgentsLive();
  };

  const removeRole = (key: number) => {
    const cur = draft();
    if (!cur || cur.builtin || busy()) return;
    const target = cur.roles.find((r) => r.key === key);
    if (!target || target.locked) return;
    draft.set({ ...cur, roles: cur.roles.filter((r) => r.key !== key) });
    roleKeys.set(roleKeys().filter((k) => k !== key));
    formError.set(null);
  };

  const saveDraft = async () => {
    const id = props.machineId();
    const cur = draft();
    if (!id || !props.online(id) || !cur || cur.builtin || busy()) return;
    const gen = machineGen;
    busy.set(true);
    formError.set(null);
    pageError.set(null);
    try {
      // Refresh agents before validating so models/agents disabled by another client cannot pass stale validation.
      const freshAgents = await fetchAgents(id, gen, true);
      if (gen !== machineGen) return;
      const built = buildWorkflow(cur, freshAgents);
      if (!built.ok) {
        formError.set(built.error);
        return;
      }
      // Invalidate any earlier workflows.list load so it cannot overwrite the post-save list.
      ++wfLoadSeq;
      const res = await props.onSave(id, {
        previous: cur.mode === "saved" ? cur.previous : null,
        workflow: built.workflow,
      });
      if (gen !== machineGen) return;
      ++wfLoadSeq;
      if (res.workflows) {
        pageError.set(null);
        applyWorkflowsList(res.workflows, built.workflow.name);
      } else {
        const nextList = [
          ...workflows().filter((w) => w.name !== (cur.mode === "saved" ? cur.previous : null) && w.name !== built.workflow.name),
          built.workflow,
        ].sort((a, b) => (a.builtin ? -1 : b.builtin ? 1 : a.name.localeCompare(b.name)));
        applyWorkflowsList(nextList, built.workflow.name);
        if (res.listError) pageError.set(classifyWorkflowError(res.listError));
      }
    } catch (e) {
      if (gen !== machineGen) return;
      console.error(`workflows: save failed for ${id}/${cur.name}: ${e}`);
      formError.set(classifyWorkflowError(e));
    } finally {
      if (gen === machineGen) busy.set(false);
    }
  };

  const setDefault = async () => {
    const id = props.machineId();
    const saved = currentSaved();
    if (!id || !props.online(id) || !saved || saved.default || busy()) return;
    const gen = machineGen;
    busy.set(true);
    formError.set(null);
    pageError.set(null);
    ++wfLoadSeq;
    try {
      const res = await props.onSave(id, {
        previous: saved.name,
        workflow: { ...saved, default: true },
        default_only: true,
      });
      if (gen !== machineGen) return;
      ++wfLoadSeq;
      if (res.workflows) {
        pageError.set(null);
        applyWorkflowsList(res.workflows, saved.name);
      } else {
        const nextList = workflows().map((w) => ({ ...w, default: w.name === saved.name }));
        applyWorkflowsList(nextList, saved.name);
        if (res.listError) pageError.set(classifyWorkflowError(res.listError));
      }
    } catch (e) {
      if (gen !== machineGen) return;
      console.error(`workflows: set default failed for ${id}/${saved.name}: ${e}`);
      formError.set(classifyWorkflowError(e));
    } finally {
      if (gen === machineGen) busy.set(false);
    }
  };

  const deleteSelected = async () => {
    const id = props.machineId();
    const saved = currentSaved();
    if (!id || !props.online(id) || !saved || saved.builtin || busy()) return;
    const gen = machineGen;
    busy.set(true);
    formError.set(null);
    pageError.set(null);
    ++wfLoadSeq;
    try {
      const res = await props.onDelete(id, saved.name);
      if (gen !== machineGen) return;
      ++wfLoadSeq;
      if (res.workflows) {
        pageError.set(null);
        applyWorkflowsList(res.workflows, null);
      } else {
        const remaining = workflows()
          .filter((w) => w.name !== saved.name)
          .map((w) => (saved.default && w.builtin ? { ...w, default: true } : w));
        applyWorkflowsList(remaining, null);
        if (res.listError) pageError.set(classifyWorkflowError(res.listError));
      }
    } catch (e) {
      if (gen !== machineGen) return;
      console.error(`workflows: delete failed for ${id}/${saved.name}: ${e}`);
      formError.set(classifyWorkflowError(e));
    } finally {
      if (gen === machineGen) busy.set(false);
    }
  };

  const isOnline = () => props.online(props.machineId());
  const controlsDisabled = () => busy() || !isOnline();
  const editorMode = computed<"none" | "readonly" | "editable">(() => {
    const d = draft();
    if (!d) return "none";
    return d.builtin ? "readonly" : "editable";
  });
  const isSavedDraft = computed(() => draft()?.mode === "saved");
  const isDefaultDraft = computed(() => draft()?.default ?? false);

  return (
    <View testID="settings-workflows" style={{ gap: platform.desktop ? space(4) : space(6) }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(4) }}>
        {!isOnline() ? (
          <Text testID="workflows-offline" class="text-muted-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line }}>
            {t("workflows.offline")}
          </Text>
        ) : loading() && workflows().length === 0 ? (
          <Text testID="workflows-loading" class="text-muted-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line }}>
            {t("workflows.loading")}
          </Text>
        ) : (
          <View />
        )}
        <Button
          testID="workflows-new"
          label={t("workflows.new")}
          variant="outline"
          size="small"
          disabled={controlsDisabled() || !loaded()}
          onPress={startNew}
        />
      </View>

      {pageError() !== null ? (
        <Text testID="workflows-page-error" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {t(pageError()!)}
        </Text>
      ) : null}

      {workflows().length > 0 ? (
        <View testID="workflows-list" style={{ gap: space(1) }}>
          {workflows().map((w) => {
            const selected = () => draft()?.mode === "saved" && draft()?.previous === w.name;
            return (
              <View
                testID={`workflow-item-${w.name}`}
                focusable
                role="button"
                accessibilityLabel={w.name}
                accessibilityState={{ selected: selected() }}
                class={selected() ? "bg-muted" : ""}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  minHeight: platform.desktop ? row.text : 0,
                  paddingHorizontal: platform.desktop ? space(2) : space(3),
                  paddingVertical: platform.desktop ? space(1) : space(2),
                  gap: platform.desktop ? space(3) : space(4),
                }}
                onPress={() => selectWorkflow(w)}
              >
                <Text
                  class={selected() ? "text-foreground" : "text-muted-foreground"}
                  style={{
                    fontSize: type.body.size,
                    lineHeight: type.body.line,
                    fontWeight: selected() ? type.bodyStrong.weight : type.body.weight,
                  }}
                >
                  {w.name}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space(3) }}>
                  {w.builtin ? (
                    <Text
                      testID={`workflow-builtin-${w.name}`}
                      class="text-muted-foreground"
                      style={{ fontSize: type.small.size, lineHeight: type.small.line }}
                    >
                      {t("workflows.builtin")}
                    </Text>
                  ) : null}
                  {w.default ? (
                    <Text
                      testID={`workflow-default-${w.name}`}
                      class="text-primary"
                      style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.bodyStrong.weight }}
                    >
                      {t("workflows.default")}
                    </Text>
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      {editorMode() === "readonly" ? (
        <View testID="workflow-readonly" style={{ gap: platform.desktop ? space(4) : space(5) }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(4), flexWrap: "wrap" }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space(3) }}>
              <Text
                testID="workflow-readonly-name"
                class="text-foreground"
                style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight }}
              >
                {draft()?.name ?? ""}
              </Text>
              <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                {t("workflows.builtin")}
              </Text>
              {isDefaultDraft() ? (
                <Text class="text-primary" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.bodyStrong.weight }}>
                  {t("workflows.default")}
                </Text>
              ) : null}
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
              {!isDefaultDraft() ? (
                <Button
                  testID="workflow-set-default"
                  label={t("workflows.set_default")}
                  variant="outline"
                  size="small"
                  disabled={controlsDisabled()}
                  onPress={() => void setDefault()}
                />
              ) : null}
              <Button
                testID="workflow-duplicate"
                label={t("workflows.duplicate")}
                variant="outline"
                size="small"
                disabled={controlsDisabled() || !loaded()}
                onPress={startDuplicate}
              />
            </View>
          </View>

          <View style={{ gap: space(2) }}>
            <Text class="text-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.bodyStrong.weight }}>
              {t("workflows.roles")}
            </Text>
            {(draft()?.roles ?? []).map((r) => (
              <View
                testID={`workflow-readonly-role-${r.name}`}
                style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(3) }}
              >
                <Text class="text-foreground font-mono" style={{ width: space(22), fontSize: type.small.size, lineHeight: type.small.line }}>
                  {r.name}
                </Text>
                <Text class="text-muted-foreground font-mono" style={{ width: space(20), fontSize: type.small.size, lineHeight: type.small.line }}>
                  {r.agent}
                </Text>
                <Text class="text-muted-foreground font-mono" style={{ flexGrow: 1, minWidth: space(28), fontSize: type.small.size, lineHeight: type.small.line }}>
                  {r.model || t("workflows.role.model.default")}
                </Text>
                <Text class="text-muted-foreground font-mono" style={{ width: space(16), fontSize: type.small.size, lineHeight: type.small.line }}>
                  {r.level}
                </Text>
              </View>
            ))}
          </View>

          <View style={{ gap: space(2) }}>
            <Text class="text-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.bodyStrong.weight }}>
              {t("workflows.prompt")}
            </Text>
            <Text
              testID="workflow-readonly-prompt"
              class="text-muted-foreground font-mono"
              style={{ fontSize: type.small.size, lineHeight: type.small.line }}
            >
              {draft()?.prompt ?? ""}
            </Text>
          </View>

          {formError() !== null ? (
            <Text testID="workflow-form-error" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
              {t(formError()!)}
            </Text>
          ) : null}
        </View>
      ) : null}

      {editorMode() === "editable" ? (
        <View testID="workflow-editor" style={{ gap: platform.desktop ? space(4) : space(5) }}>
          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space(3), flexWrap: "wrap" }}>
            <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: space(44), minWidth: space(40) }}>
              <TextField
                testID="workflow-name"
                label={t("workflows.name")}
                placeholder={t("workflows.name.placeholder")}
                value={draft()?.name ?? ""}
                disabled={controlsDisabled()}
                onChange={(e) => updateDraft({ name: e.value })}
              />
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(2) }}>
              <Button
                testID="workflow-save"
                label={t("workflows.save")}
                variant="primary"
                size="small"
                disabled={controlsDisabled() || (isSavedDraft() && !dirty())}
                onPress={() => void saveDraft()}
              />
              {isSavedDraft() && !isDefaultDraft() ? (
                <Button
                  testID="workflow-set-default"
                  label={t("workflows.set_default")}
                  variant="outline"
                  size="small"
                  disabled={controlsDisabled() || dirty()}
                  onPress={() => void setDefault()}
                />
              ) : null}
              {isSavedDraft() ? (
                <Button
                  testID="workflow-duplicate"
                  label={t("workflows.duplicate")}
                  variant="outline"
                  size="small"
                  disabled={controlsDisabled() || !loaded()}
                  onPress={startDuplicate}
                />
              ) : null}
              {isSavedDraft() ? (
                <Button
                  testID="workflow-delete"
                  label={t("workflows.delete")}
                  variant="outline"
                  size="small"
                  disabled={controlsDisabled()}
                  onPress={() => void deleteSelected()}
                />
              ) : (
                <Button
                  testID="workflow-cancel"
                  label={t("workflows.cancel")}
                  variant="outline"
                  size="small"
                  disabled={busy()}
                  onPress={cancelNew}
                />
              )}
            </View>
          </View>

          <View style={{ gap: space(3) }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(4) }}>
              <Text class="text-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.bodyStrong.weight }}>
                {t("workflows.roles")}
              </Text>
              <Button
                testID="workflow-role-add"
                label={t("workflows.role.add")}
                variant="outline"
                size="small"
                disabled={controlsDisabled() || workerCount() >= MAX_WORKERS}
                onPress={addRole}
              />
            </View>
            {roleKeys().map((key) => (
              <RoleEditorRow
                rowKey={key}
                row={() => draft()?.roles.find((r) => r.key === key)}
                agents={agents}
                busy={controlsDisabled}
                onRefreshAgents={refreshAgentsLive}
                onChange={(patch) => updateRole(key, patch)}
                onRemove={() => removeRole(key)}
              />
            ))}
          </View>

          <TextArea
            testID="workflow-prompt"
            label={t("workflows.prompt")}
            placeholder={t("workflows.prompt.placeholder")}
            value={draft()?.prompt ?? ""}
            variant="grow"
            disabled={controlsDisabled()}
            onChange={(e) => updateDraft({ prompt: e.value })}
          />

          {formError() !== null ? (
            <Text testID="workflow-form-error" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
              {t(formError()!)}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
