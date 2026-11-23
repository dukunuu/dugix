import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { defaultJobSpec, relativeTime, type ConnectorRow, type JobRow, type JobSpec } from "./console";
import { FolderField } from "./FolderPicker";
import { SkillsPanel, SwarmPanel, WatchesPanel } from "./Management";
import type { Router } from "./router";
import type { DugixStore } from "./state";
import { Badge, Empty, Icon, PageHeader, Tabs, type TabItem } from "./ui";

export type AutomationTab = "jobs" | "watches" | "swarm" | "skills" | "connectors";
const tabs: TabItem<AutomationTab>[] = [
  { id: "jobs", label: "Jobs", icon: "play", hint: "Scheduled agent and research jobs" },
  { id: "watches", label: "Watches", icon: "eye", hint: "Standing research on a topic" },
  { id: "swarm", label: "Swarm", icon: "agents", hint: "Independent drafts, checked, then one reply" },
  { id: "skills", label: "Skills", icon: "sparkle", hint: "Installable skill packs" },
  { id: "connectors", label: "Connectors", icon: "plug", hint: "Outside services over MCP" },
];

export function AutomationPage(props: { store: DugixStore; router: Router; tab: string | undefined }) {
  const tab = createMemo<AutomationTab>(() => tabs.some((item) => item.id === props.tab) ? props.tab as AutomationTab : "jobs");
  const current = () => tabs.find((item) => item.id === tab())!;
  return <section class="workspace-page management-page">
    <PageHeader eyebrow="Automation" title={current().label} subtitle={current().hint} />
    <Tabs label="Automation" items={tabs} value={tab()} onChange={(value) => props.router.go("automation", value)} />
    <div class="tab-body">
      <Show when={tab() === "jobs"}><JobsPanel store={props.store} /></Show>
      <Show when={tab() === "watches"}><WatchesPanel store={props.store} /></Show>
      <Show when={tab() === "swarm"}><SwarmPanel store={props.store} /></Show>
      <Show when={tab() === "skills"}><SkillsPanel store={props.store} /></Show>
      <Show when={tab() === "connectors"}><ConnectorsPanel store={props.store} /></Show>
    </div>
  </section>;
}

function JobsPanel(props: { store: DugixStore }) {
  const [jobs, setJobs] = createSignal<JobRow[]>();
  const [root, setRoot] = createSignal("");
  const [form, setForm] = createSignal<JobSpec>();
  const [open, setOpen] = createSignal<string>();
  const [error, setError] = createSignal("");
  async function load() {
    try { const value = await props.store.api.request<{ jobs: JobRow[]; root: string | null }>("/v1/console/jobs"); setJobs(value.jobs); setRoot(value.root ?? ""); setError(""); }
    catch (reason) { setError(String(reason)); setJobs([]); }
  }
  createEffect(() => { props.store.state.snapshot?.active_space_id; void load(); });
  const act = async (command: unknown) => { if (await props.store.command(command)) await load(); };
  const patch = (value: Partial<JobSpec>) => setForm((previous) => previous && { ...previous, ...value });
  async function create(event: SubmitEvent) {
    event.preventDefault();
    const spec = form(); if (!spec) return;
    const ok = await props.store.command({ CreateJob: { spec: { ...spec, topic: spec.kind === "research" ? spec.topic : null, prompt: spec.kind === "research" && !spec.prompt.trim() ? spec.topic ?? "" : spec.prompt } } });
    if (ok) { setForm(undefined); await load(); }
  }
  const trigger = (job: JobRow) => ({ manual: "manual", interval: `every ${job.spec.interval_minutes >= 60 ? `${Math.round(job.spec.interval_minutes / 60)}h` : `${job.spec.interval_minutes}m`}`, once: `once at ${job.spec.run_at ?? "?"}`, until_done: "until done" } as Record<string, string>)[job.spec.trigger_kind] ?? job.spec.trigger_kind;
  return <div class="panel">
    <div class="panel-toolbar"><p class="muted small">Jobs run through <code>dugix jobs daemon</code> on their own device. Jobs from other devices are read-only here.</p><div class="toolbar-actions"><button onClick={() => setForm(defaultJobSpec("research", root()))}><Icon name="research" size={14} />New research job</button><button class="primary" onClick={() => setForm(defaultJobSpec("agent", root()))}><Icon name="plus" size={14} />New agent job</button></div></div>
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    <Show when={form()}>{(spec) => <form class="form-card" onSubmit={create}>
      <h3>{spec().kind === "research" ? "New research job" : "New agent job"}</h3>
      <div class="form-grid">
        <label>Name<input required value={spec().name} onInput={(event) => patch({ name: event.currentTarget.value })} placeholder="Nightly dependency bump" /></label>
        <Show when={spec().kind === "research"} fallback={<FolderField store={props.store} label="Workspace folder" required value={spec().root} onChange={(root) => patch({ root })} placeholder="/path/to/project" />}><label>Topic<input required value={spec().topic ?? ""} onInput={(event) => patch({ topic: event.currentTarget.value })} placeholder="What to research" /></label></Show>
        <label class="span-2">{spec().kind === "research" ? "Instructions (optional)" : "Prompt"}<textarea required={spec().kind !== "research"} value={spec().prompt} onInput={(event) => patch({ prompt: event.currentTarget.value })} placeholder={spec().kind === "research" ? "Focus, sources, format…" : "What the agent should do each run"} /></label>
        <label>Trigger<select value={spec().trigger_kind} onChange={(event) => patch({ trigger_kind: event.currentTarget.value })}><option value="manual">Manual</option><option value="interval">Every interval</option><option value="once">Once at a time</option><Show when={spec().kind === "agent"}><option value="until_done">Until done</option></Show></select></label>
        <Show when={spec().trigger_kind === "interval"}><label>Interval (minutes)<input type="number" min="1" value={spec().interval_minutes} onInput={(event) => patch({ interval_minutes: Number(event.currentTarget.value) })} /></label></Show>
        <Show when={spec().trigger_kind === "once"}><label>Run at<input type="datetime-local" onInput={(event) => patch({ run_at: event.currentTarget.value ? new Date(event.currentTarget.value).toISOString() : null })} /></label></Show>
        <Show when={spec().kind === "agent"}>
          <label>Mode<select value={spec().mode} onChange={(event) => patch({ mode: event.currentTarget.value })}><option value="agent">Agent (asks before writes)</option><option value="auto">Auto (no prompts)</option></select></label>
          <label>Stop when this command passes<input value={spec().stop_command ?? ""} onInput={(event) => patch({ stop_command: event.currentTarget.value || null })} placeholder="cargo test" /></label>
          <label>Max iterations<input type="number" min="1" value={spec().max_iters} onInput={(event) => patch({ max_iters: Number(event.currentTarget.value) })} /></label>
        </Show>
        <label>Cost budget (USD)<input type="number" min="0.01" step="0.01" value={spec().max_cost_usd} onInput={(event) => patch({ max_cost_usd: Number(event.currentTarget.value) })} /></label>
        <label>Wall-clock budget (minutes)<input type="number" min="1" value={spec().max_wall_minutes} onInput={(event) => patch({ max_wall_minutes: Number(event.currentTarget.value) })} /></label>
        <label>Notify<select value={spec().notify} onChange={(event) => patch({ notify: event.currentTarget.value })}><option value="always">Always</option><option value="on_failure">On failure</option><option value="on_change">On change</option></select></label>
      </div>
      <div class="form-actions"><button type="button" onClick={() => setForm(undefined)}>Cancel</button><button class="primary" type="submit">Create job</button></div>
    </form>}</Show>
    <div class="list">
      <For each={jobs() ?? []} fallback={<Show when={jobs()} fallback={<p class="muted">Loading jobs…</p>}><Empty icon="play" title="No jobs yet">Jobs run an agent or a research pipeline on a schedule, with budgets.</Empty></Show>}>{(job) => <article class="job-card" classList={{ disabled: !job.enabled }}>
        <div class="job-head">
          <Icon name={job.spec.kind === "research" ? "research" : "terminal"} size={16} class="row-icon" />
          <button class="row-title" aria-expanded={open() === job.id} onClick={() => setOpen(open() === job.id ? undefined : job.id)}><strong>{job.spec.name}</strong><small>{job.spec.kind === "research" ? job.spec.topic : job.spec.root} · {trigger(job)} · {job.last_run_at ? `last run ${relativeTime(job.last_run_at)}` : "never run"}</small></button>
          <Show when={!job.owned}><Badge>other device</Badge></Show>
          <Show when={job.owned}>
            <button class="toggle" classList={{ on: job.enabled }} role="switch" aria-checked={job.enabled} aria-label={`Enable ${job.spec.name}`} onClick={() => void act({ SetJobEnabled: { id: job.id, on: !job.enabled } })}><span /></button>
            <button class="icon-button" aria-label={`Run ${job.spec.name} now`} title="Run now" onClick={() => void act({ RunJobNow: { id: job.id } })}><Icon name="play" size={14} /></button>
            <Show when={job.spec.kind === "research"}><button class="icon-button" aria-label="Toggle daily repeat" title={job.spec.trigger_kind === "interval" ? "Stop repeating" : "Repeat daily"} onClick={() => void act({ ToggleResearchRepeat: { id: job.id } })}><Icon name="retry" size={14} /></button></Show>
            <button class="icon-button danger" aria-label={`Delete ${job.spec.name}`} onClick={() => { if (window.confirm(`Delete job “${job.spec.name}”? Review branches and transcripts are kept.`)) void act({ DeleteJob: { id: job.id } }); }}><Icon name="trash" size={14} /></button>
          </Show>
        </div>
        <Show when={open() === job.id}><div class="job-body"><Show when={job.spec.prompt}><p class="job-prompt">{job.spec.prompt}</p></Show><p class="muted small">Budget: {job.spec.max_iters} iterations · ${job.spec.max_cost_usd} · {job.spec.max_wall_minutes} min · notify {job.spec.notify.replace("_", " ")}</p>
          <h4 class="section-label">Recent runs</h4>
          <For each={job.runs} fallback={<p class="muted small">No runs yet.</p>}>{(run) => <div class="run-row"><Badge tone={run.status === "ok" || run.status === "done" || run.status === "success" ? "accent" : run.status === "running" ? "muted" : "warn"}>{run.status}</Badge><span>{relativeTime(run.started_at)}</span><span>{run.iters} iters · ${run.cost_usd.toFixed(3)}</span><Show when={run.branch}><code>{run.branch}</code></Show><p>{run.summary}</p></div>}</For>
        </div></Show>
      </article>}</For>
    </div>
  </div>;
}

function ConnectorsPanel(props: { store: DugixStore }) {
  const [rows, setRows] = createSignal<ConnectorRow[]>();
  const [open, setOpen] = createSignal<string>();
  const [adding, setAdding] = createSignal(false);
  const [name, setName] = createSignal("");
  const [url, setUrl] = createSignal("");
  const [bearer, setBearer] = createSignal(false);
  const [local, setLocal] = createSignal(false);
  const [error, setError] = createSignal("");
  async function load() { try { setRows((await props.store.api.request<{ connectors: ConnectorRow[] }>("/v1/console/connectors")).connectors); setError(""); } catch (reason) { setError(String(reason)); setRows([]); } }
  createEffect(() => { void load(); });
  const act = async (command: unknown) => { if (await props.store.command(command)) await load(); };
  async function add(event: SubmitEvent) {
    event.preventDefault();
    if (!name().trim() || !url().trim()) return;
    const done = () => { setAdding(false); setName(""); setUrl(""); setBearer(false); void load(); };
    if (local()) {
      try { await props.store.consoleRequest("connector/local", { name: name().trim(), command: url().trim(), bearer: bearer() }); done(); }
      catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
      return;
    }
    if (await props.store.command({ AddConnector: { name: name().trim(), url: url().trim(), command: [], bearer: bearer() } })) done();
  }
  const tone = (status: string) => status === "connected" ? "accent" : status === "error" || status === "needs_auth" ? "warn" : "muted";
  return <div class="panel">
    <div class="panel-toolbar"><p class="muted small">Remote MCP servers work from anywhere. Local command servers start a process on the host, so they can only be added from a browser on the host machine itself.</p><div class="toolbar-actions"><button onClick={() => void act({ ImportConnectors: { source: "all", names: [] } })} title="Import from Claude Desktop, Claude Code and Cursor">Import</button><button class="primary" onClick={() => setAdding(!adding())}><Icon name="plus" size={14} />Add connector</button></div></div>
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    <Show when={adding()}><form class="form-card" onSubmit={add}><div class="form-grid"><label>Name<input required value={name()} onInput={(event) => setName(event.currentTarget.value)} placeholder="linear" /></label><label>Kind<select aria-label="Connector kind" value={local() ? "local" : "remote"} onChange={(event) => setLocal(event.currentTarget.value === "local")}><option value="remote">Remote server (URL)</option><option value="local">Local command</option></select></label><label>{local() ? "Command" : "Server URL"}<input required type={local() ? "text" : "url"} value={url()} onInput={(event) => setUrl(event.currentTarget.value)} placeholder={local() ? "npx -y @modelcontextprotocol/server-filesystem ~/notes" : "https://mcp.example.com/sse"} /></label><label class="check"><input type="checkbox" checked={bearer()} onChange={(event) => setBearer(event.currentTarget.checked)} /> Needs a bearer token (set it in the terminal: tokens never cross the browser)</label></div><div class="form-actions"><button type="button" onClick={() => setAdding(false)}>Cancel</button><button class="primary" type="submit">Add</button></div></form></Show>
    <div class="list">
      <For each={rows() ?? []} fallback={<Show when={rows()} fallback={<p class="muted">Loading connectors…</p>}><Empty icon="plug" title="No connectors">Connect outside services (issue trackers, docs, databases) over MCP.</Empty></Show>}>{(row) => <article class="job-card" classList={{ disabled: !row.enabled }}>
        <div class="job-head"><Icon name="plug" size={16} class="row-icon" /><button class="row-title" aria-expanded={open() === row.name} onClick={() => setOpen(open() === row.name ? undefined : row.name)}><strong>{row.name}</strong><small>{row.target}{row.detail ? ` · ${row.detail}` : ""}</small></button><Badge tone={tone(row.status)}>{row.status.replace("_", " ")}</Badge>
          <button class="toggle" classList={{ on: row.enabled }} role="switch" aria-checked={row.enabled} aria-label={`Enable ${row.name}`} onClick={() => void act({ SetConnectorEnabled: { name: row.name, on: !row.enabled } })}><span /></button>
          <button class="icon-button danger" aria-label={`Remove ${row.name}`} onClick={() => { if (window.confirm(`Remove connector ${row.name}?`)) void act({ RemoveConnector: { name: row.name } }); }}><Icon name="trash" size={14} /></button>
        </div>
        <Show when={open() === row.name}><div class="job-body"><Show when={row.skipped.length}><p class="muted small">Left out: {row.skipped.join(" · ")}</p></Show>
          <div class="table-wrap"><table class="data-table"><thead><tr><th>Tool</th><th>Effect</th><th>Policy</th></tr></thead><tbody><For each={row.tools} fallback={<tr><td colSpan={3} class="muted">No tools listed yet.</td></tr>}>{(tool) => <tr><td><strong>{tool.title ?? tool.name}</strong><small class="cell-sub">{tool.description}</small></td><td>{tool.read_only ? "read-only" : tool.words || "writes"}</td><td><select aria-label={`Policy for ${tool.name}`} value={tool.policy ?? "default"} onChange={(event) => void act({ SetConnectorPolicy: { name: row.name, tool: tool.name, policy: event.currentTarget.value } })}><option value="default">default</option><option value="allow">allow</option><option value="ask">ask</option><option value="deny">deny</option></select></td></tr>}</For></tbody></table></div>
        </div></Show>
      </article>}</For>
    </div>
  </div>;
}
