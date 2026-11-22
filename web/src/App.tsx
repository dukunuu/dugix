import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { AgentsPage } from "./AgentsPage";
import { DugixApi } from "./api";
import { AutomationPage } from "./AutomationPage";
import { ChatScreen, ConversationMenu } from "./Chat";
import { webCommands } from "./Composer";
import { knownDevices, rememberDevice } from "./devices";
import type { KnownDevice } from "./devices";
import { MediaContext } from "./MarkdownContent";
import { ResearchPage } from "./Research";
import { createRouter, type Router, type Screen } from "./router";
import { SettingsPage } from "./Settings";
import { Sidebar, screens } from "./Sidebar";
import { SpacePage } from "./SpacePage";
import { createDugixStore, type DugixStore } from "./state";
import { ToolsPage } from "./ToolsPage";
import { Icon, type IconName } from "./ui";
import { pinLatestPanel } from "./LivePanel";
import { loadPins, savePin, type HarpoonPin } from "./harpoon";

const configuredUrl = import.meta.env.VITE_DUGIX_URL as string | undefined;
const configuredToken = import.meta.env.VITE_DUGIX_TOKEN as string | undefined;

function savedUrl() { return configuredUrl ?? sessionStorage.getItem("dugix.url") ?? window.location.origin; }
function savedToken() { return configuredToken ?? sessionStorage.getItem("dugix.token") ?? ""; }

const THEME_KEY = "dugix.theme";
function loadTheme() { try { return localStorage.getItem(THEME_KEY) ?? "system"; } catch { return "system"; } }

export function App() {
  const [url, setUrl] = createSignal(savedUrl());
  const [token, setToken] = createSignal(savedToken());
  const [connected, setConnected] = createSignal(false);
  const [connecting, setConnecting] = createSignal(false);
  const [connectError, setConnectError] = createSignal("");
  const [discovered, setDiscovered] = createSignal(false);
  const [rememberAccess, setRememberAccess] = createSignal(false);
  const [known, setKnown] = createSignal<KnownDevice[]>(knownDevices());
  const [store, setStore] = createSignal<DugixStore>();
  const [theme, setThemeSignal] = createSignal(loadTheme());
  function setTheme(value: string) {
    const next = ["light", "dark", "system"].includes(value) ? value : "system";
    setThemeSignal(next);
    try { localStorage.setItem(THEME_KEY, next); } catch { /* per-browser preference */ }
  }
  createEffect(() => { if (theme() === "system") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = theme(); });

  async function connect(candidateUrl = url(), candidateToken = token(), remember = rememberAccess()) {
    const hostUrl = candidateUrl.trim();
    const hostToken = candidateToken.trim();
    if (!hostUrl || !hostToken) return false;
    setConnecting(true); setConnectError("");
    try {
      const api = new DugixApi(hostUrl, hostToken);
      const [discovery] = await Promise.all([api.discovery(), api.snapshot()]);
      sessionStorage.setItem("dugix.url", hostUrl);
      sessionStorage.setItem("dugix.token", hostToken);
      setKnown(rememberDevice({ hostId: discovery.host_id, name: discovery.product, url: hostUrl, token: remember ? hostToken : undefined, version: discovery.version, lastSeen: new Date().toISOString() }));
      const next = createDugixStore(api);
      setStore(next); next.start(); setConnected(true);
      return true;
    } catch (error) {
      setConnectError(error instanceof Error ? error.message : String(error));
      return false;
    } finally { setConnecting(false); }
  }
  async function reconnectKnownDevices(devices: KnownDevice[]) {
    for (const device of devices) { if (device.token && await connect(device.url, device.token, true)) return; }
  }
  onMount(() => {
    // Public discovery needs no token; the form already points at this origin.
    void new DugixApi(savedUrl(), "").discovery().then((host) => setDiscovered(host.product === "dugix")).catch(() => undefined);
    const currentToken = savedToken();
    if (currentToken) void connect(savedUrl(), currentToken, false);
    else void reconnectKnownDevices(known());
  });
  onCleanup(() => store()?.stop());

  return <Show when={connected() && store()} fallback={
    <ConnectScreen discovered={discovered()} url={url()} token={token()} setUrl={setUrl} setToken={setToken} onConnect={() => void connect()} connecting={connecting()} error={connectError()} remember={rememberAccess()} setRemember={setRememberAccess} devices={known()} onReconnect={(device) => { setUrl(device.url); if (device.token) setToken(device.token); void connect(device.url, device.token ?? "", Boolean(device.token)); }} />
  }>{(active) => <Shell store={active()} theme={theme()} setTheme={setTheme} onDisconnect={() => { active().stop(); sessionStorage.removeItem("dugix.token"); setToken(""); setConnected(false); setStore(undefined); }} />}</Show>;
}

function ConnectScreen(props: { discovered: boolean; url: string; token: string; setUrl: (value: string) => void; setToken: (value: string) => void; onConnect: () => void; connecting: boolean; error: string; remember: boolean; setRemember: (value: boolean) => void; devices: KnownDevice[]; onReconnect: (device: KnownDevice) => void }) {
  return <main class="connect-screen">
    <section class="connect-card">
      <div class="brand-mark">D</div>
      <p class="eyebrow">LOCAL-FIRST INTELLIGENCE</p>
      <h1>Dugix Chat</h1>
      <p class="muted">Connect to your host. The token stays in this browser session unless you choose to remember access.</p>
      <Show when={props.devices.length > 0}><div class="known-devices"><p class="eyebrow">PREVIOUS HOSTS</p><For each={props.devices}>{(device) => <button class="known-device" onClick={() => props.onReconnect(device)}><span class="device-status" classList={{ on: Boolean(device.token) }} /><span><strong>{device.name}</strong><small>{device.url}</small></span><Icon name="external" size={14} /></button>}</For></div></Show>
      <Show when={props.discovered}><p class="discovered"><span class="device-status on" /> Dugix host found at this address.</p></Show>
      <form onSubmit={(event) => { event.preventDefault(); props.onConnect(); }}>
        <label>Host URL<input value={props.url} onInput={(event) => props.setUrl(event.currentTarget.value)} placeholder="http://127.0.0.1:8643" /></label>
        <label>Host token<input type="password" value={props.token} onInput={(event) => props.setToken(event.currentTarget.value)} placeholder="Bearer token" /></label>
        <label class="remember-access"><input type="checkbox" checked={props.remember} onChange={(event) => props.setRemember(event.currentTarget.checked)} /> Remember access on this browser</label>
        <Show when={props.error}><p class="connect-error" role="alert">{props.error}</p></Show>
        <button class="primary-button" type="submit" disabled={props.connecting}>{props.connecting ? "Connecting…" : "Connect"}</button>
      </form>
      <p class="hint">Run <code>dugix host</code> to start the local daemon.</p>
    </section>
  </main>;
}

interface Toast { id: number; text: string }

function Shell(props: { store: DugixStore; theme: string; setTheme: (value: string) => void; onDisconnect: () => void }) {
  const store = props.store;
  const state = store.state;
  const router = createRouter(() => store.canNavigate());
  onCleanup(() => router.dispose());
  const [composer, setComposer] = createSignal("");
  const [sidebar, setSidebar] = createSignal(false);
  const [palette, setPalette] = createSignal(false);
  const [help, setHelp] = createSignal(false);
  const [localPins, setLocalPins] = createSignal<(HarpoonPin | null)[]>(loadPins());
  const [viewImage, setViewImage] = createSignal<{ src: string; name: string }>();
  const spaceOf = (sessionId: string) => state.tree.find((space) => space.sessions?.some((session) => session.id === sessionId))?.id ?? state.recent.find((recent) => recent.id === sessionId)?.space_id;
  /** Host pins when the host shares them with the terminal; this browser's otherwise. */
  const pins = createMemo<(HarpoonPin | null)[]>(() => {
    const shared = state.console?.harpoon;
    if (!shared) return localPins();
    return Array.from({ length: 9 }, (_, index) => { const id = shared[index]; const space = id ? spaceOf(id) : undefined; return id && space ? { spaceId: space, sessionId: id } : null; });
  });
  async function jumpPin(slot: number) {
    const pin = pins()[slot - 1];
    if (!pin) { toast(`Harpoon slot ${slot} is empty — pin a chat with /harpoon pin ${slot}.`); return; }
    if (router.go("chat")) await store.openSession(pin.spaceId, pin.sessionId);
  }
  async function pinCurrent(slot: number) {
    const session = state.activeSessionId; const space = state.snapshot?.active_space_id;
    if (!session || !space) { toast("Nothing to pin yet — open a chat first."); return; }
    if (state.console?.harpoon) {
      try { await store.consoleRequest("harpoon", { slot, session_id: session }); }
      catch (error) { toast(error instanceof Error ? error.message : String(error)); return; }
    } else setLocalPins(savePin(slot, { spaceId: space, sessionId: session }));
    toast(`Pinned to Harpoon slot ${slot}.`);
  }
  async function showImage(target: string) {
    if (/^https:\/\//i.test(target)) { setViewImage({ src: target, name: target }); return; }
    const space = state.snapshot?.active_space_id; if (!space) return;
    const name = target.replace(/^.*[\\/]/, "");
    try { const blob = await store.api.binary(`/v1/media/blob?${new URLSearchParams({ space_id: space, kind: "image", name })}`); setViewImage({ src: URL.createObjectURL(blob), name }); }
    catch (error) { toast(error instanceof Error ? error.message : String(error)); }
  }
  const [toasts, setToasts] = createSignal<Toast[]>([]);
  const route = () => router.route();
  let toastId = 0;
  function toast(text: string) {
    const id = ++toastId;
    setToasts((list) => [...list.slice(-3), { id, text }]);
    window.setTimeout(() => setToasts((list) => list.filter((entry) => entry.id !== id)), 4200);
  }
  let seenStatus = state.statusRevision;
  createEffect(() => { const revision = state.statusRevision; if (revision !== seenStatus) { seenStatus = revision; if (state.status) toast(state.status); } });
  createEffect(() => { const update = state.composerUpdate; if (update) setComposer(update.text); });
  createEffect(() => { if (state.loginRequested) router.go("settings", "providers"); });
  const onKey = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setPalette((value) => !value); }
    // Alt + 1–9 jumps to a harpoon slot, Alt + Shift + 1–9 pins the open chat there.
    if (event.altKey && !event.metaKey && !event.ctrlKey && /^Digit[1-9]$/.test(event.code)) { event.preventDefault(); const slot = Number(event.code.slice(5)); if (event.shiftKey) void pinCurrent(slot); else void jumpPin(slot); }
  };
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));

  const activeSession = createMemo(() => state.snapshot?.sessions.find((session) => session.id === state.activeSessionId));
  const lastReply = () => { const list = state.activeSessionId ? state.messages[state.activeSessionId] ?? [] : []; return [...list].reverse().find((message) => message.role === "assistant")?.content; };
  async function copyLast() { const text = lastReply(); if (!text) { toast("No reply to copy yet."); return; } try { await navigator.clipboard.writeText(text); toast("Copied the last reply."); } catch { toast("Clipboard unavailable."); } }

  /** Route a command the terminal would show as a popup to the matching browser screen. */
  function openFrontend(command: unknown) {
    const [name, value] = typeof command === "string" ? [command, null] : command && typeof command === "object" ? Object.entries(command)[0] ?? ["", null] : ["", null];
    const field = (key: string) => value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
    switch (name) {
      case "OpenSessionPicker": setPalette(true); break;
      case "Harpoon": {
        const action = field("action");
        if (action && typeof action === "object" && "Jump" in action) void jumpPin(Number((action as { Jump: number }).Jump));
        else if (action && typeof action === "object" && "Pin" in action) void pinCurrent(Number((action as { Pin: number }).Pin));
        else setPalette(true);
        break;
      }
      case "OpenSpacePicker": router.go("space", state.snapshot?.active_space_id); break;
      case "OpenModelPicker": router.go("chat"); store.openModelPicker(); break;
      case "OpenLogin": case "ConfigureLocal": router.go("settings", "providers"); break;
      case "OpenSettings": router.go("settings"); break;
      case "SetTheme": props.setTheme(String(field("mode") || "system").replace("auto", "system")); break;
      case "SetKeymap": case "SetMotion": {
        const key = name === "SetKeymap" ? "keymap" : "motion";
        const requested = String(field("mode") ?? "").trim();
        const current = key === "keymap" ? (state.console?.keymap === "vim" ? "vim" : "standard") : (state.console?.motion === false ? "off" : "on");
        const value = requested || (key === "keymap" ? (current === "vim" ? "standard" : "vim") : (current === "on" ? "off" : "on"));
        void store.consoleRequest("pref", { key, value }).catch((error) => toast(String(error)));
        break;
      }
      case "PinPanel": void pinLatestPanel((field("name") as string | null) ?? undefined).then((ok) => { if (!ok) toast("No interactive panel on screen to pin."); }); break;
      case "OpenCopyMenu": void copyLast(); break;
      case "OpenSwarm": router.go("automation", "swarm"); break;
      case "OpenSkills": router.go("automation", "skills"); break;
      case "OpenConnectors": router.go("automation", "connectors"); break;
      case "OpenJobForm": case "OpenJobs": case "Watch": router.go("automation", name === "Watch" ? "watches" : "jobs"); break;
      case "OpenFiles": router.go("tools", "files"); break;
      case "OpenImage": void showImage(String(field("target") ?? "")); break;
      case "OpenApps": router.go("tools", "apps"); break;
      case "OpenStudio": { const deck = field("deck"); router.go("tools", "library", typeof deck === "string" && deck ? deck : undefined); break; }
      case "OpenLibrary": router.go("tools", "library"); break;
      case "OpenUsage": router.go("tools", "usage"); break;
      case "Harness": router.go("tools", "harness"); break;
      case "OpenAgents": case "Fleet": router.go("agents"); break;
      case "Memory": router.go("space", state.snapshot?.active_space_id, "memory"); break;
      case "OpenHelp": setHelp(true); break;
      case "Queue": toast(`${(state.console?.queued ?? []).length} messages queued.`); break;
      case "Quit": if (store.canNavigate()) props.onDisconnect(); break;
      default: break;
    }
  }

  async function runSlash(text: string) {
    const [word, ...rest] = text.slice(1).trim().split(/\s+/);
    if (word === "theme") { props.setTheme(rest[0] ?? (props.theme === "light" ? "dark" : "light")); return true; }
    if (word === "copy") { await copyLast(); return true; }
    if (word === "help") { setHelp(true); return true; }
    const result = await store.runLine(text);
    if (result === undefined) return legacySlash(text, store, openFrontend);
    if (result.command === null) return false;
    if (result.frontend) openFrontend(result.command);
    else if (result.command === "OpenJobs") router.go("automation", "jobs");
    return true;
  }

  async function send() {
    const text = composer().trim();
    if (!text) return;
    setComposer("");
    if (text.startsWith("/") && !text.startsWith("//")) { if (!await runSlash(text)) setComposer(text); return; }
    if (!await store.command({ Send: { text: text.startsWith("//") ? text.slice(1) : text } })) setComposer(text);
  }

  const title = createMemo(() => {
    const screen = route().screen;
    if (screen === "chat") return { eyebrow: state.snapshot?.active_space_name ?? "CONVERSATION", title: activeSession()?.title || "New conversation" };
    if (screen === "space") return { eyebrow: "SPACE", title: state.tree.find((space) => space.id === route().params[0])?.name ?? "Space" };
    return { eyebrow: "WORKSPACE", title: screens.find((entry) => entry.id === screen)?.label ?? "" };
  });

  return <MediaContext.Provider value={{ api: store.api, space: () => state.snapshot?.active_space_id, showReasoning: () => state.snapshot?.settings.show_reasoning ?? false }}><div class="app-shell" classList={{ "hide-hints": state.snapshot?.settings.hide_hints, "hide-stats": state.snapshot?.settings.show_stats === false, "no-motion": state.console?.motion === false }}>
    <Show when={sidebar()}><button class="scrim" aria-label="Close sidebar overlay" onClick={() => setSidebar(false)} /></Show>
    <Sidebar store={store} router={router} open={sidebar()} onClose={() => setSidebar(false)} onDisconnect={() => { if (store.canNavigate()) props.onDisconnect(); }} onPalette={() => setPalette(true)} theme={props.theme} onTheme={() => props.setTheme(props.theme === "light" ? "dark" : props.theme === "dark" ? "system" : "light")} />
    <main class="main">
      <header class="topbar" classList={{ slim: route().screen !== "chat" }}>
        <button class="icon-button mobile-only" onClick={() => setSidebar(true)} aria-label="Open sidebar"><Icon name="menu" size={18} /></button>
        <div class="title-block"><span class="eyebrow">{title().eyebrow.toUpperCase()}</span><h2>{title().title}</h2></div>
        <div class="top-actions">
          <Show when={(state.snapshot?.tasks.length ?? 0) > 0}><span class="task-count"><span class="spinner" />{state.snapshot!.tasks.length} running</span></Show>
          <Show when={state.connection !== "connected"}><span class="connection"><i />{state.connection}</span></Show>
          <Show when={route().screen === "chat" && state.activeSessionId}><ConversationMenu store={store} /></Show>
        </div>
      </header>
      <Show when={route().screen === "chat"}><ChatScreen store={store} composer={composer()} setComposer={setComposer} onSend={() => void send()} showReasoning={state.snapshot?.settings.show_reasoning ?? false} /></Show>
      <Show when={route().screen === "space"}><SpacePage store={store} router={router} spaceId={route().params[0]} tab={route().params[1]} /></Show>
      <Show when={route().screen === "tools"}><ToolsPage store={store} router={router} tab={route().params[0]} item={route().params[1]} onAttach={(markdown) => { if (router.go("chat")) setComposer(`${composer()}${composer() ? "\n" : ""}${markdown}`); }} onDiscuss={(text) => { if (router.go("chat")) setComposer(text); }} /></Show>
      <Show when={route().screen === "automation"}><AutomationPage store={store} router={router} tab={route().params[0]} /></Show>
      <Show when={route().screen === "agents"}><AgentsPage store={store} /></Show>
      <Show when={route().screen === "research"}><ResearchPage store={store} sessionId={state.activeSessionId} /></Show>
      <Show when={route().screen === "settings"}><SettingsPage store={store} router={router} section={route().params[0]} theme={props.theme} setTheme={props.setTheme} /></Show>
    </main>
    <Show when={palette()}><CommandPalette store={store} router={router} pins={pins()} onJump={(slot) => void jumpPin(slot)} onClose={() => setPalette(false)} onCommand={(name) => { router.go("chat"); setComposer(`/${name} `); }} /></Show>
    <Show when={viewImage()}>{(image) => <div class="modal-backdrop" role="presentation" onClick={(event) => { if (event.target === event.currentTarget) { if (image().src.startsWith("blob:")) URL.revokeObjectURL(image().src); setViewImage(undefined); } }}><figure class="image-viewer" role="dialog" aria-label={image().name}><img src={image().src} alt={image().name} /><figcaption>{image().name}<button class="icon-button" aria-label="Close image" onClick={() => setViewImage(undefined)}><Icon name="close" size={14} /></button></figcaption></figure></div>}</Show>
    <Show when={help()}><HelpModal store={store} onClose={() => setHelp(false)} /></Show>
    <div class="toasts" aria-live="polite"><For each={toasts()}>{(entry) => <div class="toast" role="status">{entry.text}<button class="icon-button" aria-label="Dismiss" onClick={() => setToasts((list) => list.filter((item) => item.id !== entry.id))}><Icon name="close" size={12} /></button></div>}</For></div>
  </div></MediaContext.Provider>;
}

interface PaletteItem { group: string; label: string; detail?: string; icon: IconName; run: () => void }

function CommandPalette(props: { store: DugixStore; router: Router; pins: (HarpoonPin | null)[]; onJump: (slot: number) => void; onClose: () => void; onCommand: (name: string) => void }) {
  const [query, setQuery] = createSignal("");
  const [cursor, setCursor] = createSignal(0);
  onMount(() => { if (!props.store.state.commands) void props.store.loadCommands(); });
  const items = createMemo<PaletteItem[]>(() => {
    const close = (action: () => void) => () => { action(); props.onClose(); };
    const out: PaletteItem[] = [];
    const titles = new Map(props.store.state.tree.flatMap((space) => (space.sessions ?? []).map((session) => [session.id, { title: session.title, space: space.name }] as const)));
    for (const recent of props.store.state.recent) titles.set(recent.id, { title: recent.title, space: recent.space });
    props.pins.forEach((pin, index) => { if (pin) { const known = titles.get(pin.sessionId); out.push({ group: "Harpoon", label: `${index + 1}  ${known?.title || "Pinned conversation"}`, detail: known?.space, icon: "star", run: close(() => props.onJump(index + 1)) }); } });
    for (const recent of props.store.state.recent) out.push({ group: "Recent", label: recent.title || "Untitled conversation", detail: recent.space, icon: "chat", run: close(() => { if (props.router.go("chat")) void props.store.openSession(recent.space_id, recent.id); }) });
    for (const space of props.store.state.tree) {
      for (const session of space.sessions ?? []) out.push({ group: "Conversations", label: session.title || "Untitled conversation", detail: space.name, icon: session.kind === "research" ? "research" : "chat", run: close(() => { if (props.router.go("chat")) void props.store.openSession(space.id, session.id); }) });
    }
    for (const space of props.store.state.tree) out.push({ group: "Spaces", label: space.name, detail: `${space.sessions?.length ?? "?"} conversations`, icon: "folder", run: close(() => props.router.go("space", space.id)) });
    const pages: [string, Screen, string | undefined, IconName][] = [["Chat", "chat", undefined, "chat"], ["Research", "research", undefined, "research"], ["Files", "tools", "files", "files"], ["Apps", "tools", "apps", "apps"], ["Library", "tools", "library", "library"], ["Usage", "tools", "usage", "usage"], ["Harness", "tools", "harness", "harness"], ["Jobs", "automation", "jobs", "play"], ["Watches", "automation", "watches", "eye"], ["Swarm", "automation", "swarm", "agents"], ["Skills", "automation", "skills", "sparkle"], ["Connectors", "automation", "connectors", "plug"], ["Agents", "agents", undefined, "agents"], ["Settings", "settings", undefined, "settings"], ["Providers", "settings", "providers", "plug"], ["Sync and devices", "settings", "sync", "globe"]];
    for (const [label, screen, tab, icon] of pages) out.push({ group: "Go to", label, icon, run: close(() => props.router.go(screen, tab)) });
    for (const command of [...(props.store.state.commands?.commands ?? []), ...webCommands]) out.push({ group: "Commands", label: `/${command.name}`, detail: command.desc, icon: "terminal", run: close(() => props.onCommand(command.name)) });
    return out;
  });
  const filtered = createMemo(() => {
    const words = query().toLowerCase().split(/\s+/).filter(Boolean);
    const list = words.length ? items().filter((item) => item.group !== "Recent" && words.every((word) => `${item.label} ${item.detail ?? ""} ${item.group}`.toLowerCase().includes(word))) : items().filter((item) => item.group !== "Commands" && (item.group !== "Conversations" || !props.store.state.recent.length)).slice(0, 50);
    return list.slice(0, 60);
  });
  createEffect(() => { query(); setCursor(0); });
  let list!: HTMLDivElement;
  createEffect(() => { const index = cursor(); queueMicrotask(() => list?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" })); });
  function onKey(event: KeyboardEvent) {
    if (event.key === "Escape") { event.preventDefault(); props.onClose(); }
    else if (event.key === "ArrowDown") { event.preventDefault(); setCursor((value) => Math.min(filtered().length - 1, value + 1)); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setCursor((value) => Math.max(0, value - 1)); }
    else if (event.key === "Enter") { event.preventDefault(); filtered()[cursor()]?.run(); }
  }
  return <div class="modal-backdrop top" role="presentation" onClick={(event) => event.target === event.currentTarget && props.onClose()}>
    <section class="palette" role="dialog" aria-modal="true" aria-label="Search everything" onKeyDown={onKey}>
      <div class="picker-search"><Icon name="search" size={16} /><input aria-label="Search everything" placeholder="Jump to a conversation, space, screen or command…" value={query()} onInput={(event) => setQuery(event.currentTarget.value)} ref={(element) => queueMicrotask(() => element.focus())} /><kbd>esc</kbd></div>
      <div class="palette-list" ref={list} role="listbox">
        <For each={filtered()} fallback={<p class="picker-empty">Nothing matches.</p>}>{(item, index) => <>
          <Show when={index() === 0 || filtered()[index() - 1].group !== item.group}><div class="picker-group-label">{item.group}</div></Show>
          <button role="option" data-index={index()} aria-selected={cursor() === index()} classList={{ "palette-row": true, active: cursor() === index() }} onMouseEnter={() => setCursor(index())} onClick={item.run}><Icon name={item.icon} size={15} /><span class="palette-label">{item.label}</span><Show when={item.detail}><span class="palette-detail">{item.detail}</span></Show></button>
        </>}</For>
      </div>
    </section>
  </div>;
}

function HelpModal(props: { store: DugixStore; onClose: () => void }) {
  onMount(() => { if (!props.store.state.commands) void props.store.loadCommands(); });
  const keys = [["Ctrl/Cmd + K", "Search conversations, spaces, screens and commands"], ["Alt + 1–9", "Jump to a harpoon slot (Alt + Shift pins the open chat)"], ["Ctrl/Cmd + /", "Switch model"], ["/", "Command menu in the composer; Tab completes"], ["Shift + Enter", "New line"], ["y / a / n", "Answer a tool approval"], ["//text", "Send a message that starts with a slash"]];
  return <div class="modal-backdrop" role="presentation" onClick={(event) => event.target === event.currentTarget && props.onClose()} onKeyDown={(event) => event.key === "Escape" && props.onClose()}>
    <section class="modal wide" role="dialog" aria-modal="true" aria-label="Keys and commands"><header><div><span class="eyebrow">HELP</span><h2>Keys and commands</h2></div><button class="icon-button" onClick={props.onClose} aria-label="Close help" ref={(element) => queueMicrotask(() => element.focus())}><Icon name="close" /></button></header>
      <div class="modal-body"><div class="keys-grid"><For each={keys}>{([key, text]) => <div><kbd>{key}</kbd><span>{text}</span></div>}</For></div>
        <div class="command-table"><For each={[...(props.store.state.commands?.commands ?? []), ...webCommands]}>{(command) => <div><code>/{command.name}</code><span>{command.desc}</span></div>}</For></div></div>
    </section>
  </div>;
}

/** Hosts without `/v1/console/run` understand only a few command shapes. */
async function legacySlash(text: string, store: DugixStore, open: (command: unknown) => void) {
  const [command, ...rest] = text.slice(1).trim().split(/\s+/);
  const value = rest.join(" ");
  const commands: Record<string, unknown> = { new: "NewSession", compact: "Compact", cancel: { Cancel: { task: null } }, research: { RunResearch: { topic: value, gated: true } }, incognito: { Incognito: { on: value !== "off" } }, retry: "Retry", undo: "Undo", export: "Export" };
  if (command === "model" && value) commands.model = { SetModel: { id: value } };
  const views: Record<string, unknown> = { usage: "OpenUsage", files: { OpenFiles: { tab: "Files" } }, apps: "OpenApps", config: "OpenSettings", model: "OpenModelPicker", swarm: "OpenSwarm", skills: "OpenSkills", login: "OpenLogin", jobs: "OpenJobs" };
  if (commands[command]) return store.command(commands[command]);
  if (views[command]) { open(views[command]); return true; }
  return store.command({ Send: { text } });
}
