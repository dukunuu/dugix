import { batch } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { DugixApi } from "./api";
import type { CommandCatalog, ConsoleState, RichModel, RunResult, TreeSpace } from "./console";
import type {
  Gate,
  Message,
  ResearchEvent,
  Snapshot,
  StreamDraft,
  StreamEvent,
  Usage,
  UsageSnapshot,
  WireEvent,
} from "./types";

interface State {
  snapshot: Snapshot | null;
  messages: Record<string, Message[]>;
  loadingMessages: Record<string, boolean>;
  activeSessionId: string | null;
  pendingUser: { sessionId: string | null; text: string } | null;
  drafts: Record<string, StreamDraft | undefined>;
  gate: Gate | null;
  research: { sessionId: string; update: ResearchEvent } | null;
  researchBySession: Record<string, { seq: number; events: { seq: number; update: ResearchEvent | null }[] }>;
  usage: UsageSnapshot | null;
  usageLoading: boolean;
  status: string;
  connection: "connecting" | "connected" | "offline";
  error: string | null;
  composerUpdate: { text: string; revision: number } | null;
  loginRequested: number;
  statusRevision: number;
  modelPickerRequested: number;
  /** Every space with its conversations; the active space always has its list. */
  tree: TreeSpace[];
  /** Recent conversations across spaces, newest first (the harpoon list). */
  recent: { id: string; title: string; space: string; space_id: string }[];
  console: ConsoleState | null;
  models: RichModel[];
  commands: CommandCatalog | null;
  /** False against older hosts without `/v1/console/*`. */
  consoleAvailable: boolean;
}

function createInitialState(): State {
  return {
    snapshot: null,
    messages: {},
    loadingMessages: {},
    activeSessionId: null,
    pendingUser: null,
    drafts: {},
    gate: null,
    research: null,
    researchBySession: {},
    usage: null,
    usageLoading: false,
    status: "",
    connection: "connecting",
    error: null,
    composerUpdate: null,
    loginRequested: 0,
    statusRevision: 0,
    modelPickerRequested: 0,
    tree: [],
    recent: [],
    console: null,
    models: [],
    commands: null,
    consoleAvailable: true,
  };
}

const wait = (milliseconds: number) =>
  new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds));

function variant(value: unknown): [string, unknown] | null {
  if (typeof value === "string") return [value, null];
  if (!value || typeof value !== "object") return null;
  const entry = Object.entries(value)[0];
  return entry ?? null;
}

function isUsage(value: unknown): value is Usage {
  return Boolean(value && typeof value === "object" && "total_tokens" in value);
}

/** Merge buffered early SSE tokens against a snapshot's task.buffer without duplicating overlaps. */
function appendNonOverlappingTokens(existingBuffer: string, events: StreamEvent[]): StreamEvent[] {
  const bufferedText = events
    .map((event) => variant(event))
    .filter((entry): entry is [string, unknown] => entry?.[0] === "Token")
    .map(([, value]) => String(value ?? ""))
    .join("");
  if (!bufferedText || !existingBuffer) return events;
  if (existingBuffer.endsWith(bufferedText)) {
    return events.filter((event) => variant(event)?.[0] !== "Token");
  }
  if (bufferedText.startsWith(existingBuffer)) {
    const rest = bufferedText.slice(existingBuffer.length);
    const out = events.filter((event) => variant(event)?.[0] !== "Token");
    if (rest) out.push({ Token: rest });
    return out;
  }
  let overlap = 0;
  const maxCheck = Math.min(existingBuffer.length, bufferedText.length);
  for (let len = maxCheck; len > 0; len--) {
    if (existingBuffer.endsWith(bufferedText.slice(0, len))) {
      overlap = len;
      break;
    }
  }
  const rest = bufferedText.slice(overlap);
  const out = events.filter((event) => variant(event)?.[0] !== "Token");
  if (rest) out.push({ Token: rest });
  return out;
}

export function createDugixStore(api: DugixApi) {
  const [state, setState] = createStore<State>(createInitialState());
  let stopped = false;
  const navigationGuards = new Set<() => boolean>();
  let selectionInitialized = false;
  let eventsAbort: AbortController | undefined;
  let liveTimer = 0;
  let hostActive: string | null | undefined;
  let refreshVersion = 0;
  let streamVersion = 0;
  let researchSeq = 0;
  let pendingSendId = 0;
  const messageVersions = new Map<string, number>();
  const messageErrors = new Map<string, string>();
  const pendingStreams = new Map<number, { events: StreamEvent[]; createdAt: number }>();

  function canNavigate() {
    for (const guard of navigationGuards) {
      if (!guard()) return false;
    }
    return true;
  }

  function prunePendingStreams() {
    const cutoff = Date.now() - 15_000;
    for (const [id, entry] of pendingStreams) {
      if (entry.createdAt < cutoff) pendingStreams.delete(id);
    }
  }

  async function refresh() {
    const version = ++refreshVersion;
    const streams = streamVersion;
    try {
      const snapshot = await api.snapshot();
      if (version !== refreshVersion || stopped) return;
      if (state.snapshot && snapshot.active_space_id !== state.snapshot.active_space_id) {
        setState("activeSessionId", null);
        setState("pendingUser", null);
        setState("gate", null);
        setState("research", null);
        setState("researchBySession", {});
        selectionInitialized = false;
      }
      setState("snapshot", snapshot);
      const consoleRefresh = refreshConsole(snapshot);
      const newTaskSessions = new Set<string>();
      for (const task of snapshot.tasks) {
        if (!task.session_id) continue;
        const existing = state.drafts[task.session_id];
        const normalizedStatus = task.status === "streaming" && !task.buffer ? "" : task.status;
        if (task.buffer !== undefined && streams === streamVersion) {
          if (!existing || existing.taskId !== task.id) {
            newTaskSessions.add(task.session_id);
            setState("drafts", task.session_id, {
              taskId: task.id,
              sessionId: task.session_id,
              answer: task.buffer,
              reasoning: "",
              status: normalizedStatus,
              tools: [],
              usage: null,
              done: false,
              error: null,
            });
          } else if (task.buffer.length > existing.answer.length || existing.status !== normalizedStatus) {
            setState("drafts", task.session_id, {
              ...existing,
              answer: task.buffer.length > existing.answer.length ? task.buffer : existing.answer,
              status: normalizedStatus,
            });
          }
        } else if (!existing || existing.taskId !== task.id) {
          newTaskSessions.add(task.session_id);
        }
        const pending = pendingStreams.get(task.id);
        if (pending) {
          pendingStreams.delete(task.id);
          const eventsToReplay = appendNonOverlappingTokens(task.buffer ?? "", pending.events);
          for (const buffered of eventsToReplay) streamDraft(task.id, buffered);
        }
      }
      for (const [taskId, bucket] of [...pendingStreams.entries()]) {
        if (!snapshot.tasks.some((task) => task.id === taskId)) {
          const isFinished = bucket.events.some((event) => {
            const kind = variant(event)?.[0];
            return kind === "Done" || kind === "Error";
          });
          if (isFinished) {
            pendingStreams.delete(taskId);
            if (state.activeSessionId) void loadMessages(state.activeSessionId);
          }
        }
      }
      for (const [sessionId, draft] of Object.entries(state.drafts)) {
        if (draft && !snapshot.tasks.some((task) => task.id === draft.taskId)) {
          void loadMessages(sessionId);
        }
      }
      // The host clearing its session (a new chat from any command path) clears ours too.
      const cleared = snapshot.active_session_id === null && typeof hostActive === "string";
      hostActive = snapshot.active_session_id;
      const active = cleared ? null : snapshot.active_session_id ?? (selectionInitialized ? state.activeSessionId : snapshot.sessions[0]?.id ?? null);
      const next = active && snapshot.sessions.some((session) => session.id === active) ? active : null;
      setState("activeSessionId", next);
      if (state.pendingUser && state.pendingUser.sessionId === null && next) {
        setState("pendingUser", "sessionId", next);
      }
      selectionInitialized = true;
      // A fresh host has no selected session. Select the first existing one
      // so subsequent Send commands mutate the conversation the user sees.
      if (!snapshot.active_session_id && next) void api.command({ ResolveSession: { id: next } });
      setState("error", messageErrors.get(next ?? "") ?? null);
      if (next && (!state.messages[next] || newTaskSessions.has(next))) void loadMessages(next);
      await consoleRefresh;
    } catch (error) {
      setState("error", error instanceof Error ? error.message : String(error));
    }
  }

  async function loadMessages(sessionId: string) {
    const version = (messageVersions.get(sessionId) ?? 0) + 1;
    messageVersions.set(sessionId, version);
    const draftAtStart = state.drafts[sessionId];
    const clearDraftTaskId =
      draftAtStart &&
      (draftAtStart.done || (state.snapshot && !state.snapshot.tasks.some((task) => task.id === draftAtStart.taskId)))
        ? draftAtStart.taskId
        : undefined;
    setState("loadingMessages", sessionId, true);
    try {
      const messages = await api.messages(sessionId);
      if (stopped || messageVersions.get(sessionId) !== version) return false;
      batch(() => {
        setState("messages", sessionId, messages);
        if (clearDraftTaskId !== undefined && state.drafts[sessionId]?.taskId === clearDraftTaskId) {
          setState("drafts", sessionId, undefined);
        }
        if (state.pendingUser && state.pendingUser.sessionId === sessionId) {
          const lastUser = [...messages].reverse().find((message) => message.role === "user");
          if (lastUser && (lastUser.content === state.pendingUser.text || lastUser.content.endsWith(state.pendingUser.text))) {
            setState("pendingUser", null);
          }
        }
      });
      messageErrors.delete(sessionId);
      if (sessionId === state.activeSessionId) setState("error", null);
      return true;
    } catch (error) {
      if (messageVersions.get(sessionId) === version) {
        const detail = error instanceof Error ? error.message : String(error);
        messageErrors.set(sessionId, detail);
        if (sessionId === state.activeSessionId) setState("error", detail);
      }
      return false;
    } finally {
      if (messageVersions.get(sessionId) === version) setState("loadingMessages", sessionId, false);
    }
  }

  function streamDraft(taskId: number, event: StreamEvent) {
    streamVersion++;
    const knownTask = state.snapshot?.tasks.find((task) => task.id === taskId);
    const sessionId = knownTask?.session_id ?? Object.values(state.drafts).find((draft) => draft?.taskId === taskId)?.sessionId;
    if (!sessionId) {
      prunePendingStreams();
      const bucket = pendingStreams.get(taskId) ?? { events: [], createdAt: Date.now() };
      bucket.events.push(event);
      pendingStreams.set(taskId, bucket);
      void refresh();
      return;
    }
    const existing = state.drafts[sessionId];
    const current = (existing?.taskId === taskId ? existing : undefined) ?? {
      taskId,
      sessionId,
      answer: "",
      reasoning: "",
      status: "",
      tools: [],
      usage: null,
      done: false,
      error: null,
    };
    const [kind, value] = variant(event) ?? [];
    const patch: Partial<StreamDraft> = { taskId, sessionId };
    if (kind === "Token") patch.answer = current.answer + String(value ?? "");
    if (kind === "Reasoning") patch.reasoning = current.reasoning + String(value ?? "");
    if (kind === "Status") patch.status = String(value ?? "");
    if (kind === "Usage" && isUsage(value)) patch.usage = value;
    if (kind === "ToolCall" && value && typeof value === "object") {
      patch.tools = [...current.tools, value as StreamDraft["tools"][number]];
    }
    if (kind === "Done") patch.done = true;
    if (kind === "Error") {
      patch.error = String(value ?? "stream failed");
      patch.done = true;
    }
    setState("drafts", sessionId, { ...current, ...patch });
    if (kind === "Done" || kind === "Error") {
      void loadMessages(sessionId);
      void refresh();
    }
  }

  function handleEvent(event: WireEvent) {
    switch (event.type) {
      case "status":
        setState("status", event.payload);
        setState("statusRevision", (value) => value + 1);
        break;
      case "composer_set":
        setState("pendingUser", null);
        setState("composerUpdate", { text: event.payload, revision: (state.composerUpdate?.revision ?? 0) + 1 });
        setState("status", "draft restored");
        break;
      case "composer_clear":
        setState("composerUpdate", { text: "", revision: (state.composerUpdate?.revision ?? 0) + 1 });
        break;
      case "open_login_popup":
        setState("loginRequested", (value) => value + 1);
        break;
      case "gate":
        setState("gate", event.payload);
        break;
      case "stream":
        if (event.payload) streamDraft(event.payload[0], event.payload[1]);
        break;
      case "title":
      case "models":
      case "compact":
      case "history_invalidated":
        void refresh();
        if (event.type === "history_invalidated" && state.activeSessionId) {
          void loadMessages(state.activeSessionId);
        }
        break;
      case "research":
        if (event.payload) {
          const sessionId = event.payload[0];
          const update = event.payload[3];
          if ("Stage" in update && /^sub-agent\s+\d+$/i.test(update.Stage.label)) break;
          const seq = ++researchSeq;
          const prev = state.researchBySession[sessionId]?.events ?? [];
          const events = prev.length >= 64 ? [...prev.slice(-63), { seq, update }] : [...prev, { seq, update }];
          setState("research", { sessionId, update });
          setState("researchBySession", sessionId, { seq, events });
          if ("Done" in update) void refresh();
        } else if (state.research) {
          const sessionId = state.research.sessionId;
          const seq = ++researchSeq;
          const prev = state.researchBySession[sessionId]?.events ?? [];
          const events = prev.length >= 64 ? [...prev.slice(-63), { seq, update: null }] : [...prev, { seq, update: null }];
          setState("researchBySession", sessionId, { seq, events });
          setState("research", null);
          void refresh();
        }
        break;
      default:
        // New server events must not break older clients.
        break;
    }
  }

  let consoleVersion = 0;
  async function refreshConsole(snapshot: Snapshot) {
    const version = ++consoleVersion;
    const fallbackTree = async (): Promise<TreeSpace[]> => {
      const spaces = await api.request<{ spaces: { id: string; name: string }[] }>("/v1/spaces").then((value) => value.spaces).catch(() => [{ id: snapshot.active_space_id, name: snapshot.active_space_name }]);
      if (!spaces.some((space) => space.id === snapshot.active_space_id)) spaces.unshift({ id: snapshot.active_space_id, name: snapshot.active_space_name });
      return spaces.map((space) => ({
        id: space.id, name: space.name, active: space.id === snapshot.active_space_id,
        sessions: space.id === snapshot.active_space_id ? snapshot.sessions.map((session) => ({ id: session.id, title: session.title, slug: session.slug, kind: session.kind, created_at: session.created_at })) : null,
      }));
    };
    if (!state.consoleAvailable) {
      const tree = await fallbackTree();
      if (version === consoleVersion && !stopped) setState("tree", reconcile(tree, { key: "id" }));
      return;
    }
    const [tree, consoleState, models] = await Promise.allSettled([
      api.request<{ spaces: TreeSpace[]; recent?: State["recent"] }>("/v1/console/tree"),
      api.request<ConsoleState>("/v1/console/state"),
      api.request<{ models: RichModel[] }>("/v1/console/models"),
    ]);
    if (version !== consoleVersion || stopped) return;
    if (tree.status === "rejected" || !Array.isArray(tree.value?.spaces)) {
      setState("consoleAvailable", false);
      setState("tree", reconcile(await fallbackTree(), { key: "id" }));
      return;
    }
    setState("tree", reconcile(tree.value.spaces, { key: "id" }));
    setState("recent", reconcile(tree.value.recent ?? [], { key: "id" }));
    if (consoleState.status === "fulfilled" && typeof consoleState.value?.work_mode === "string") setState("console", consoleState.value);
    if (models.status === "fulfilled" && Array.isArray(models.value?.models)) setState("models", reconcile(models.value.models, { key: "id" }));
    if (!state.commands) void loadCommands();
  }

  async function loadCommands() {
    try { const value = await api.request<CommandCatalog>("/v1/console/commands"); setState("commands", Array.isArray(value?.commands) ? { commands: value.commands, skills: value.skills ?? [] } : { commands: [], skills: [] }); }
    catch { setState("commands", { commands: [], skills: [] }); }
  }

  async function loadUsage(range = "all") {
    setState("usageLoading", true);
    try {
      setState("usage", await api.usage(range));
      setState("error", null);
    } catch (error) {
      setState("error", error instanceof Error ? error.message : String(error));
    } finally {
      setState("usageLoading", false);
    }
  }

  async function runEvents() {
    let delay = 500;
    while (!stopped) {
      eventsAbort = new AbortController();
      setState("connection", "connecting");
      let openedAt = 0;
      let gotEvent = false;
      try {
        await api.events(
          eventsAbort.signal,
          (event) => {
            gotEvent = true;
            handleEvent(event);
          },
          () => {
            openedAt = Date.now();
            setState("connection", "connected");
            // Reconcile missed stage/gate/task state immediately after every
            // reconnect; SSE is an update stream rather than durable storage.
            void refresh();
          },
        );
        if (gotEvent || (openedAt > 0 && Date.now() - openedAt > 2000)) {
          delay = 500;
        } else {
          delay = Math.min(delay * 2, 5000);
        }
      } catch (error) {
        if (stopped) break;
        setState("connection", "offline");
        setState("error", error instanceof Error ? error.message : String(error));
        await wait(delay);
        delay = Math.min(delay * 2, 10_000);
        continue;
      }
      if (!stopped) {
        setState("connection", "offline");
        await wait(delay);
      }
    }
  }

  return {
    canNavigate,
    guardNavigation(guard: () => boolean) {
      navigationGuards.add(guard);
      return () => { navigationGuards.delete(guard); };
    },
    api,
    state,
    refresh,
    loadMessages,
    loadUsage,
    closeUsage() {
      setState("usage", null);
    },
    start() {
      stopped = false;
      void refresh();
      void runEvents();
      // Tool approvals and queue changes surface through state, not events.
      liveTimer = window.setInterval(() => {
        if (!state.consoleAvailable || !state.snapshot?.tasks.length) return;
        void api.request<ConsoleState>("/v1/console/state").then((value) => { if (!stopped && typeof value?.work_mode === "string") setState("console", value); }).catch(() => undefined);
      }, 1200);
    },
    stop() {
      stopped = true;
      window.clearInterval(liveTimer);
      eventsAbort?.abort();
    },
    async command(command: unknown) {
      if (command && typeof command === "object" && "SwitchSpace" in command && !canNavigate()) return false;
      const sendText = command && typeof command === "object" && "Send" in command
        ? String((command as { Send?: { text?: unknown } }).Send?.text ?? "")
        : null;
      const targetSession = state.activeSessionId;
      const alreadyRunning = Boolean(targetSession && state.snapshot?.tasks.some((task) => task.session_id === targetSession));
      let sendId: number | undefined;
      if (sendText !== null && !alreadyRunning) {
        sendId = ++pendingSendId;
        setState("pendingUser", { sessionId: targetSession, text: sendText });
      }
      try {
        if (command === "NewSession") {
          setState("activeSessionId", null);
          setState("pendingUser", null);
          selectionInitialized = true;
        }
        await api.command(command);
        setState("error", null);
        if (sendId !== undefined) {
          await refresh();
          const resolvedSession = state.activeSessionId ?? targetSession;
          if (resolvedSession) await loadMessages(resolvedSession);
          if (sendId === pendingSendId) setState("pendingUser", null);
        } else {
          void refresh();
        }
        return true;
      } catch (error) {
        if (sendId !== undefined && sendId === pendingSendId) setState("pendingUser", null);
        setState("error", error instanceof Error ? error.message : String(error));
        return false;
      }
    },
    loadCommands,
    /** Run a slash line through the host's own parser; `undefined` means the host is too old. */
    async runLine(line: string): Promise<RunResult | undefined> {
      if (!state.consoleAvailable) return undefined;
      try {
        const result = await api.request<RunResult>("/v1/console/run", { method: "POST", body: JSON.stringify({ line }) });
        if (!result || typeof result.frontend !== "boolean") return undefined;
        setState("error", null);
        void refresh();
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/not found|404/i.test(message)) return undefined;
        setState("status", message);
        setState("statusRevision", (value) => value + 1);
        return { command: null, frontend: true };
      }
    },
    async consoleRequest<T>(path: string, body?: unknown): Promise<T> {
      const result = await api.request<T>(`/v1/console/${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
      void refresh();
      return result;
    },
    async switchSpace(spaceId: string) {
      const space = state.tree.find((entry) => entry.id === spaceId);
      if (!space || spaceId === state.snapshot?.active_space_id) return true;
      if (!canNavigate()) return false;
      setState("pendingUser", null);
      try { await api.command({ SwitchSpace: { name: space.name } }); setState("error", null); await refresh(); return true; }
      catch (error) { setState("error", error instanceof Error ? error.message : String(error)); return false; }
    },
    async openSession(spaceId: string, sessionId: string) {
      setState("pendingUser", null);
      if (spaceId !== state.snapshot?.active_space_id) {
        const space = state.tree.find((entry) => entry.id === spaceId);
        if (!space) return;
        try { await api.command({ SwitchSpace: { name: space.name } }); }
        catch (error) { setState("error", error instanceof Error ? error.message : String(error)); return; }
      }
      setState("activeSessionId", sessionId);
      selectionInitialized = true;
      if (!state.messages[sessionId]) void loadMessages(sessionId);
      try { await api.command({ ResolveSession: { id: sessionId } }); }
      catch (error) { setState("error", error instanceof Error ? error.message : String(error)); }
      await refresh();
    },
    async createSpace(name: string) {
      const value = name.trim();
      if (!value) return;
      await api.request(`/v1/spaces?name=${encodeURIComponent(value)}`, { method: "POST" });
      await api.command({ SwitchSpace: { name: value } });
      await refresh();
    },
    openModelPicker() { setState("modelPickerRequested", (value) => value + 1); },
    showStatus(text: string) { setState("status", text); setState("statusRevision", (value) => value + 1); },
    async selectSession(sessionId: string) {
      setState("pendingUser", null);
      setState("activeSessionId", sessionId);
      selectionInitialized = true;
      if (!state.messages[sessionId]) void loadMessages(sessionId);
      try {
        await api.command({ ResolveSession: { id: sessionId } });
        void refresh();
      } catch (error) {
        setState("error", error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export type DugixStore = ReturnType<typeof createDugixStore>;
