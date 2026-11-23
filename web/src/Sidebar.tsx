import { For, Show, createSignal } from "solid-js";
import type { TreeSpace } from "./console";
import { IconButton, Menu, type MenuItems } from "./kit";
import type { Router, Screen } from "./router";
import type { DugixStore } from "./state";
import { Icon, type IconName } from "./ui";

/** Every screen, for titles and the command palette. Only the first few sit in the sidebar. */
export const screens: { id: Screen; label: string; icon: IconName; hint: string }[] = [
  { id: "chat", label: "Chat", icon: "chat", hint: "The open conversation" },
  { id: "library", label: "Library", icon: "library", hint: "Files, apps and documents in this space" },
  { id: "research", label: "Research", icon: "research", hint: "Deep research runs and reports" },
  { id: "usage", label: "Usage", icon: "usage", hint: "Tokens, cost and tool health" },
  { id: "automation", label: "Automations", icon: "automation", hint: "Jobs, watches, swarm, skills and connectors" },
  { id: "agents", label: "Agents", icon: "agents", hint: "Fleet sessions and sub-agents" },
  { id: "settings", label: "Settings", icon: "settings", hint: "Preferences, providers and sync" },
];

const COLLAPSE_KEY = "dugix.collapsed-spaces";
function loadCollapsed(): Record<string, boolean> {
  try { return JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? "{}") as Record<string, boolean>; } catch { return {}; }
}
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const modKey = isMac ? "⌘" : "Ctrl ";

export function Sidebar(props: { store: DugixStore; router: Router; open: boolean; onClose: () => void; onCollapse: () => void; onDisconnect: () => void; onPalette: () => void; onHelp: () => void; theme: string; setTheme: (value: string) => void }) {
  const state = props.store.state;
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
  async function create() {
    const name = newName().trim();
    if (!name) { setCreating(false); return; }
    setCreateError("");
    try {
      await props.store.createSpace(name);
      setNewName(""); setCreating(false);
      // Creating switches to the space, and the snapshot knows that before the tree reloads.
      const id = state.snapshot?.active_space_name === name ? state.snapshot.active_space_id : state.tree.find((space) => space.name === name)?.id;
      if (id) { toggle(id, true); props.router.go("space", id); props.onClose(); }
    }
    catch (error) { setCreateError(error instanceof Error ? error.message : String(error)); }
  }
  function openSpace(space: TreeSpace) {
    toggle(space.id, true);
    if (props.router.go("space", space.id)) props.onClose();
  }
  async function openSession(space: TreeSpace, sessionId: string) {
    if (!props.router.go("chat")) return;
    props.onClose();
    await props.store.openSession(space.id, sessionId);
  }
  async function newChat(spaceId?: string) {
    if (!props.router.go("chat")) return;
    props.onClose();
    if (spaceId && !(await props.store.switchSpace(spaceId))) return;
    await props.store.command("NewSession");
  }
  const go = (screen: Screen, ...params: string[]) => { if (props.router.go(screen, ...params)) props.onClose(); };
  const tasks = () => state.snapshot?.tasks.length ?? 0;
  const accountItems = (): MenuItems => [
    { label: "Settings", icon: "settings", hint: `${modKey},`, onSelect: () => go("settings") },
    { label: "Usage", icon: "usage", onSelect: () => go("usage") },
    { label: "Automations", icon: "automation", onSelect: () => go("automation") },
    { label: "Agents", icon: "agents", onSelect: () => go("agents") },
    "divider",
    { label: "Theme", icon: props.theme === "light" ? "sun" : "moon", items: [
      { label: "System", checked: props.theme === "system", onSelect: () => props.setTheme("system") },
      { label: "Light", checked: props.theme === "light", onSelect: () => props.setTheme("light") },
      { label: "Dark", checked: props.theme === "dark", onSelect: () => props.setTheme("dark") },
    ] },
    { label: "Keyboard shortcuts", icon: "keyboard", hint: "?", onSelect: () => { props.onClose(); props.onHelp(); } },
    "divider",
    { label: "Disconnect", icon: "logout", danger: true, onSelect: props.onDisconnect },
  ];
  const navItem = (screen: Screen) => ({ selected: route().screen === screen });
  return <aside classList={{ sidebar: true, open: props.open }} aria-label="Sidebar">
    <div class="sidebar-top">
      <button class="wordmark" onClick={() => go("chat")} aria-label="Dugix home"><span class="brand-mark small" aria-hidden="true">D</span><span>Dugix</span></button>
      <IconButton label="Close sidebar" icon="sidebar" size={18} placement="right" onClick={() => (props.open ? props.onClose() : props.onCollapse())} />
    </div>
    <nav class="workspace-nav" aria-label="Workspace">
      <button class="nav-item" onClick={() => void newChat()}><Icon name="compose" size={17} /><span>New chat</span></button>
      <button class="nav-item" onClick={props.onPalette} aria-keyshortcuts={isMac ? "Meta+K" : "Control+K"}><Icon name="search" size={17} /><span>Search</span><kbd aria-hidden="true">{modKey}K</kbd></button>
      <button class="nav-item" classList={navItem("library")} aria-current={route().screen === "library" ? "page" : undefined} onClick={() => go("library")}><Icon name="library" size={17} /><span>Library</span></button>
      <button class="nav-item" classList={navItem("research")} aria-current={route().screen === "research" ? "page" : undefined} onClick={() => go("research")}><Icon name="research" size={17} /><span>Research</span></button>
    </nav>
    <div class="sidebar-scroll">
      <div class="tree-heading"><span id="spaces-heading">Spaces</span><IconButton label="Create space" icon="plus" size={15} class="small" onClick={() => { setCreating(!creating()); setCreateError(""); }} /></div>
      <Show when={creating()}><form class="space-create" onSubmit={(event) => { event.preventDefault(); void create(); }}><Icon name="folder" size={15} /><input aria-label="New space name" placeholder="Name the space, then Enter" value={newName()} onInput={(event) => setNewName(event.currentTarget.value)} onBlur={() => { if (!newName().trim()) setCreating(false); }} onKeyDown={(event) => { if (event.key === "Escape") { setCreating(false); setNewName(""); } }} ref={(element) => queueMicrotask(() => element.focus())} /></form><Show when={createError()}><p class="tree-error" role="alert">{createError()}</p></Show></Show>
      <nav class="space-tree" aria-label="Spaces and conversations">
        <For each={state.tree} fallback={<div class="tree-skeleton" aria-label="Loading spaces"><span /><span /><span /></div>}>{(space) => {
          const open = () => !isCollapsed(space.id);
          const selected = () => route().screen === "space" && route().params[0] === space.id;
          return <div class="tree-space" classList={{ active: space.active }}>
            <div class="tree-row space-row" classList={{ selected: selected() }}>
              <button class="tree-toggle" aria-label={`${open() ? "Collapse" : "Expand"} ${space.name}`} aria-expanded={open()} onClick={() => toggle(space.id)}><Icon name="chevron" size={12} class={open() ? "rot" : ""} /></button>
              <button class="tree-label" onClick={() => openSpace(space)} title={`Open the ${space.name} space`}><span class="tree-name">{space.name}</span><Show when={space.active}><span class="active-dot" title="Active space" /></Show></button>
              <IconButton class="tree-add small" label={`New conversation in ${space.name}`} tip="New chat here" icon="compose" size={14} onClick={() => void newChat(space.id)} />
            </div>
            <div class="tree-children" classList={{ open: open() }} role="group" aria-label={`${space.name} conversations`}><div class="tree-children-inner">
              <Show when={space.sessions} fallback={<button class="tree-row session-row muted-row" onClick={() => void props.store.switchSpace(space.id)}>Switch here to load conversations</button>}>
                  <For each={space.sessions!.slice(0, 60)} fallback={<p class="empty-small">No conversations yet</p>}>{(session) =>
                    <button classList={{ "tree-row": true, "session-row": true, selected: route().screen === "chat" && session.id === state.activeSessionId }} aria-current={route().screen === "chat" && session.id === state.activeSessionId ? "page" : undefined} onClick={() => void openSession(space, session.id)} title={session.title || "Untitled conversation"}>
                      <span class="session-name">{session.title || "Untitled conversation"}</span><Show when={session.kind === "research"}><Icon name="research" size={12} class="kind-icon" /></Show><Show when={running(session.id)}><span class="pulse" aria-label="running" /></Show>
                    </button>
                  }</For>
                  <Show when={(space.sessions?.length ?? 0) > 60}><button class="tree-row session-row muted-row" onClick={() => openSpace(space)}>All {space.sessions!.length} conversations</button></Show>
              </Show>
            </div></div>
          </div>;
        }}</For>
      </nav>
    </div>
    <div class="sidebar-footer">
      <Menu label="Account and settings" placement="top-start" triggerClass="account-button" class="account-menu" items={accountItems()} trigger={<>
        <span class="account-avatar" aria-hidden="true">D</span>
        <span class="account-text"><strong>Dugix host</strong><small><i classList={{ connected: state.connection === "connected" }} />{state.connection === "connected" ? (tasks() ? `${tasks()} running` : "Connected") : state.connection === "connecting" ? "Connecting…" : "Offline"}</small></span>
        <Icon name="dots" size={16} class="account-more" />
      </>} />
    </div>
  </aside>;
}
