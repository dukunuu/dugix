import { For, Show, createMemo, createSignal } from "solid-js";
import type { TreeSpace } from "./console";
import type { Router, Screen } from "./router";
import type { DugixStore } from "./state";
import { Icon, type IconName } from "./ui";

export const screens: { id: Screen; label: string; icon: IconName; hint: string }[] = [
  { id: "chat", label: "Chat", icon: "chat", hint: "The open conversation" },
  { id: "research", label: "Research", icon: "research", hint: "Staged research runs, gates and reports" },
  { id: "tools", label: "Tools", icon: "tools", hint: "Files, apps, library, usage and harness" },
  { id: "automation", label: "Automation", icon: "automation", hint: "Jobs, watches, swarm, skills and connectors" },
  { id: "agents", label: "Agents", icon: "agents", hint: "Fleet sessions and sub-agents" },
  { id: "settings", label: "Settings", icon: "settings", hint: "Preferences, providers and sync" },
];

const COLLAPSE_KEY = "dugix.collapsed-spaces";
function loadCollapsed(): Record<string, boolean> {
  try { return JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? "{}") as Record<string, boolean>; } catch { return {}; }
}

export function Sidebar(props: { store: DugixStore; router: Router; open: boolean; onClose: () => void; onDisconnect: () => void; onPalette: () => void; theme: string; onTheme: () => void }) {
  const state = props.store.state;
  const [filter, setFilter] = createSignal("");
  const [creating, setCreating] = createSignal(false);
  const [newName, setNewName] = createSignal("");
  const [createError, setCreateError] = createSignal("");
  const [collapsed, setCollapsed] = createSignal<Record<string, boolean>>(loadCollapsed());
  const route = () => props.router.route();
  function toggle(id: string, force?: boolean) {
    setCollapsed((previous) => {
      const next = { ...previous, [id]: force === undefined ? !isCollapsed(id, previous) : !force };
      try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(next)); } catch { /* per-browser convenience only */ }
      return next;
    });
  }
  // Spaces start collapsed except the active one, until the viewer says otherwise.
  const isCollapsed = (id: string, map = collapsed()) => map[id] ?? !state.tree.find((space) => space.id === id)?.active;
  const running = (sessionId: string) => state.snapshot?.tasks.some((task) => task.session_id === sessionId) ?? false;
  const filtered = createMemo(() => {
    const query = filter().trim().toLowerCase();
    if (!query) return state.tree;
    return state.tree.map((space) => ({ ...space, sessions: (space.sessions ?? []).filter((session) => `${session.title} ${session.slug ?? ""}`.toLowerCase().includes(query)) }))
      .filter((space) => space.name.toLowerCase().includes(query) || (space.sessions?.length ?? 0) > 0);
  });
  async function create() {
    const name = newName().trim();
    if (!name) { setCreating(false); return; }
    setCreateError("");
    try { await props.store.createSpace(name); setNewName(""); setCreating(false); const created = state.tree.find((space) => space.name === name); if (created) { toggle(created.id, true); props.router.go("space", created.id); props.onClose(); } }
    catch (error) { setCreateError(error instanceof Error ? error.message : String(error)); }
  }
  async function openSpace(space: TreeSpace) {
    toggle(space.id, true);
    if (props.router.go("space", space.id)) props.onClose();
  }
  async function openSession(space: TreeSpace, sessionId: string) {
    if (!props.router.go("chat")) return;
    await props.store.openSession(space.id, sessionId);
    props.onClose();
  }
  async function newChat(spaceId?: string) {
    if (!props.router.go("chat")) return;
    if (spaceId && !(await props.store.switchSpace(spaceId))) return;
    await props.store.command("NewSession");
    props.onClose();
  }
  return <aside classList={{ sidebar: true, open: props.open }} aria-label="Sidebar">
    <div class="sidebar-top"><div class="wordmark"><span class="brand-mark small">D</span><strong>DUGIX</strong></div><button class="icon-button mobile-only" onClick={props.onClose} aria-label="Close sidebar"><Icon name="close" /></button></div>
    <div class="sidebar-actions"><button class="new-chat" onClick={() => void newChat()}><Icon name="plus" size={15} /><span>New conversation</span></button><button class="icon-button palette-button" onClick={props.onPalette} aria-label="Search everything" title="Search everything (Ctrl or Cmd + K)"><Icon name="search" size={16} /></button></div>
    <label class="session-search"><Icon name="search" size={14} /><input value={filter()} onInput={(event) => setFilter(event.currentTarget.value)} placeholder="Filter conversations" aria-label="Filter conversations" /><kbd>⌘K</kbd></label>
    <div class="tree-heading"><span>SPACES</span><button class="icon-button" aria-label="Create space" title="Create space" onClick={() => { setCreating(!creating()); setCreateError(""); }}><Icon name="plus" size={14} /></button></div>
    <Show when={creating()}><form class="space-create" onSubmit={(event) => { event.preventDefault(); void create(); }}><Icon name="folder" size={15} /><input aria-label="New space name" placeholder="Name the space, then Enter" value={newName()} onInput={(event) => setNewName(event.currentTarget.value)} onKeyDown={(event) => { if (event.key === "Escape") { setCreating(false); setNewName(""); } }} ref={(element) => queueMicrotask(() => element.focus())} /></form><Show when={createError()}><p class="tree-error" role="alert">{createError()}</p></Show></Show>
    <nav class="space-tree" aria-label="Spaces and conversations">
      <For each={filtered()} fallback={<p class="empty-small">{filter() ? "Nothing matches." : "Loading spaces…"}</p>}>{(space) => {
        const open = () => Boolean(filter().trim()) || !isCollapsed(space.id);
        const selected = () => route().screen === "space" && route().params[0] === space.id;
        return <div class="tree-space" classList={{ active: space.active }}>
          <div class="tree-row space-row" classList={{ selected: selected() }}>
            <button class="tree-toggle" aria-label={`${open() ? "Collapse" : "Expand"} ${space.name}`} aria-expanded={open()} onClick={() => toggle(space.id)}><Icon name="chevron" size={12} class={open() ? "rot" : ""} /></button>
            <button class="tree-label" onClick={() => void openSpace(space)} title={`Open the ${space.name} space`}><Icon name={open() ? "folderOpen" : "folder"} size={15} /><span class="tree-name">{space.name}</span><Show when={space.active}><span class="active-dot" title="Active space" /></Show></button>
            <span class="tree-count">{space.sessions?.length ?? ""}</span>
            <button class="icon-button tree-add" aria-label={`New conversation in ${space.name}`} title="New conversation here" onClick={() => void newChat(space.id)}><Icon name="plus" size={13} /></button>
          </div>
          <Show when={open()}><div class="tree-children" role="group" aria-label={`${space.name} conversations`}>
            <Show when={space.sessions} fallback={<button class="tree-row session-row muted-row" onClick={() => void props.store.switchSpace(space.id)}>Switch here to load conversations</button>}>
              <For each={space.sessions!.slice(0, 60)} fallback={<p class="empty-small">No conversations yet.</p>}>{(session) =>
                <button classList={{ "tree-row": true, "session-row": true, selected: route().screen === "chat" && session.id === state.activeSessionId }} onClick={() => void openSession(space, session.id)} title={session.title || "Untitled conversation"}>
                  <Show when={session.kind === "research"} fallback={<span class="session-dot" />}><Icon name="research" size={11} class="kind-icon" /></Show><span class="session-name">{session.title || "Untitled conversation"}</span><Show when={running(session.id)}><span class="pulse" aria-label="running" /></Show>
                </button>
              }</For>
              <Show when={(space.sessions?.length ?? 0) > 60}><button class="tree-row session-row muted-row" onClick={() => void openSpace(space)}>All {space.sessions!.length} conversations</button></Show>
            </Show>
          </div></Show>
        </div>;
      }}</For>
    </nav>
    <nav class="workspace-nav" aria-label="Workspace"><For each={screens}>{(item) => <button classList={{ selected: route().screen === item.id }} aria-current={route().screen === item.id ? "page" : undefined} title={item.hint} onClick={() => { if (props.router.go(item.id)) props.onClose(); }}><Icon name={item.icon} size={16} /><span>{item.label}</span><Show when={item.id === "chat" && (state.snapshot?.tasks.length ?? 0) > 0}><span class="nav-badge">{state.snapshot!.tasks.length}</span></Show></button>}</For></nav>
    <div class="sidebar-footer"><span class="connection" title={`Host ${state.connection}`}><i classList={{ connected: state.connection === "connected" }} />{state.connection}</span><button class="icon-button" onClick={props.onTheme} aria-label={`Theme: ${props.theme}`} title={`Theme: ${props.theme}`}><Icon name={props.theme === "light" ? "sun" : "moon"} size={15} /></button><button class="icon-button danger" onClick={props.onDisconnect} aria-label="Disconnect" title="Disconnect"><Icon name="logout" size={15} /></button></div>
  </aside>;
}
