import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { useModels } from "./ModelPicker";
import type { Router } from "./router";
import { DocumentEditor } from "./SpacePage";
import type { DugixStore } from "./state";
import { SyncPage } from "./Sync";
import { webCommands } from "./Composer";
import { Icon, type IconName } from "./ui";

type Field = { key: string; label: string; options?: string[]; type?: string; hint?: string };
type Group = { id: string; name: string; icon: IconName; blurb: string; fields: Field[] };
const groups: Group[] = [
  { id: "general", name: "Conversation", icon: "chat", blurb: "How replies look and read.", fields: [
    { key: "verbosity", label: "Answer length", options: ["normal", "concise", "caveman"] },
    { key: "reply_style", label: "Reply layout", options: ["interactive", "auto", "rich", "plain"], hint: "Interactive replies can include panels and mini-apps" },
    { key: "show_stats", label: "Show message statistics", type: "checkbox" },
    { key: "show_reasoning", label: "Expand reasoning", type: "checkbox" },
    { key: "hide_hints", label: "Hide composer hints", type: "checkbox" },
    { key: "usage_range", label: "Default usage range", options: ["day", "week", "month", "all"] },
  ] },
  { id: "generation", name: "Generation", icon: "sparkle", blurb: "Sampling, context and caching.", fields: [
    { key: "temperature", label: "Temperature", type: "number", hint: "0–2; blank uses the provider default" },
    { key: "top_p", label: "Top P", type: "number", hint: "0–1; blank uses the provider default" },
    { key: "max_tokens", label: "Maximum output tokens", type: "number", hint: "Blank uses the provider default" },
    { key: "compact_threshold", label: "Auto-compact at context %", type: "number", hint: "0 disables automatic compaction" },
    { key: "cache_lifetime", label: "Prompt cache lifetime", options: ["default", "extended"], hint: "Extended keeps Anthropic caches for an hour" },
    { key: "cache_long_openai", label: "Long OpenAI caching", options: ["off", "on"], hint: "Paid twelve-hour caching on newer OpenAI models" },
  ] },
  { id: "models", name: "Models and media", icon: "brain", blurb: "Background and media models. Pick the chat model from the composer.", fields: [
    { key: "embedding_model", label: "Embedding model" },
    { key: "image_gen_model", label: "Image generation model" }, { key: "video_gen_model", label: "Video generation model" },
  ] },
  { id: "search", name: "Search", icon: "globe", blurb: "Where web searches go.", fields: [
    { key: "search_provider", label: "Search provider", options: ["auto", "langsearch", "searxng", "duckduckgo"] },
    { key: "searxng_url", label: "SearXNG URL", hint: "Existing URL credentials are hidden. Enter a complete URL to replace it." },
    { key: "langsearch_key", label: "LangSearch key", type: "password", hint: "Write-only. A blank unchanged field preserves the key." },
    { key: "remote_images", label: "Load remote images in replies", options: ["on", "off"] },
    { key: "blocked_domains", label: "Blocked domains", type: "textarea", hint: "One domain per line, for this space" },
  ] },
];
/** Everyday settings first; the knobs only power users touch sit under Advanced. */
const sections: { id: string; name: string; icon: IconName; heading?: string }[] = [
  { id: "appearance", name: "Appearance", icon: "sun", heading: "General" },
  { id: "general", name: "Conversation", icon: "chat" },
  { id: "providers", name: "Providers", icon: "plug" },
  { id: "privacy", name: "Privacy", icon: "mask" },
  { id: "sync", name: "Sync and devices", icon: "globe" },
  { id: "generation", name: "Generation", icon: "sparkle", heading: "Advanced" },
  { id: "models", name: "Models and media", icon: "brain" },
  { id: "search", name: "Search", icon: "globe" },
  { id: "prompt", name: "System prompt", icon: "edit" },
  { id: "keys", name: "Keys and commands", icon: "keyboard" },
];
const basicGroups = groups.filter((group) => group.id === "general");
const advancedGroups = groups.filter((group) => group.id !== "general");

export function SettingsPage(props: { store: DugixStore; router?: Router; section?: string; theme?: string; setTheme?: (value: string) => void }) {
  const [values, setValues] = createSignal<Record<string, string>>({});
  const [baseline, setBaseline] = createSignal<Record<string, string>>({});
  const [present, setPresent] = createSignal<Set<string>>(new Set());
  const [loaded, setLoaded] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [visible, setVisible] = createSignal(sections[0].id);
  const models = useModels(props.store);
  let generation = 0;
  let scroller!: HTMLDivElement;
  const dirty = () => Object.keys(values()).some((key) => values()[key] !== baseline()[key]);
  onCleanup(props.store.guardNavigation(() => !dirty() || window.confirm("Discard unsaved settings changes?")));
  onCleanup(() => { generation++; });
  async function load() {
    const current = ++generation;
    setLoaded(false); setError("");
    try {
      const result = await props.store.api.request<Record<string, unknown>>("/v1/settings");
      if (current !== generation) return;
      const next: Record<string, string> = {};
      for (const field of groups.flatMap((group) => group.fields)) {
        const value = result[field.key];
        next[field.key] = field.type === "password" ? "" : Array.isArray(value) ? value.join("\n") : typeof value === "boolean" ? value ? "1" : "0" : String(value ?? "");
      }
      setPresent(new Set(Object.keys(result).filter((key) => result[key] !== undefined)));
      setValues(next); setBaseline({ ...next }); setLoaded(true);
    } catch (reason) { if (current === generation) setError(String(reason)); }
  }
  createEffect(() => { props.store.state.snapshot?.active_space_id; void load(); });
  async function save() {
    const current = generation;
    const spaceId = props.store.state.snapshot?.active_space_id;
    const entries = Object.entries(values()).filter(([key, value]) => value !== baseline()[key]);
    setBusy(true); setError(""); setNotice("");
    try {
      for (const [key, value] of entries) {
        await props.store.api.request("/v1/settings", { method: "PUT", body: JSON.stringify({ key, value, space_id: spaceId }) });
        if (current !== generation) return;
        setBaseline((previous) => ({ ...previous, [key]: value }));
      }
      setNotice("Settings saved."); await props.store.refresh();
    } catch (reason) { if (current === generation) setError(String(reason)); }
    finally { if (current === generation) setBusy(false); }
  }
  function jump(id: string) {
    const target = document.getElementById(`settings-${id}`); if (target && scroller) scroller.scrollTo({ top: target.offsetTop - 8, behavior: "smooth" });
  }
  createEffect(() => { const id = props.section; if (id && loaded()) queueMicrotask(() => document.getElementById(`settings-${id}`)?.scrollIntoView({ block: "start" })); });
  function spy() {
    const sections = Array.from(scroller?.querySelectorAll<HTMLElement>("section[id^='settings-']") ?? []);
    const top = scroller.getBoundingClientRect().top + 90;
    let current = sections[0]?.id;
    for (const section of sections) if (section.getBoundingClientRect().top <= top) current = section.id;
    if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) current = sections.at(-1)?.id ?? current;
    if (current) setVisible(current.replace("settings-", ""));
  }
  const state = () => props.store.state.console;
  const renderGroups = (list: Group[]) => <Show when={loaded()} fallback={<div class="skeleton-list" aria-label="Loading settings"><span /><span /><span /></div>}><For each={list}>{(group) => <section class="settings-section" id={`settings-${group.id}`}><div class="section-head"><Icon name={group.icon} size={16} /><div><h2>{group.name}</h2><p class="muted small">{group.blurb}</p></div></div>
          <fieldset disabled={busy()} class="settings-grid"><For each={shown(group)}>{(field) => <Show when={field.type === "checkbox"} fallback={<label class="field">{field.label}
            <Show when={field.options} fallback={<Show when={field.type === "textarea"} fallback={<input type={field.type ?? "text"} step="any" list={field.key.endsWith("_model") ? "settings-models" : undefined} autocomplete={field.type === "password" ? "new-password" : "off"} value={values()[field.key] ?? ""} onInput={(event) => setValues((previous) => ({ ...previous, [field.key]: event.currentTarget.value }))} />}><textarea value={values()[field.key] ?? ""} onInput={(event) => setValues((previous) => ({ ...previous, [field.key]: event.currentTarget.value }))} /></Show>}><select value={values()[field.key]} onChange={(event) => setValues((previous) => ({ ...previous, [field.key]: event.currentTarget.value }))}><For each={field.options}>{(option) => <option>{option}</option>}</For></select></Show>
            <Show when={field.hint}><small class="muted">{field.hint}</small></Show></label>}>
            <label class="field switch-field"><span>{field.label}</span><input type="checkbox" role="switch" class="switch" checked={values()[field.key] === "1"} onChange={(event) => setValues((previous) => ({ ...previous, [field.key]: event.currentTarget.checked ? "1" : "0" }))} /></label>
          </Show>}</For></fieldset>
        </section>}</For></Show>;
  const shown = (group: Group) => group.fields.filter((field) => present().has(field.key) || !["reply_style", "cache_lifetime", "cache_long_openai", "remote_images"].includes(field.key));
  return <div class="settings-layout">
    <nav class="settings-nav" aria-label="Settings sections"><For each={sections}>{(section) => <><Show when={section.heading}><p class="nav-heading">{section.heading}</p></Show><button classList={{ selected: visible() === section.id }} onClick={() => jump(section.id)}><Icon name={section.icon} size={15} /><span>{section.name}</span></button></>}</For></nav>
    <div class="workspace-page settings-page" ref={scroller} onScroll={spy}>
      <p class="muted small settings-note">Most settings apply to every space; blocked domains belong to <strong>{props.store.state.snapshot?.active_space_name}</strong>.</p>
      <Show when={error()}><p role="alert" class="error-banner">{error()}</p></Show>
      <datalist id="settings-models"><For each={models()}>{(model) => <option value={model.id}>{model.name}</option>}</For></datalist>
      <section class="settings-section" id="settings-appearance"><div class="section-head"><Icon name="sun" size={16} /><div><h2>Appearance</h2><p class="muted small">Theme is stored in this browser; vim keys and motion follow the host.</p></div></div>
        <div class="segmented" role="group" aria-label="Theme"><For each={["system", "dark", "light"]}>{(value) => <button classList={{ selected: (props.theme ?? "system") === value }} onClick={() => props.setTheme?.(value)}>{value[0].toUpperCase() + value.slice(1)}</button>}</For></div>
        <Show when={state()}><div class="settings-grid">
          <label class="field switch-field"><span>Vim keys in text inputs<small class="muted">Shared with the terminal's /vim.</small></span><input type="checkbox" role="switch" class="switch" aria-label="Vim keys" checked={state()!.keymap === "vim"} onChange={(event) => void props.store.consoleRequest("pref", { key: "keymap", value: event.currentTarget.checked ? "vim" : "standard" })} /></label>
          <label class="field switch-field"><span>Motion in panels<small class="muted">Animations and transitions; shared with /motion.</small></span><input type="checkbox" role="switch" class="switch" aria-label="Motion" checked={state()!.motion !== false} onChange={(event) => void props.store.consoleRequest("pref", { key: "motion", value: event.currentTarget.checked ? "on" : "off" })} /></label>
        </div></Show>
      </section>
      {renderGroups(basicGroups)}
      <section class="settings-section" id="settings-providers"><div class="section-head"><Icon name="plug" size={16} /><div><h2>Providers</h2><p class="muted small">Keys stay on the host and are never shown again.</p></div></div>
        <LoginPanel store={props.store} />
        <LocalRuntime store={props.store} />
      </section>
      <section class="settings-section" id="settings-privacy"><div class="section-head"><Icon name="mask" size={16} /><div><h2>Privacy</h2><p class="muted small">Takes effect immediately.</p></div></div>
        <div class="settings-grid">
          <label class="field switch-field"><span>Incognito<small class="muted">Nothing is saved; apps and files are off.</small></span><input type="checkbox" role="switch" class="switch" aria-label="Incognito" checked={props.store.state.snapshot?.settings.incognito ?? false} onChange={(event) => void props.store.command({ Incognito: { on: event.currentTarget.checked } })} /></label>
          <Show when={state()}><label class="field switch-field"><span>Record training data<small class="muted">Local, scrubbed traces for {props.store.state.snapshot?.active_space_name}.</small></span><input type="checkbox" role="switch" class="switch" aria-label="Record training data" checked={state()!.training} onChange={(event) => void props.store.command({ SetTraining: { on: event.currentTarget.checked } })} /></label></Show>
        </div>
      </section>
      <section class="settings-section" id="settings-sync"><SyncPage store={props.store} /></section>
      <h2 class="settings-divider">Advanced</h2>
      {renderGroups(advancedGroups)}
      <section class="settings-section" id="settings-prompt"><div class="section-head"><Icon name="edit" size={16} /><div><h2>System prompt</h2><p class="muted small">The base prompt for every space. Space instructions live on each space's page.</p></div></div>
        <DocumentEditor store={props.store} kind="system" label="Base system prompt" hint="Changes apply to every new turn on every backend." />
      </section>
      <section class="settings-section" id="settings-keys"><div class="section-head"><Icon name="keyboard" size={16} /><div><h2>Keys and commands</h2><p class="muted small">Type / in the composer for any of these.</p></div></div><KeysAndCommands store={props.store} /></section>
      <Show when={dirty()}><div class="save-bar" role="region" aria-label="Unsaved settings"><span>Unsaved changes</span><button onClick={() => setValues({ ...baseline() })} disabled={busy()}>Discard</button><button class="primary" disabled={busy()} onClick={() => void save()}>Save settings</button></div></Show>
      <Show when={notice() && !dirty()}><p role="status" class="toast-inline">{notice()}</p></Show>
    </div>
  </div>;
}

function LocalRuntime(props: { store: DugixStore }) {
  const [spec, setSpec] = createSignal("");
  const local = () => props.store.state.console?.local;
  return <Show when={props.store.state.console}><div class="sub-card"><div class="sub-head"><strong>Local inference</strong><span class="muted small">{local() ? `${local()!.provider} at ${local()!.endpoint}` : "off"}</span></div>
    <form class="inline-form" onSubmit={(event) => { event.preventDefault(); if (spec().trim()) void props.store.command({ ConfigureLocal: { spec: spec().trim() } }).then(() => setSpec("")); }}><input aria-label="Local runtime" placeholder="ollama, lmstudio, llama-cpp, mlx … optionally with an endpoint" value={spec()} onInput={(event) => setSpec(event.currentTarget.value)} /><button type="submit">Use</button></form>
    <div class="form-actions start"><button onClick={() => void props.store.command({ LocalServer: { verb: "start", runtime: "" } })}>Start server</button><button onClick={() => void props.store.command({ LocalServer: { verb: "stop", runtime: "" } })}>Stop server</button><button onClick={() => void props.store.command({ LocalServer: { verb: "status", runtime: "" } })}>Status</button></div>
  </div></Show>;
}

function KeysAndCommands(props: { store: DugixStore }) {
  onMount(() => { if (!props.store.state.commands) void props.store.loadCommands(); });
  const commands = createMemo(() => [...(props.store.state.commands?.commands ?? []), ...webCommands.filter((entry) => !props.store.state.commands?.commands.some((command) => command.name === entry.name))]);
  const keys = [["Ctrl/Cmd + K", "Search conversations, spaces, screens and commands"], ["Alt + 1–9", "Jump to a harpoon slot (Alt + Shift pins the open chat)"], ["Ctrl/Cmd + /", "Switch model"], ["/", "Command menu in the composer"], ["Tab", "Complete a command"], ["Shift + Enter", "New line"], ["Esc", "Close a menu or picker"], ["y / a / n", "Answer a tool approval"]];
  return <><div class="keys-grid"><For each={keys}>{([key, text]) => <div><kbd>{key}</kbd><span>{text}</span></div>}</For></div>
    <div class="command-table"><For each={commands()}>{(command) => <div><code>/{command.name}</code><span>{command.desc}</span></div>}</For></div></>;
}

interface LoginState { pending: boolean; user_code: string | null; verification_url: string; message: string; configured: string[] }
export function LoginPanel(props: { store: DugixStore }) {
  const [backend, setBackend] = createSignal("openrouter");
  const [key, setKey] = createSignal("");
  const [login, setLogin] = createSignal<LoginState>();
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  let stopped = false;
  async function refresh() {
    try { const result = await props.store.api.request<LoginState>("/v1/login"); if (!stopped) setLogin(result); }
    catch (reason) { if (!stopped) setError(String(reason)); }
  }
  onMount(() => { void refresh(); });
  onCleanup(() => { stopped = true; });
  createEffect(() => {
    if (!login()?.pending) return;
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 2000);
    onCleanup(() => window.clearInterval(timer));
  });
  async function submit(cancel = false) {
    setBusy(true); setError("");
    try {
      await props.store.api.request("/v1/login", { method: "POST", body: JSON.stringify({ backend: backend(), key: key(), cancel }) });
      setKey(""); await refresh(); await props.store.refresh();
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  }
  return <div class="login-panel sub-card"><div class="sub-head"><strong>Provider login</strong><span class="muted small">Configured: {login()?.configured.join(", ") || "none"}</span></div><Show when={error()}><p role="alert" class="error-banner">{error()}</p></Show>
    <div class="form-grid"><label class="field">Provider<select value={backend()} disabled={busy() || login()?.pending} onChange={(event) => setBackend(event.currentTarget.value)}><option value="openrouter">OpenRouter</option><option value="openai">OpenAI</option><option value="opencode">OpenCode Go</option><option value="mistral">Mistral</option><option value="codex">OpenAI Codex (subscription)</option></select></label>
      <Show when={backend() !== "codex"}><label class="field">API key<input type="password" autocomplete="new-password" value={key()} onInput={(event) => setKey(event.currentTarget.value)} /></label></Show></div>
    <div class="form-actions start"><button class="primary" disabled={busy() || login()?.pending || (backend() !== "codex" && !key().trim())} onClick={() => void submit()}>{backend() === "codex" ? "Start device login" : "Save provider key"}</button>
      <Show when={login()?.pending}><button disabled={busy()} onClick={() => { setBackend("codex"); void submit(true); }}>Cancel device login</button></Show></div>
    <Show when={login()?.user_code}><div class="device-code"><p>Your device code: <strong>{login()?.user_code}</strong></p><a href="https://auth.openai.com/codex/device" target="_blank" rel="noopener noreferrer">Open verification page</a></div></Show>
    <p role="status" class="muted small">{login()?.message}</p>
  </div>;
}
