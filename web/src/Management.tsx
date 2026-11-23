import { For, Show, createEffect, createSignal } from "solid-js";
import { relativeTime } from "./console";
import { useModels } from "./ModelPicker";
import type { DugixStore } from "./state";
import { Badge, Empty, Icon } from "./ui";

type Persona = { name: string; model: string; blurb: string };
type Skill = { name: string; description: string; managed: boolean; body?: string };
type Watch = { id: string; topic: string; interval_hours: number; session_id: string; last_run_at?: string };

/** Swarm roster for the open conversation: up to six personas draft independently, then one reply. */
export function SwarmPanel(props: { store: DugixStore }) {
  const [personas, setPersonas] = createSignal<Persona[]>([]);
  const [enabled, setEnabled] = createSignal(false);
  const [running, setRunning] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const models = useModels(props.store);
  const session = () => props.store.state.activeSessionId;
  const space = () => props.store.state.snapshot?.active_space_id;
  let refreshVersion = 0;
  async function refresh() {
    const id = session(); if (!id) { setPersonas([]); setEnabled(false); return; }
    const version = ++refreshVersion; setPersonas([]); setEnabled(false);
    try { const value = await props.store.api.request<{ personas: Persona[]; enabled: boolean; running?: boolean }>(`/v1/swarm?session_id=${encodeURIComponent(id)}`); if (version === refreshVersion && session() === id) { setPersonas(value.personas); setEnabled(value.enabled); setRunning(Boolean(value.running)); } }
    catch (value) { if (version === refreshVersion && session() === id) setError(String(value)); }
  }
  createEffect(() => { session(); void refresh(); });
  async function save() { const id = session(); if (!id || !space()) return; setError(""); try { await props.store.api.request("/v1/swarm/roster", { method: "PUT", body: JSON.stringify({ space_id: space(), session_id: id, personas: personas() }) }); setNotice("Roster saved."); } catch (value) { setError(String(value)); } }
  async function mode(value: boolean) { const id = session(); if (!id || !space()) return; try { await props.store.api.request("/v1/swarm/mode", { method: "POST", body: JSON.stringify({ space_id: space(), session_id: id, enabled: value }) }); setEnabled(value); } catch (reason) { setError(String(reason)); } }
  async function run(action: "start" | "stop") { const id = session(); if (!id || !space()) return; setError(""); try { const result = await props.store.api.request<{ running: boolean }>(`/v1/swarm/${action}`, { method: "POST", body: JSON.stringify({ space_id: space(), session_id: id }) }); setRunning(result.running); if (action === "start" && !result.running) setError("Swarm could not start; check the active model and roster."); } catch (value) { setError(String(value)); } }
  const update = (index: number, key: keyof Persona, value: string) => { const rows = personas().slice(); rows[index] = { ...rows[index], [key]: value }; setPersonas(rows); };
  return <div class="panel">
    <Show when={session()} fallback={<Empty icon="agents" title="Open a conversation first">The swarm roster belongs to a conversation.</Empty>}>
      <div class="panel-toolbar"><label class="switch-label"><button class="toggle" classList={{ on: enabled() }} role="switch" aria-checked={enabled()} aria-label="Swarm mode" onClick={() => void mode(!enabled())}><span /></button><span>Swarm mode for <strong>{props.store.state.snapshot?.sessions.find((entry) => entry.id === session())?.title || "this conversation"}</strong></span></label><div class="toolbar-actions"><Show when={running()}><Badge tone="accent">running</Badge></Show><button onClick={() => void run("start")}><Icon name="play" size={13} />Start</button><button onClick={() => void run("stop")}><Icon name="stop" size={13} />Stop</button></div></div>
      <datalist id="swarm-models"><For each={models()}>{(model) => <option value={model.id}>{model.name}</option>}</For></datalist>
      <div class="list">
        <For each={personas()} fallback={<Empty icon="agents" title="No personas yet">Add up to six: each drafts with its own model and voice.</Empty>}>{(persona, index) => <div class="persona-card">
          <span class="persona-badge" aria-hidden="true">{(persona.name.trim()[0] || String(index() + 1)).toUpperCase()}</span>
          <div class="persona-fields">
            <label class="field">Name<input aria-label="Persona name" placeholder="e.g. Skeptic" value={persona.name} onInput={(event) => update(index(), "name", event.currentTarget.value)} /></label>
            <label class="field">Model<input aria-label="Persona model" placeholder="Model id" list="swarm-models" value={persona.model} onInput={(event) => update(index(), "model", event.currentTarget.value)} /></label>
            <label class="field span-2">How it thinks<input aria-label="Persona blurb" placeholder="e.g. Pokes holes in every claim, asks for evidence" value={persona.blurb} onInput={(event) => update(index(), "blurb", event.currentTarget.value)} /></label>
          </div>
          <button class="icon-button danger" aria-label="Remove persona" title="Remove" onClick={() => setPersonas(personas().filter((_, row) => row !== index()))}><Icon name="trash" size={14} /></button>
        </div>}</For>
      </div>
      <div class="form-actions"><button disabled={personas().length >= 6} onClick={() => setPersonas([...personas(), { name: "", model: props.store.state.snapshot?.settings.model ?? "", blurb: "" }])}><Icon name="plus" size={13} />Add persona</button><button class="primary" onClick={() => void save()}>Save roster</button></div>
    </Show>
    <Show when={notice()}><p role="status" class="muted small">{notice()}</p></Show>
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
  </div>;
}

export function SkillsPanel(props: { store: DugixStore }) {
  const [skills, setSkills] = createSignal<Skill[]>([]); const [detail, setDetail] = createSignal<Skill>(); const [source, setSource] = createSignal(""); const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false); const [status, setStatus] = createSignal("");
  const space = () => props.store.state.snapshot?.active_space_id;
  async function refresh() { try { setSkills((await props.store.api.request<{ skills: Skill[] }>("/v1/skills")).skills); } catch (value) { setError(String(value)); } }
  createEffect(() => { void refresh(); });
  async function show(skill: Skill) { if (detail()?.name === skill.name) { setDetail(undefined); return; } try { setDetail(await props.store.api.request<Skill>(`/v1/skills/${encodeURIComponent(skill.name)}?detail=1`)); } catch (value) { setError(String(value)); } }
  async function arm(name: string) { try { await props.store.api.request("/v1/skills/arm", { method: "POST", body: JSON.stringify({ space_id: space(), name }) }); setStatus(`${name} is armed for your next message.`); void props.store.refresh(); } catch (value) { setError(String(value)); } }
  async function remove(name: string) { if (!window.confirm(`Remove the skill ${name}?`)) return; try { await props.store.api.request(`/v1/skills/${encodeURIComponent(name)}`, { method: "DELETE", body: JSON.stringify({ space_id: space() }) }); await refresh(); } catch (value) { setError(String(value)); } }
  async function install() { const value = source().trim(); if (!value || busy()) return; setBusy(true); setStatus("Installing skill…"); setError(""); try { await props.store.api.request("/v1/skills/install", { method: "POST", body: JSON.stringify({ space_id: space(), source: value }) }); setSource(""); await refresh(); setStatus("Skill installed."); } catch (value) { setError(String(value)); setStatus(""); } finally { setBusy(false); } }
  return <div class="panel">
    <form class="panel-toolbar" onSubmit={(event) => { event.preventDefault(); void install(); }}><label class="inline-search grow"><Icon name="plus" size={14} /><input aria-label="GitHub skill source" placeholder="Install from GitHub: owner/repo/path" value={source()} onInput={(event) => setSource(event.currentTarget.value)} /></label><button class="primary" type="submit" disabled={busy() || !source().trim()}>Install</button><button type="button" disabled={busy()} onClick={() => void refresh()}>Refresh</button></form>
    <Show when={status()}><p role="status" class="muted small">{status()}</p></Show>
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    <div class="list"><For each={skills()} fallback={<Empty icon="sparkle" title="No skills installed">Skills are folders with a SKILL.md and optional scripts.</Empty>}>{(skill) => <article class="job-card">
      <div class="job-head"><Icon name="sparkle" size={16} class="row-icon" /><button class="row-title" aria-expanded={detail()?.name === skill.name} onClick={() => void show(skill)}><strong>{skill.name}</strong><small>{skill.description}</small></button><Show when={skill.managed}><Badge>installed</Badge></Show><button onClick={() => void arm(skill.name)} title="Force this skill on the next message">Arm</button><Show when={skill.managed}><button class="icon-button danger" aria-label={`Remove ${skill.name}`} onClick={() => void remove(skill.name)}><Icon name="trash" size={14} /></button></Show></div>
      <Show when={detail()?.name === skill.name ? detail() : undefined}>{(value) => <pre class="job-body pre-wrap">{value().body}</pre>}</Show>
    </article>}</For></div>
  </div>;
}

export function WatchesPanel(props: { store: DugixStore }) {
  const [watches, setWatches] = createSignal<Watch[]>([]); const [topic, setTopic] = createSignal(""); const [interval, setInterval] = createSignal(24); const [error, setError] = createSignal("");
  const space = () => props.store.state.snapshot?.active_space_id;
  async function refresh() { try { setWatches((await props.store.api.request<{ watches: Watch[] }>("/v1/watches")).watches); } catch (value) { setError(String(value)); } }
  createEffect(() => { props.store.state.snapshot?.active_space_id; void refresh(); });
  async function create() { if (!space() || !topic().trim()) return; try { await props.store.api.request("/v1/watches", { method: "POST", body: JSON.stringify({ space_id: space(), topic: topic().trim(), interval_hours: interval() }) }); setTopic(""); await refresh(); } catch (value) { setError(String(value)); } }
  async function remove(id: string) { try { await props.store.api.request(`/v1/watches/${encodeURIComponent(id)}`, { method: "DELETE", body: JSON.stringify({ space_id: space() }) }); await refresh(); } catch (value) { setError(String(value)); } }
  async function run(id: string) { try { const result = await props.store.api.request<{ started: boolean }>(`/v1/watches/${encodeURIComponent(id)}/run`, { method: "POST", body: JSON.stringify({ space_id: space() }) }); if (!result.started) setError("Watch could not start; check the configured model."); } catch (value) { setError(String(value)); } }
  return <div class="panel">
    <form class="panel-toolbar" onSubmit={(event) => { event.preventDefault(); void create(); }}><label class="inline-search grow"><Icon name="eye" size={14} /><input aria-label="Watch topic" placeholder="Topic to keep an eye on" value={topic()} onInput={(event) => setTopic(event.currentTarget.value)} /></label><label class="inline-field">every<input aria-label="Interval hours" type="number" min="1" value={interval()} onInput={(event) => setInterval(Number(event.currentTarget.value))} />hours</label><button class="primary" type="submit">Create</button></form>
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    <div class="list"><For each={watches()} fallback={<Empty icon="eye" title="No watches">A watch reruns research on a topic and reports what changed.</Empty>}>{(watch) => <article class="list-row"><Icon name="eye" size={15} class="row-icon" /><div class="row-main"><strong>{watch.topic}</strong><small>Every {watch.interval_hours}h · {watch.last_run_at ? `last run ${relativeTime(watch.last_run_at)}` : "never run"}</small></div><div class="row-actions"><button onClick={() => void run(watch.id)}>Run now</button><button class="danger" onClick={() => void remove(watch.id)}>Delete</button></div></article>}</For></div>
  </div>;
}
