import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { AppsPage } from "./Apps";
import { relativeTime, type Harness, type LibraryEntry } from "./console";
import { MediaPage } from "./Media";
import type { Router } from "./router";
import type { DugixStore } from "./state";
import type { UsageEntry } from "./types";
import { Badge, Empty, Icon, PageHeader, Tabs, type TabItem } from "./ui";
import { PinnedPanels, StudioView } from "./Studio";

export type LibraryTab = "files" | "apps" | "documents";
const tabs: TabItem<LibraryTab>[] = [
  { id: "files", label: "Files", icon: "files", hint: "Documents, images, videos and scripts in this space" },
  { id: "apps", label: "Apps", icon: "apps", hint: "Mini-apps Dugix built in this space" },
  { id: "documents", label: "Documents", icon: "library", hint: "Decks, docs and sheets" },
];

/** Everything you and Dugix made in the open space: files, mini-apps, and documents. */
export function LibraryPage(props: { store: DugixStore; router: Router; tab: string | undefined; item?: string; onAttach: (markdown: string) => void; onDiscuss: (text: string) => void; onStudio: (path?: string) => void }) {
  const tab = createMemo<LibraryTab>(() => tabs.some((item) => item.id === props.tab) ? props.tab as LibraryTab : "files");
  return <section class="workspace-page library-page">
    <PageHeader eyebrow={props.store.state.snapshot?.active_space_name ?? ""} title={tabs.find((item) => item.id === tab())!.label} subtitle={tabs.find((item) => item.id === tab())!.hint} />
    <Tabs label="Library" items={tabs} value={tab()} onChange={(value) => props.router.go("library", value)} />
    <div class="tab-body">
      <Show when={tab() === "files"}><MediaPage store={props.store} onAttach={props.onAttach} /></Show>
      <Show when={tab() === "apps"}><PinnedPanels store={props.store} /><AppsPage store={props.store} /></Show>
      <Show when={tab() === "documents" && !props.item}><LibraryPanel store={props.store} router={props.router} onDiscuss={props.onDiscuss} onStudio={props.onStudio} /></Show>
      <Show when={tab() === "documents" && props.item}><StudioView store={props.store} router={props.router} path={props.item!} onDiscuss={props.onDiscuss} /></Show>
    </div>
  </section>;
}

/** Spend and reliability: tokens, cache and cost, then where tools failed this week. */
export function UsagePage(props: { store: DugixStore; router: Router; section?: string }) {
  let health!: HTMLDivElement;
  createEffect(() => { if (props.section === "health") queueMicrotask(() => health?.scrollIntoView({ block: "start" })); });
  return <section class="workspace-page usage-page">
    <PageHeader eyebrow="All spaces" title="Usage" subtitle="Tokens, cache hits and cost by model." />
    <UsagePanel store={props.store} />
    <div ref={health} class="usage-health"><h2 class="section-title">Tool health</h2><p class="muted small">Tool calls that failed in the last seven days.</p><HarnessPanel store={props.store} router={props.router} /></div>
  </section>;
}

function LibraryPanel(props: { store: DugixStore; router: Router; onDiscuss: (text: string) => void; onStudio: (path?: string) => void }) {
  const [entries, setEntries] = createSignal<LibraryEntry[]>();
  const [kind, setKind] = createSignal("all");
  const [error, setError] = createSignal("");
  async function load() {
    try { setEntries((await props.store.api.request<{ entries: LibraryEntry[] }>("/v1/console/library")).entries); setError(""); }
    catch (reason) { setError(String(reason)); setEntries([]); }
  }
  createEffect(() => { props.store.state.snapshot?.active_space_id; void load(); });
  const shown = createMemo(() => (entries() ?? []).filter((entry) => kind() === "all" || entry.kind === kind()));
  const unit = (entry: LibraryEntry) => entry.kind === "deck" ? "slide" : entry.kind === "doc" ? "block" : "row";
  return <div class="panel">
    <div class="panel-toolbar"><div class="segmented" role="group" aria-label="Library kind"><For each={["all", "deck", "doc", "sheet"]}>{(value) => <button classList={{ selected: kind() === value }} onClick={() => setKind(value)}>{value === "all" ? "All" : `${value[0].toUpperCase()}${value.slice(1)}s`}</button>}</For></div><button onClick={() => void load()}>Refresh</button></div>
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    <div class="card-grid">
      <For each={shown()} fallback={<Empty icon="library" title={entries() ? "Nothing in the library yet" : "Loading…"}>Ask Dugix for a deck or a document and it lands here.</Empty>}>{(entry) => <article class="library-card">
        <div class="library-kind" data-kind={entry.kind}><Icon name={entry.kind === "deck" ? "apps" : entry.kind === "doc" ? "files" : "usage"} size={18} /><span>{entry.kind}</span></div>
        <strong>{entry.title}</strong>
        <small>{entry.count} {unit(entry)}{entry.count === 1 ? "" : "s"} · {relativeTime(entry.modified)}<Show when={entry.design}> · {entry.design}</Show></small>
        <code>{entry.path}</code>
        <div class="card-actions"><button class="primary" onClick={() => props.onStudio(entry.path)}>Open in studio</button><button onClick={() => props.onDiscuss(`Open ${entry.path} and `)}>Edit in chat</button></div>
      </article>}</For>
    </div>
  </div>;
}

export function UsagePanel(props: { store: DugixStore }) {
  const state = props.store.state;
  const [range, setRange] = createSignal("week");
  createEffect(() => { void props.store.loadUsage(range()); });
  const usage = () => state.usage;
  const totals = () => usage()?.totals;
  const tokens = (row: { prompt_tokens: number; completion_tokens: number }) => row.prompt_tokens + row.completion_tokens;
  const maxCost = createMemo(() => Math.max(0.000001, ...(usage()?.by_model ?? []).map((row) => row.cost ?? 0)));
  return <div class="panel usage-panel">
    <div class="panel-toolbar"><div class="segmented" role="group" aria-label="Usage range"><For each={[["day", "24h"], ["week", "7d"], ["month", "30d"], ["all", "All"]]}>{([value, label]) => <button classList={{ selected: range() === value }} onClick={() => setRange(value)}>{label}</button>}</For></div><Show when={state.usageLoading}><span class="muted small">Refreshing…</span></Show></div>
    <Show when={totals()} fallback={<Show when={state.error} fallback={<p class="muted">Loading usage…</p>}><p class="error-banner" role="alert">{state.error}</p></Show>}>{(value) => <>
      <div class="metric-grid">
        <div class="metric"><span>Requests</span><strong>{value().requests.toLocaleString()}</strong></div>
        <div class="metric"><span>Tokens</span><strong>{formatCount(tokens(value()))}</strong><small>{formatCount(value().prompt_tokens)} in · {formatCount(value().completion_tokens)} out</small></div>
        <div class="metric"><span>Cost</span><strong>${value().cost.toFixed(value().cost >= 10 ? 2 : 4)}</strong></div>
        <div class="metric"><span>Cache hit rate</span><strong>{cacheRate(value())}%</strong><div class="meter"><span style={{ width: `${cacheRate(value())}%` }} /></div></div>
      </div>
      <h3 class="section-label">By model</h3>
      <div class="table-wrap"><table class="data-table"><thead><tr><th>Model</th><th>Requests</th><th>Tokens</th><th>Cost</th><th class="bar-col" /></tr></thead><tbody>
        <For each={usage()!.by_model} fallback={<tr><td colSpan={5} class="muted">No usage recorded for this range.</td></tr>}>{(row: UsageEntry) => <tr><td><code>{row.model ?? row.backend}</code></td><td>{row.requests ?? 0}</td><td>{formatCount(tokens(row))}</td><td>${(row.cost ?? 0).toFixed(4)}</td><td class="bar-col"><span class="bar" style={{ width: `${((row.cost ?? 0) / maxCost()) * 100}%` }} /></td></tr>}</For>
      </tbody></table></div>
      <h3 class="section-label">By backend</h3>
      <div class="list"><For each={usage()!.by_backend}>{(row) => <div class="usage-row"><span>{row.backend}</span><span>{row.requests ?? 0} requests · {formatCount(tokens(row))} tokens · ${(row.cost ?? 0).toFixed(4)}</span></div>}</For></div>
    </>}</Show>
  </div>;
}

function HarnessPanel(props: { store: DugixStore; router: Router }) {
  const [report, setReport] = createSignal<Harness>();
  const [error, setError] = createSignal("");
  async function load() { try { setReport(await props.store.api.request<Harness>("/v1/console/harness")); setError(""); } catch (reason) { setError(String(reason)); } }
  createEffect(() => { void load(); });
  const rate = () => { const value = report(); return value && value.calls ? Math.round((value.failures / value.calls) * 1000) / 10 : 0; };
  return <div class="panel">
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    <Show when={report()} fallback={<Show when={!error()}><p class="muted">Loading…</p></Show>}>{(value) => <>
      <div class="metric-grid three">
        <div class="metric"><span>Tool calls (7 days)</span><strong>{value().calls.toLocaleString()}</strong></div>
        <div class="metric"><span>Failures</span><strong>{value().failures.toLocaleString()}</strong></div>
        <div class="metric"><span>Failure rate</span><strong>{rate()}%</strong><div class="meter warn"><span style={{ width: `${Math.min(100, rate())}%` }} /></div></div>
      </div>
      <div class="table-wrap"><table class="data-table"><thead><tr><th>Tool</th><th>Action</th><th>Error</th><th>Count</th><th>Last seen</th></tr></thead><tbody>
        <For each={value().rows} fallback={<tr><td colSpan={5} class="muted">No tool failures this week.</td></tr>}>{(row) => <tr><td><code>{row.tool}</code></td><td>{row.action || "—"}</td><td><Badge tone="warn">{row.error_kind}</Badge></td><td>{row.count}</td><td>{relativeTime(row.last_at)}</td></tr>}</For>
      </tbody></table></div>
    </>}</Show>
  </div>;
}

function formatCount(value: number) { return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value); }
function cacheRate(totals: { rated_prompt_tokens: number; rated_cache_read_tokens: number }) { return totals.rated_prompt_tokens ? Math.round((totals.rated_cache_read_tokens / totals.rated_prompt_tokens) * 100) : 0; }
