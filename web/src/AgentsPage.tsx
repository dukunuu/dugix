import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { AgentTerminal } from "./AgentTerminal";
import type { AgentRow } from "./console";
import { FolderField } from "./FolderPicker";
import { Modal } from "./kit";
import type { DugixStore } from "./state";
import { Badge, Empty, Icon, Tabs } from "./ui";

const kindLabels: Record<string, string> = { claude: "Claude Code", codex: "Codex", pi: "Pi", agy: "Antigravity" };
type Row = AgentRow & { changes?: string | null; check?: { label: string; running: boolean; passed: boolean; tail: string } | null };

/** The fleet board: agent CLIs and your own shells, each with its live
 * terminal, its changes, and check / merge / stop, started in any folder on
 * the host machine. */
export function AgentsPage(props: { store: DugixStore }) {
  const [agents, setAgents] = createSignal<Row[]>();
  const [kinds, setKinds] = createSignal<string[]>([]);
  const [defaultCwd, setDefaultCwd] = createSignal("");
  const [selected, setSelected] = createSignal<number>();
  const [starting, setStarting] = createSignal<"agent" | "shell">();
  const [error, setError] = createSignal("");
  let stopped = false;
  let inFlight = false;
  let timer = 0;
  async function load() {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const value = await props.store.api.request<{ agents: Row[]; kinds: string[]; default_cwd: string | null }>("/v1/console/agents");
      if (stopped) return;
      setAgents(value.agents); setKinds(value.kinds); setDefaultCwd(value.default_cwd ?? "");
      if (selected() === undefined || !value.agents.some((agent) => agent.id === selected())) setSelected(value.agents[0]?.id);
      setError("");
    } catch (reason) {
      if (stopped) return;
      setError(String(reason));
      if (!agents()) setAgents([]);
    } finally { inFlight = false; }
  }
  onMount(() => {
    void load();
    timer = window.setInterval(() => { if (!document.hidden) void load(); }, 1500);
  });
  onCleanup(() => { stopped = true; window.clearInterval(timer); });
  const current = createMemo(() => agents()?.find((agent) => agent.id === selected()));
  const tone = (state: string) => state === "working" ? "accent" : state === "blocked" ? "warn" : state.startsWith("exited") ? "danger" : "muted";
  const uptime = (secs: number) => secs >= 3600 ? `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m` : secs >= 60 ? `${Math.floor(secs / 60)}m` : `${secs}s`;
  return <section class="agents-screen">
    <aside class="agent-rail" aria-label="Agents">
      <div class="agent-rail-head"><div><h1>Agents</h1><p class="muted small">Coding agents and shells on the host</p></div></div>
      <div class="agent-rail-actions"><button class="primary" onClick={() => setStarting("agent")}><Icon name="plus" size={14} />Agent</button><button onClick={() => setStarting("shell")} title="Your own shell, on this machine's browser only"><Icon name="terminal" size={14} />Shell</button></div>
      <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
      <div class="agent-list">
        <For each={agents() ?? []} fallback={<Show when={agents()} fallback={<p class="muted small">Loading…</p>}><p class="muted small agent-none">No agents yet. Start Claude Code, Codex and others in any folder, or ask Dugix to delegate.</p></Show>}>{(agent) =>
          <button class="agent-item" classList={{ selected: agent.id === selected() }} onClick={() => setSelected(agent.id)}>
            <span class="state-dot" data-state={agent.state.split(" ")[0]} />
            <span class="agent-item-main"><strong>{agent.name}</strong><small>{agent.title || agent.last_line || "—"}</small><small class="agent-item-meta">{agent.branch ? `⎇ ${agent.branch}` : agent.home.split("/").pop()}{agent.changes ? ` · ${agent.changes}` : ""}</small></span>
          </button>
        }</For>
      </div>
    </aside>
    <div class="agent-main">
      <Show when={current()} fallback={<div class="agent-empty"><Empty icon="agents" title="Pick or start an agent">Each agent runs its CLI in a real terminal on the host. You can watch it, type into it, check and merge its branch.</Empty></div>}>{(agent) => <AgentDetail store={props.store} agent={agent()} tone={tone(agent().state)} uptime={uptime(agent().uptime_secs)} onChanged={() => void load()} />}</Show>
    </div>
    <Show when={starting()}><StartDialog store={props.store} mode={starting()} kinds={kinds()} defaultCwd={defaultCwd()} onClose={() => setStarting(undefined)} onStarted={(id) => { setStarting(undefined); void load().then(() => { if (id !== null && id !== undefined) setSelected(id); }); }} /></Show>
  </section>;
}

function AgentDetail(props: { store: DugixStore; agent: Row; tone: string; uptime: string; onChanged: () => void }) {
  const [tab, setTab] = createSignal<"terminal" | "changes">("terminal");
  const [diff, setDiff] = createSignal<string>();
  const [message, setMessage] = createSignal("");
  const agent = () => props.agent;
  const agentId = createMemo(() => props.agent.id);
  const alive = () => !agent().state.startsWith("exited");
  const fleet = async (action: unknown) => { if (await props.store.command({ Fleet: { action } })) props.onChanged(); };
  createEffect(() => { agentId(); setDiff(undefined); setTab("terminal"); });
  createEffect(() => {
    const id = agentId();
    if (tab() === "changes") {
      void props.store.api.request<{ diff: string }>(`/v1/console/agents/diff?id=${id}`)
        .then((value) => { if (agentId() === id) setDiff(value.diff); })
        .catch((reason) => { if (agentId() === id) setDiff(String(reason)); });
    }
  });
  return <div class="agent-detail">
    <header class="agent-head">
      <div class="agent-title"><div class="agent-name"><strong>{agent().name}</strong><Badge tone={props.tone as "accent"}>{agent().state}</Badge><Show when={agent().role}><Badge>{agent().role}</Badge></Show><Show when={agent().manual}><Badge>your shell</Badge></Show></div>
        <small><code title={agent().home}>{agent().home}</code>{agent().branch ? ` · ⎇ ${agent().branch}` : ""} · up {props.uptime}{agent().changes ? ` · ${agent().changes}` : ""}</small></div>
      <div class="toolbar-actions">
        <Show when={agent().branch}><button onClick={() => void fleet({ Check: { id: agent().id } })} title="Run the project's check in its checkout"><Icon name="check" size={14} />Check</button><button onClick={() => { if (window.confirm(`Merge ${agent().name}'s changes into your tree (staged)?`)) void fleet({ Merge: { id: agent().id } }); }}>Merge</button></Show>
        <Show when={alive()}><button class="danger" onClick={() => void fleet({ Stop: { id: agent().id } })}><Icon name="stop" size={12} />Stop</button></Show>
      </div>
    </header>
    <Show when={agent().check}>{(check) => <div class="check-strip" classList={{ passed: check().passed, running: check().running }}><span>{check().running ? "Checking…" : check().passed ? "Check passed" : "Check failed"}</span><code>{check().label}</code><Show when={check().tail && !check().passed}><pre>{check().tail}</pre></Show></div>}</Show>
    <Tabs label="Agent view" value={tab()} onChange={setTab} items={[{ id: "terminal", label: "Terminal", icon: "terminal" }, { id: "changes", label: "Changes", icon: "files", hint: agent().branch ? "What it changed on its branch" : "Changes since it started" }]} />
    <Show when={tab() === "terminal"}>
      <Show when={alive()} fallback={<div class="agent-exited">This agent exited. Its last screen: <pre>{agent().last_line}</pre></div>}>
        {/* Keyed so switching agents mounts a fresh terminal without remounting on background polls. */}
        <For each={[agentId()]}>{(id) => <AgentTerminal store={props.store} id={id} onExit={props.onChanged} />}</For>
      </Show>
      <Show when={alive() && !agent().manual}><form class="agent-steer" onSubmit={(event) => { event.preventDefault(); const text = message().trim(); if (text) { void fleet({ Send: { id: agent().id, text } }); setMessage(""); } }}><Icon name="send" size={14} /><input aria-label={`Message ${agent().name}`} placeholder="Send a follow-up as a new prompt (or click the terminal and type)" value={message()} onInput={(event) => setMessage(event.currentTarget.value)} /><button class="primary" type="submit" disabled={!message().trim()}>Send</button></form></Show>
    </Show>
    <Show when={tab() === "changes"}><Show when={diff() !== undefined} fallback={<p class="muted">Loading changes…</p>}><DiffView text={diff()!} /></Show></Show>
  </div>;
}

function DiffView(props: { text: string }) {
  const lines = createMemo(() => props.text.split("\n"));
  return <Show when={props.text.trim()} fallback={<Empty icon="files" title="No changes yet" />}><pre class="diff-view">{<For each={lines()}>{(line) => <span classList={{ add: line.startsWith("+") && !line.startsWith("+++"), del: line.startsWith("-") && !line.startsWith("---"), hunk: line.startsWith("@@"), file: line.startsWith("diff ") || line.startsWith("+++") || line.startsWith("---") }}>{line}{"\n"}</span>}</For>}</pre></Show>;
}

function StartDialog(props: { store: DugixStore; mode: "agent" | "shell" | undefined; kinds: string[]; defaultCwd: string; onClose: () => void; onStarted: (id: number | null) => void }) {
  const mode = () => props.mode ?? "agent";
  const [kind, setKind] = createSignal(props.kinds[0] ?? "");
  const [prompt, setPrompt] = createSignal("");
  const [cwd, setCwd] = createSignal(props.defaultCwd);
  const [role, setRole] = createSignal("");
  const [model, setModel] = createSignal("");
  const [command, setCommand] = createSignal("");
  const [isolate, setIsolate] = createSignal(mode() === "agent");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  async function start(event: SubmitEvent) {
    event.preventDefault();
    setBusy(true); setError("");
    try {
      const result = await props.store.api.request<{ id: number | null }>("/v1/console/agents/start", { method: "POST", body: JSON.stringify(mode() === "shell" ? { shell: true, command: command(), cwd: cwd(), isolate: isolate(), role: role() } : { kind: kind(), prompt: prompt(), model: model(), cwd: cwd(), isolate: isolate(), role: role() }) });
      props.onStarted(result.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }
  return <Modal open={Boolean(props.mode)} onClose={props.onClose} title={mode() === "shell" ? "Open a shell" : "Start an agent"} eyebrow="Fleet" closeLabel="Close" class="start-agent" footer={
    <><button type="button" onClick={props.onClose}>Cancel</button><button class="primary" type="submit" form="start-agent-form" disabled={busy() || (mode() === "agent" && (!prompt().trim() || !kind()))}>{busy() ? "Starting…" : mode() === "shell" ? "Open shell" : "Start"}</button></>
  }>
    <form id="start-agent-form" class="dialog-body start-body" onSubmit={start}>
      <Show when={mode() === "agent"}>
        <Show when={props.kinds.length === 0}><p class="error-banner" role="alert">No agent CLI found on the host's PATH (claude, codex, pi, agy). Install one, or open a shell instead.</p></Show>
        <div class="kind-picker" role="radiogroup" aria-label="Agent"><For each={props.kinds}>{(value) => <button type="button" role="radio" aria-checked={kind() === value} classList={{ selected: kind() === value }} onClick={() => setKind(value)}><Icon name="agents" size={15} />{kindLabels[value] ?? value}</button>}</For></div>
        <label class="field">Task<textarea required rows={4} value={prompt()} onInput={(event) => setPrompt(event.currentTarget.value)} placeholder="What should it do?" ref={(element) => queueMicrotask(() => element.focus())} /></label>
      </Show>
      <FolderField store={props.store} label="Folder" value={cwd()} onChange={setCwd} />
      <Show when={mode() === "shell"}><label class="field">Run first (optional)<input value={command()} onInput={(event) => setCommand(event.currentTarget.value)} placeholder="npm run dev" spellcheck={false} /></label></Show>
      <div class="form-grid">
        <label class="field">Role (optional)<input value={role()} onInput={(event) => setRole(event.currentTarget.value)} placeholder="reviewer" /></label>
        <Show when={mode() === "agent"}><label class="field">Model (optional, CLI naming)<input value={model()} onInput={(event) => setModel(event.currentTarget.value)} /></label></Show>
      </div>
      <label class="check"><input type="checkbox" checked={isolate()} onChange={(event) => setIsolate(event.currentTarget.checked)} /> Own git worktree and branch when the folder is a repository</label>
      <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    </form>
  </Modal>;
}
