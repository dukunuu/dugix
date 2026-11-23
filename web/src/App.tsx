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
import { createRouter, type Route, type Router, type Screen } from "./router";
import { SettingsPage } from "./Settings";
import { Sidebar, modKey, screens } from "./Sidebar";
import { SpacePage } from "./SpacePage";
import { createDugixStore, type DugixStore } from "./state";
import { LibraryPage, UsagePage } from "./Library";
import { IconButton, Modal } from "./kit";
import { Icon, type IconName } from "./ui";
import { pinLatestPanel } from "./LivePanel";
import { loadPins, savePin, type HarpoonPin } from "./harpoon";
import { isAmbientStatus, type StatusTone } from "./status";
import { createToaster, ToastViewport } from "./Toaster";
import { StudioPanel, type StudioRequest } from "./StudioPanel";
import { activity, commentTurn, focusFrom, focusLine, sameFocus, spacePath, type LinkMessage, type StudioFocus } from "./studio-link";

const configuredUrl = import.meta.env.VITE_DUGIX_URL as string | undefined;
const configuredToken = import.meta.env.VITE_DUGIX_TOKEN as string | undefined;

function savedUrl() { return configuredUrl ?? sessionStorage.getItem("dugix.url") ?? window.location.origin; }
function savedToken() { return configuredToken ?? sessionStorage.getItem("dugix.token") ?? ""; }

const THEME_KEY = "dugix.theme";
const SIDEBAR_KEY = "dugix.sidebar-collapsed";
function loadFlag(key: string) { try { return localStorage.getItem(key) === "1"; } catch { return false; } }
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
  const mediaQuery = window.matchMedia("(prefers-color-scheme: light)");
  const [systemLight, setSystemLight] = createSignal(mediaQuery.matches);
  const onMediaChange = (event: MediaQueryListEvent) => setSystemLight(event.matches);
  mediaQuery.addEventListener("change", onMediaChange);
  onCleanup(() => mediaQuery.removeEventListener("change", onMediaChange));
  function setTheme(value: string) {
    const next = ["light", "dark", "system"].includes(value) ? value : "system";
    setThemeSignal(next);
    try { localStorage.setItem(THEME_KEY, next); } catch { /* per-browser preference */ }
  }
  createEffect(() => {
    const current = theme();
    if (current === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = current;
    const isLight = current === "light" || (current === "system" && systemLight());
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) meta.content = isLight ? "#ffffff" : "#1a1a1c";
  });

  let discoveryGen = 0;
  function probeHost(targetUrl: string) {
    const trimmed = targetUrl.trim();
    const gen = ++discoveryGen;
    setDiscovered(false);
    if (!trimmed) return;
    // Public discovery needs no token.
    void new DugixApi(trimmed, "").discovery()
      .then((host) => { if (gen === discoveryGen) setDiscovered(host.product === "dugix"); })
      .catch(() => { if (gen === discoveryGen) setDiscovered(false); });
  }
  let probeTimer = 0;
  createEffect(() => {
    const current = url();
    window.clearTimeout(probeTimer);
    if (connected()) return;
    probeTimer = window.setTimeout(() => probeHost(current), 240);
  });
  onCleanup(() => window.clearTimeout(probeTimer));

  async function connect(candidateUrl = url(), candidateToken = token(), remember = rememberAccess()) {
    const hostUrl = candidateUrl.trim();
    const hostToken = candidateToken.trim();
    if (!hostUrl) { setConnectError("Enter a host URL."); return false; }
    if (!hostToken) { setConnectError("Enter the host bearer token."); return false; }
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
    probeHost(savedUrl());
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
  const [showToken, setShowToken] = createSignal(false);
  return <main class="connect-screen">
    <section class="connect-card">
      <div class="brand-mark" aria-hidden="true">D</div>
      <h1>Welcome to Dugix</h1>
      <p class="muted">Connect to the Dugix host on your computer to pick up where you left off.</p>
      <Show when={props.devices.length > 0}><div class="known-devices"><p class="eyebrow">Recent hosts</p><For each={props.devices}>{(device) => <button class="known-device" onClick={() => props.onReconnect(device)}><span class="device-status" classList={{ on: Boolean(device.token) }} /><span><strong>{device.name}</strong><small>{device.url}</small></span><Icon name="external" size={14} /></button>}</For></div></Show>
      <Show when={props.discovered}><p class="discovered"><span class="device-status on" /> Dugix host found at this address.</p></Show>
      <form onSubmit={(event) => { event.preventDefault(); props.onConnect(); }}>
        <label>Host URL<input value={props.url} onInput={(event) => props.setUrl(event.currentTarget.value)} placeholder="http://127.0.0.1:8643" /></label>
        <label>Host token<div class="token-field"><input type={showToken() ? "text" : "password"} value={props.token} onInput={(event) => props.setToken(event.currentTarget.value)} placeholder="Bearer token" /><button type="button" class="icon-button small token-toggle" aria-label={showToken() ? "Hide token" : "Show token"} aria-pressed={showToken()} onClick={() => setShowToken((value) => !value)}><Icon name={showToken() ? "eyeOff" : "eye"} size={15} /></button></div></label>
        <label class="remember-access"><input type="checkbox" checked={props.remember} onChange={(event) => props.setRemember(event.currentTarget.checked)} /> Remember access on this browser</label>
        <Show when={props.error}><p class="connect-error" role="alert">{props.error}</p></Show>
        <button class="primary-button" type="submit" disabled={props.connecting}><Show when={props.connecting} fallback="Connect"><span class="spinner" /> Connecting…</Show></button>
      </form>
      <p class="hint">No host yet? Run <code>dugix host</code> in a terminal; it prints the token.</p>
    </section>
  </main>;
}



function Shell(props: { store: DugixStore; theme: string; setTheme: (value: string) => void; onDisconnect: () => void }) {
  const store = props.store;
  const state = store.state;
  const router = createRouter(() => store.canNavigate());
  onCleanup(() => router.dispose());
  const [composer, setComposer] = createSignal("");
  const [sidebar, setSidebar] = createSignal(false);
  const [collapsed, setCollapsedSignal] = createSignal(loadFlag(SIDEBAR_KEY));
  const setCollapsed = (value: boolean) => { setCollapsedSignal(value); try { localStorage.setItem(SIDEBAR_KEY, value ? "1" : "0"); } catch { /* per-browser convenience */ } };
  const typing = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
  const [palette, setPalette] = createSignal(false);
  const [help, setHelp] = createSignal(false);
  const [localPins, setLocalPins] = createSignal<(HarpoonPin | null)[]>(loadPins());
  const [viewImage, setViewImage] = createSignal<{ src: string; name: string }>();
  const [studio, setStudio] = createSignal<StudioRequest>();
  let studioNonce = 0;
  // The studio's link, as in the terminal: what you are looking at, told once per change.
  const [studioFocus, setStudioFocus] = createSignal<StudioFocus | null>(null);
  let studioTold: StudioFocus | null = null;
  const slideOrder = new Map<string, string[]>();
  async function slideNumber(path: string, slide: string) {
    const relative = spacePath(path);
    if (!slideOrder.has(relative)) {
      try { slideOrder.set(relative, (await store.api.request<{ slides?: { id: string }[] }>(`/v1/console/studio?path=${encodeURIComponent(relative)}`)).slides?.map((entry) => entry.id) ?? []); }
      catch { slideOrder.set(relative, []); }
    }
    const index = slideOrder.get(relative)!.indexOf(slide);
    return index >= 0 ? index + 1 : undefined;
  }
  async function withStudioContext(text: string) {
    const focus = studioFocus();
    if (!studio() || !focus || sameFocus(focus, studioTold)) return text;
    const line = focusLine(focus, focus.kind === "deck" ? await slideNumber(focus.path, focus.where) : undefined);
    studioTold = focus;
    return line ? `${text}\n\n${line}` : text;
  }
  /** A comment asked of Dugix: a chat turn, with "working" then "done" on its thread. */
  const pendingTurns = new Map<string, { path: string; thread: string; sent: number; reply: (message: LinkMessage) => void }>();
  let turnTimer: number | undefined;
  async function onStudioLink(message: LinkMessage, reply: (message: LinkMessage) => void) {
    const focus = focusFrom(message);
    if (focus) { slideOrder.clear(); setStudioFocus(focus); return; }
    const number = message.type === "Comment" && message.slide ? await slideNumber(message.path ?? message.deck_path ?? "", message.slide) : undefined;
    const turn = commentTurn(message, number);
    if (!turn) return;
    reply(activity(turn.path, turn.thread, "working"));
    if (!await store.command({ Send: { text: turn.text } })) { reply(activity(turn.path, turn.thread, "failed", "Could not send the comment to the conversation")); return; }
    pendingTurns.set(turn.thread, { path: turn.path, thread: turn.thread, sent: Date.now(), reply });
    turnTimer ??= window.setInterval(() => void settleStudioTurns(), 1500);
  }
  /** A comment's turn is over once the chat holds a reply after it and nothing is running. */
  async function settleStudioTurns() {
    const session = state.activeSessionId;
    if (!session || state.snapshot?.tasks.some((task) => task.session_id === session)) return;
    let list: { role: string; content: string }[] = [];
    try { list = await store.api.messages(session); } catch { return; }
    for (const turn of [...pendingTurns.values()]) {
      const asked = list.findIndex((entry) => entry.role === "user" && entry.content.includes(`thread ${turn.thread}`));
      const answered = asked >= 0 && list.slice(asked + 1).some((entry) => entry.role === "assistant");
      const expired = Date.now() - turn.sent > 10 * 60_000;
      if (!answered && !expired) continue;
      turn.reply(activity(turn.path, turn.thread, answered ? "done" : "stopped", answered ? "answered in chat" : "No reply in the conversation"));
      pendingTurns.delete(turn.thread);
    }
    if (!pendingTurns.size && turnTimer !== undefined) { window.clearInterval(turnTimer); turnTimer = undefined; }
  }
  onCleanup(() => { if (turnTimer !== undefined) window.clearInterval(turnTimer); });
  // Like a canvas beside the chat: the studio takes the sidebar's room while it is open.
  let sidebarBeforeStudio: boolean | undefined;
  const openStudio = (deck = "") => {
    if (!studio()) { sidebarBeforeStudio = collapsed(); setCollapsed(true); }
    setStudio({ deck, nonce: ++studioNonce });
  };
  const closeStudio = () => {
    setStudio(undefined);
    setStudioFocus(null); studioTold = null;
    if (sidebarBeforeStudio !== undefined) setCollapsed(sidebarBeforeStudio);
    sidebarBeforeStudio = undefined;
  };
  const spaceOf = (sessionId: string) => state.tree.find((space) => space.sessions?.some((session) => session.id === sessionId))?.id ?? state.recent.find((recent) => recent.id === sessionId)?.space_id;
  /** Host pins when the host shares them with the terminal; this browser's otherwise. */
  const pins = createMemo<(HarpoonPin | null)[]>(() => {
    const shared = state.console?.harpoon;
    if (!shared) return localPins();
    return Array.from({ length: 9 }, (_, index) => { const id = shared[index]; const space = id ? spaceOf(id) : undefined; return id && space ? { spaceId: space, sessionId: id } : null; });
  });
  async function jumpPin(slot: number) {
    const pin = pins()[slot - 1];
    if (!pin) { toast(`Harpoon slot ${slot} is empty — pin a chat with /harpoon pin ${slot}.`, "info"); return; }
    if (router.go("chat")) await store.openSession(pin.spaceId, pin.sessionId);
  }
  async function pinCurrent(slot: number) {
    const session = state.activeSessionId; const space = state.snapshot?.active_space_id;
    if (!session || !space) { toast("Nothing to pin yet — open a chat first."); return; }
    if (state.console?.harpoon) {
      try { await store.consoleRequest("harpoon", { slot, session_id: session }); }
      catch (error) { toast(error instanceof Error ? error.message : String(error), "error"); return; }
    } else setLocalPins(savePin(slot, { spaceId: space, sessionId: session }));
    toast(`Pinned to Harpoon slot ${slot}.`);
  }
  createEffect(() => { document.documentElement.classList.toggle("no-motion", state.console?.motion === false); });
  onCleanup(() => document.documentElement.classList.remove("no-motion"));
  async function showImage(target: string) {
    if (/^https:\/\//i.test(target)) { closeImage(); setViewImage({ src: target, name: target }); return; }
    const space = state.snapshot?.active_space_id; if (!space) return;
    const name = target.replace(/^.*[\\/]/, "");
    try { const blob = await store.api.binary(`/v1/media/blob?${new URLSearchParams({ space_id: space, kind: "image", name })}`); closeImage(); setViewImage({ src: URL.createObjectURL(blob), name }); }
    catch (error) { toast(error instanceof Error ? error.message : String(error), "error"); }
  }
  const toaster = createToaster();
  const route = () => router.route();
  /** Settings is a dialog over whatever was open, so remember the screen underneath it. */
  const [backdrop, setBackdrop] = createSignal<Route>(route().screen === "settings" ? { screen: "chat", params: [] } : route());
  createEffect(() => { const current = route(); if (current.screen !== "settings") setBackdrop(current); });
  const view = () => route().screen === "settings" ? backdrop() : route();
  const closeSettings = () => router.go(backdrop().screen, ...backdrop().params);
  const toast = (text: string, tone?: StatusTone) => toaster.push(text, tone);
  let seenStatus = state.statusRevision;
  createEffect(() => { const revision = state.statusRevision; if (revision !== seenStatus) { seenStatus = revision; if (state.status && !isAmbientStatus(state.status)) toast(state.status); } });
  createEffect(() => { const update = state.composerUpdate; if (update) setComposer(update.text); });
  createEffect(() => { if (state.loginRequested) router.go("settings", "providers"); });
  const onKey = (event: KeyboardEvent) => {
    const mod = event.metaKey || event.ctrlKey;
    // Escape closes the phone drawer, unless it is closing a menu or dialog layered on top.
    if (event.key === "Escape" && sidebar() && !event.defaultPrevented && !document.querySelector("[role=menu]:not([data-closed]), [role=dialog]:not([data-closed])")) { setSidebar(false); return; }
    if (mod && event.key.toLowerCase() === "k") { event.preventDefault(); setPalette((value) => !value); }
    else if (mod && event.key === ",") { event.preventDefault(); router.go("settings"); }
    else if (mod && event.shiftKey && event.key.toLowerCase() === "o") { event.preventDefault(); if (router.go("chat")) void store.command("NewSession"); }
    else if (mod && event.shiftKey && event.key.toLowerCase() === "s") { event.preventDefault(); setCollapsed(!collapsed()); }
    else if (event.key === "?" && !mod && !typing(event.target) && !document.querySelector("[role=dialog]:not([data-closed])")) { event.preventDefault(); setHelp(true); }
    // Alt + 1–9 jumps to a harpoon slot, Alt + Shift + 1–9 pins the open chat there.
    if (event.altKey && !event.metaKey && !event.ctrlKey && /^Digit[1-9]$/.test(event.code)) { event.preventDefault(); const slot = Number(event.code.slice(5)); if (event.shiftKey) void pinCurrent(slot); else void jumpPin(slot); }
  };
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));

  const activeSession = createMemo(() => state.snapshot?.sessions.find((session) => session.id === state.activeSessionId));
  const lastReply = () => { const list = state.activeSessionId ? state.messages[state.activeSessionId] ?? [] : []; return [...list].reverse().find((message) => message.role === "assistant")?.content; };
  async function copyLast() { const text = lastReply(); if (!text) { toast("No reply to copy yet.", "info"); return; } try { await navigator.clipboard.writeText(text); toast("Copied the last reply."); } catch { toast("Clipboard unavailable.", "error"); } }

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
        void store.consoleRequest("pref", { key, value }).catch((error) => toast(String(error), "error"));
        break;
      }
      case "PinPanel": void pinLatestPanel((field("name") as string | null) ?? undefined).then((ok) => { if (!ok) toast("No interactive panel on screen to pin."); }); break;
      case "OpenCopyMenu": void copyLast(); break;
      case "OpenSwarm": router.go("automation", "swarm"); break;
      case "OpenSkills": router.go("automation", "skills"); break;
      case "OpenConnectors": router.go("automation", "connectors"); break;
      case "OpenJobForm": case "OpenJobs": case "Watch": router.go("automation", name === "Watch" ? "watches" : "jobs"); break;
      case "OpenFiles": router.go("library", "files"); break;
      case "OpenImage": void showImage(String(field("target") ?? "")); break;
      case "OpenApps": router.go("library", "apps"); break;
      case "OpenStudio": { const deck = field("deck"); openStudio(typeof deck === "string" ? deck : ""); break; }
      case "OpenLibrary": router.go("library", "documents"); break;
      case "OpenUsage": router.go("usage"); break;
      case "Harness": router.go("usage", "health"); break;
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
    const outgoing = await withStudioContext(text.startsWith("//") ? text.slice(1) : text);
    if (!await store.command({ Send: { text: outgoing } })) setComposer(text);
  }

  const title = createMemo(() => {
    const screen = view().screen;
    if (screen === "chat") return { context: state.snapshot?.active_space_name ?? "", title: activeSession()?.title || "New chat" };
    if (screen === "space") return { context: "Space", title: state.tree.find((space) => space.id === view().params[0])?.name ?? "Space" };
    return { context: "", title: screens.find((entry) => entry.id === screen)?.label ?? "" };
  });
  const closeImage = () => { const image = viewImage(); if (image?.src.startsWith("blob:")) URL.revokeObjectURL(image.src); setViewImage(undefined); };
  onCleanup(closeImage);

  return <MediaContext.Provider value={{ api: store.api, space: () => state.snapshot?.active_space_id, showReasoning: () => state.snapshot?.settings.show_reasoning ?? false }}><div class="app-shell" classList={{ "sidebar-collapsed": collapsed(), "hide-hints": state.snapshot?.settings.hide_hints, "hide-stats": state.snapshot?.settings.show_stats === false, "no-motion": state.console?.motion === false }}>
    <div class="scrim" classList={{ show: sidebar() }} aria-hidden="true" onClick={() => setSidebar(false)} />
    <Sidebar store={store} router={router} open={sidebar()} onClose={() => setSidebar(false)} onCollapse={() => setCollapsed(true)} onDisconnect={() => { if (store.canNavigate()) props.onDisconnect(); }} onPalette={() => { setSidebar(false); setPalette(true); }} onHelp={() => setHelp(true)} theme={props.theme} setTheme={props.setTheme} />
    <main class="main">
      <header class="topbar" classList={{ slim: view().screen !== "chat" }}>
        <IconButton class="open-sidebar" label="Open sidebar" icon="sidebar" size={18} placement="right" onClick={() => { if (window.matchMedia("(max-width: 860px)").matches) setSidebar(true); else setCollapsed(false); }} />
        <Show when={collapsed()}><IconButton class="desktop-only" label="New chat" icon="compose" size={18} onClick={() => { if (router.go("chat")) void store.command("NewSession"); }} /></Show>
        <div class="title-block"><Show when={title().context}><span class="title-context">{title().context}</span><Icon name="chevron" size={12} class="title-sep" /></Show><h2>{title().title}</h2></div>
        <div class="top-actions">
          <Show when={(state.snapshot?.tasks.length ?? 0) > 0 && view().screen !== "chat"}><span class="task-count"><span class="spinner" />{state.snapshot!.tasks.length} running</span></Show>
          <Show when={state.connection !== "connected"}><span class="connection" role="status"><i />{state.connection === "connecting" ? "Connecting…" : "Offline"}</span></Show>
          <Show when={view().screen === "chat" && state.activeSessionId}><ConversationMenu store={store} /></Show>
        </div>
      </header>
      <Show when={view().screen === "chat"}><ChatScreen store={store} composer={composer()} setComposer={setComposer} onSend={() => void send()} showReasoning={state.snapshot?.settings.show_reasoning ?? false} /></Show>
      <Show when={view().screen === "space"}><SpacePage store={store} router={router} spaceId={view().params[0]} tab={view().params[1]} /></Show>
      <Show when={view().screen === "library"}><LibraryPage store={store} router={router} tab={view().params[0]} item={view().params[1]} onAttach={(markdown) => { if (router.go("chat")) setComposer(`${composer()}${composer() ? "\n" : ""}${markdown}`); }} onDiscuss={(text) => { if (router.go("chat")) setComposer(text); }} onStudio={openStudio} /></Show>
      <Show when={view().screen === "usage"}><UsagePage store={store} router={router} section={view().params[0]} /></Show>
      <Show when={view().screen === "automation"}><AutomationPage store={store} router={router} tab={view().params[0]} /></Show>
      <Show when={view().screen === "agents"}><AgentsPage store={store} /></Show>
      <Show when={view().screen === "research"}><ResearchPage store={store} router={router} sessionId={state.activeSessionId} /></Show>
    </main>
    <StudioPanel store={store} request={studio()} onClose={closeStudio} onLink={(message, reply) => void onStudioLink(message, reply)} onPreview={(deck) => router.go("library", "documents", deck.includes("/") ? deck : `decks/${deck}.deck.json`)} />
    <Modal open={palette()} onClose={() => setPalette(false)} title="Search everything" heading={false} placement="top" class="palette">
      <CommandPalette store={store} router={router} pins={pins()} onJump={(slot) => void jumpPin(slot)} onClose={() => setPalette(false)} onCommand={(name) => { router.go("chat"); setComposer(`/${name} `); }} />
    </Modal>
    <Modal open={Boolean(viewImage())} onClose={closeImage} title={viewImage()?.name ?? "Image"} class="image-viewer" closeLabel="Close image">
      <Show when={viewImage()}>{(image) => <img src={image().src} alt={image().name} />}</Show>
    </Modal>
    <Modal open={route().screen === "settings"} onClose={closeSettings} title="Settings" class="settings-dialog" closeLabel="Close settings">
      <SettingsPage store={store} router={router} section={route().params[0]} theme={props.theme} setTheme={props.setTheme} />
    </Modal>
    <Modal open={help()} onClose={() => setHelp(false)} title="Keys and commands" class="wide" closeLabel="Close help"><HelpBody store={store} /></Modal>
    <ToastViewport toaster={toaster} />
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
    const pages: [string, Screen, string | undefined, IconName][] = [["Chat", "chat", undefined, "chat"], ["Research", "research", undefined, "research"], ["Files", "library", "files", "files"], ["Apps", "library", "apps", "apps"], ["Documents", "library", "documents", "library"], ["Usage", "usage", undefined, "usage"], ["Tool health", "usage", "health", "harness"], ["Jobs", "automation", "jobs", "play"], ["Watches", "automation", "watches", "eye"], ["Swarm", "automation", "swarm", "agents"], ["Skills", "automation", "skills", "sparkle"], ["Connectors", "automation", "connectors", "plug"], ["Agents", "agents", undefined, "agents"], ["Settings", "settings", undefined, "settings"], ["Providers", "settings", "providers", "plug"], ["Sync and devices", "settings", "sync", "globe"]];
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
  // Only keyboard moves scroll the list; scrolling under a hovering pointer makes rows jump.
  let pointer = false;
  createEffect(() => { const index = cursor(); if (pointer) { pointer = false; return; } queueMicrotask(() => list?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" })); });
  function onKey(event: KeyboardEvent) {
    if (event.key === "Escape") { event.preventDefault(); props.onClose(); }
    else if (event.key === "ArrowDown") { event.preventDefault(); setCursor((value) => Math.max(0, Math.min(filtered().length - 1, value + 1))); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setCursor((value) => Math.max(0, value - 1)); }
    else if (event.key === "Enter") { event.preventDefault(); filtered()[cursor()]?.run(); }
  }
  return <div class="palette-body" onKeyDown={onKey}>
    <div class="picker-search"><Icon name="search" size={17} /><input aria-label="Search everything" placeholder="Search chats, spaces, pages and commands" value={query()} onInput={(event) => setQuery(event.currentTarget.value)} /><kbd>esc</kbd></div>
    <div class="palette-list" ref={list} role="listbox" aria-label="Results">
      <For each={filtered()} fallback={<p class="picker-empty">Nothing matches “{query()}”.</p>}>{(item, index) => <>
        <Show when={index() === 0 || filtered()[index() - 1].group !== item.group}><div class="picker-group-label">{item.group}</div></Show>
        <button role="option" data-index={index()} aria-selected={cursor() === index()} classList={{ "palette-row": true, active: cursor() === index() }} onMouseMove={() => { if (cursor() !== index()) { pointer = true; setCursor(index()); } }} onClick={item.run}><Icon name={item.icon} size={16} /><span class="palette-label">{item.label}</span><Show when={item.detail}><span class="palette-detail">{item.detail}</span></Show><Show when={cursor() === index()}><Icon name="chevron" size={14} class="palette-enter" /></Show></button>
      </>}</For>
    </div>
    <div class="palette-foot"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>↵</kbd> open</span><span><kbd>{modKey}K</kbd> toggle</span></div>
  </div>;
}

function HelpBody(props: { store: DugixStore }) {
  onMount(() => { if (!props.store.state.commands) void props.store.loadCommands(); });
  const keys = [[`${modKey}K`, "Search chats, spaces, pages and commands"], [`${modKey}⇧O`, "New chat"], [`${modKey}⇧S`, "Show or hide the sidebar"], [`${modKey}/`, "Switch model"], [`${modKey},`, "Settings"], ["Alt 1–9", "Jump to a pinned chat (Alt ⇧ pins the open one)"], ["/", "Command menu in the composer; Tab completes"], ["⇧↵", "New line"], ["y  a  n", "Answer a tool approval"], ["?", "This help"]];
  return <div class="dialog-body"><h3 class="section-title">Keyboard</h3><div class="keys-grid"><For each={keys}>{([key, text]) => <div><kbd>{key}</kbd><span>{text}</span></div>}</For></div>
    <h3 class="section-title">Commands</h3><div class="command-table"><For each={[...(props.store.state.commands?.commands ?? []), ...webCommands]}>{(command) => <div><code>/{command.name}</code><span>{command.desc}</span></div>}</For></div></div>;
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
