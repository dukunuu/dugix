import { For, Show, createSignal, onCleanup, onMount } from "solid-js";
import type { AgentRow } from "./console";
import type { DugixStore } from "./state";
import { Badge, Empty, Icon, PageHeader } from "./ui";

const kindLabels: Record<string, string> = { claude: "Claude Code", codex: "Codex", pi: "Pi", opencode: "OpenCode", agy: "Antigravity" };

/** The fleet board: external agent CLIs started by you or by Dugix, with steer, check, merge and stop. */
export function AgentsPage(props: { store: DugixStore }) {
  const [agents, setAgents] = createSignal<AgentRow[]>();
  const [kinds, setKinds] = createSignal<string[]>(["claude", "codex", "pi", "opencode", "agy"]);
  const [error, setError] = createSignal("");
  const [starting, setStarting] = createSignal(false);
  const [kind, setKind] = createSignal("claude");
  const [prompt, setPrompt] = createSignal("");
  const [role, setRole] = createSignal("");
  const [model, setModel] = createSignal("");
  const [isolate, setIsolate] = createSignal(true);
  const [steer, setSteer] = createSignal<Record<number, string>>({});
  async function load() {
    try { const value = await props.store.api.request<{ agents: AgentRow[]; kinds: string[] }>("/v1/console/agents"); setAgents(value.agents); setKinds(value.kinds); setError(""); }
    catch (reason) { setError(String(reason)); setAgents([]); }
  }
  onMount(() => { void load(); const timer = window.setInterval(() => void load(), 2000); onCleanup(() => window.clearInterval(timer)); });
  const fleet = async (action: unknown) => { if (await props.store.command({ Fleet: { action } })) await load(); };
  async function start(event: SubmitEvent) {
    event.preventDefault();
    if (!prompt().trim()) return;
    await fleet({ Start: { kind: kind(), prompt: prompt().trim(), model: model().trim() || null, isolate: isolate(), role: role().trim() || null, cwd: null } });
    setPrompt(""); setRole(""); setStarting(false);
  }
  const tone = (state: string) => state === "working" ? "accent" : state === "blocked" ? "warn" : state.startsWith("exited") ? "danger" : "muted";
  const uptime = (secs: number) => secs >= 3600 ? `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m` : secs >= 60 ? `${Math.floor(secs / 60)}m` : `${secs}s`;
  return <section class="workspace-page agents-page">
    <PageHeader eyebrow="AGENTS" title="Fleet" subtitle="Coding agents running beside Dugix. Agents in a worktree get their own branch to check and merge." actions={<button class="primary" onClick={() => setStarting(!starting())}><Icon name="plus" size={14} />Start agent</button>} />
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    <Show when={starting()}><form class="form-card" onSubmit={start}><div class="form-grid">
      <label>Agent<select value={kind()} onChange={(event) => setKind(event.currentTarget.value)}><For each={kinds()}>{(value) => <option value={value}>{kindLabels[value] ?? value}</option>}</For></select></label>
      <label>Role (optional)<input value={role()} onInput={(event) => setRole(event.currentTarget.value)} placeholder="reviewer" /></label>
      <label class="span-2">Task<textarea required value={prompt()} onInput={(event) => setPrompt(event.currentTarget.value)} placeholder="What should it do?" /></label>
      <label>Model (optional, in the CLI's own naming)<input value={model()} onInput={(event) => setModel(event.currentTarget.value)} /></label>
      <label class="check"><input type="checkbox" checked={isolate()} onChange={(event) => setIsolate(event.currentTarget.checked)} /> Own worktree and branch when the folder is a git repository</label>
    </div><div class="form-actions"><button type="button" onClick={() => setStarting(false)}>Cancel</button><button class="primary" type="submit">Start</button></div></form></Show>
    <div class="agent-grid">
      <For each={agents() ?? []} fallback={<Show when={agents()} fallback={<p class="muted">Loading the fleet…</p>}><Empty icon="agents" title="No agents running">Start Claude Code, Codex and others here, or ask Dugix to delegate a task.</Empty></Show>}>{(agent) => <article class="agent-card">
        <header><div><strong>{agent.name}</strong><small>{agent.title}</small></div><Badge tone={tone(agent.state)}>{agent.state}</Badge></header>
        <div class="agent-meta"><Show when={agent.role}><span>{agent.role}</span></Show><span>{uptime(agent.uptime_secs)}</span><Show when={agent.branch}><code>{agent.branch}</code></Show><Show when={agent.manual}><span>your terminal</span></Show></div>
        <pre class="agent-screen">{agent.last_line || " "}</pre>
        <code class="agent-home" title={agent.home}>{agent.home}</code>
        <Show when={!agent.manual && !agent.state.startsWith("exited")}><form class="agent-steer" onSubmit={(event) => { event.preventDefault(); const text = steer()[agent.id]?.trim(); if (text) { void fleet({ Send: { id: agent.id, text } }); setSteer({ ...steer(), [agent.id]: "" }); } }}><input aria-label={`Message ${agent.name}`} placeholder="Send a follow-up…" value={steer()[agent.id] ?? ""} onInput={(event) => setSteer({ ...steer(), [agent.id]: event.currentTarget.value })} /><button class="icon-button" aria-label="Send follow-up" type="submit"><Icon name="send" size={14} /></button></form></Show>
        <footer><Show when={agent.branch}><button onClick={() => void fleet({ Check: { id: agent.id } })}>Check</button><button onClick={() => { if (window.confirm(`Merge ${agent.name}'s changes into your tree (staged)?`)) void fleet({ Merge: { id: agent.id } }); }}>Merge</button></Show><Show when={!agent.state.startsWith("exited")}><button class="danger" onClick={() => void fleet({ Stop: { id: agent.id } })}>Stop</button></Show></footer>
      </article>}</For>
    </div>
  </section>;
}
