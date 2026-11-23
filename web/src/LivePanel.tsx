import { For, Match, Show, Switch, createContext, createEffect, createSignal, onCleanup, onMount, useContext, type JSX } from "solid-js";
import { markdown } from "./markdown";
import type { DugixStore } from "./state";
import { Icon } from "./ui";
import "./live-panels.css";

/* Interactive dugix-ui panels. The host evaluates the program (the same
 * Session the terminal runs) and returns a view tree; every interaction goes
 * back to the host, which saves state under the terminal's panel key. */

type Json = Record<string, unknown>;
interface PanelView {
  title: string;
  nodes: Json[];
  timers: boolean;
  animating: boolean;
  keys: boolean;
  data: boolean;
  needs_load: boolean;
  data_hint: string | null;
  pending_url: string | null;
  static: boolean;
  error: string;
  accent: string;
  message?: string;
  answer?: boolean;
  payload?: unknown;
  copy?: string;
}

/** What a panel may do in the surrounding chat: put a reviewed message in the composer, or answer now. */
export const PanelHost = createContext<{ review: (text: string) => void; motion: () => boolean }>();

/** One `dugix-ui` fence found in a reply. */
export interface UiBlock { start: number; end: number; source: string }

/** Find closed `dugix-ui` fences the way the core does (``` or ~~~, three or more). */
export function uiBlocks(content: string): UiBlock[] {
  const blocks: UiBlock[] = [];
  let fence: { marker: string; length: number; ui: boolean; start: number } | null = null;
  let source = "";
  let offset = 0;
  for (const raw of content.split(/(?<=\n)/)) {
    const line = raw.replace(/\r?\n$/, "");
    if (fence) {
      const trimmed = line.trimStart();
      let count = 0;
      while (trimmed[count] === fence.marker) count++;
      if (count >= fence.length && trimmed.slice(count).trim() === "") {
        if (fence.ui) blocks.push({ start: fence.start, end: offset + raw.length, source });
        fence = null; source = "";
      } else if (fence.ui) source += `${line}\n`;
    } else if (!line.startsWith("    ") && !line.startsWith("\t")) {
      const trimmed = line.replace(/^[ \t>]+/, "");
      const marker = trimmed[0];
      let length = 0;
      if (marker === "`" || marker === "~") while (trimmed[length] === marker) length++;
      if (length >= 3) {
        const lang = trimmed.slice(length).trim().split(/\s+/)[0] ?? "";
        fence = { marker, length, ui: lang.toLowerCase() === "dugix-ui", start: offset };
      }
    }
    offset += raw.length;
  }
  return blocks;
}

/** Mounted, pinnable panels in display order, so `/pin-panel` can pin the newest one like the terminal. */
const mounted: { pin: (name?: string) => Promise<void> }[] = [];
export async function pinLatestPanel(name?: string): Promise<boolean> {
  const latest = mounted.at(-1);
  if (!latest) return false;
  await latest.pin(name);
  return true;
}

const keyNames: Record<string, string> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right", " ": "space", Enter: "enter", Backspace: "backspace" };

export function LivePanel(props: { store: DugixStore; program?: string; sessionId?: string | null; occurrence?: number; pinned?: string; compact?: boolean }) {
  const host = useContext(PanelHost);
  const id = `web-${crypto.randomUUID()}`;
  const [view, setView] = createSignal<PanelView>();
  const [failed, setFailed] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const motion = () => host?.motion() ?? true;
  let closed = false;
  let tickInFlight = false;
  let pollInFlight = false;
  let seq = 0;

  async function call(body: Json, callSeq = seq) {
    const result = await props.store.api.request<PanelView>("/v1/console/panel", { method: "POST", body: JSON.stringify({ id, ...body }) });
    if (closed || callSeq < seq) return;
    setView(result);
    if (result.copy) { try { await navigator.clipboard.writeText(result.copy); props.store.showStatus("Copied."); } catch { props.store.showStatus("Clipboard unavailable."); } }
    if (result.message) {
      const text = result.payload ? `${result.message}\n\n\`\`\`json\n${JSON.stringify(result.payload, null, 2)}\n\`\`\`` : result.message;
      if (result.answer) void props.store.command({ Send: { text } });
      else if (host) { host.review(text); props.store.showStatus("Panel response is in the composer for review — edit it or press Enter to send."); }
    }
    if (result.pending_url) {
      const ok = window.confirm(`Open ${result.pending_url}?`);
      if (ok) window.open(result.pending_url, "_blank", "noopener,noreferrer");
      void act("url", { confirmed: ok });
    }
  }
  async function act(op: string, extra: Json = {}) {
    const isTick = op === "tick";
    const isPoll = op === "poll";
    if (isTick) { if (tickInFlight) return; tickInFlight = true; }
    else if (isPoll) { if (pollInFlight) return; pollInFlight = true; }
    else { if (busy()) return; setBusy(true); }
    const callSeq = isTick || isPoll ? seq : ++seq;
    try { await call({ op, ...extra }, callSeq); }
    catch (error) { if (!isTick && !isPoll) props.store.showStatus(error instanceof Error ? error.message : String(error)); }
    finally {
      if (isTick) tickInFlight = false;
      else if (isPoll) pollInFlight = false;
      else setBusy(false);
    }
  }
  let timer = 0;
  let poll = 0;
  onMount(() => {
    const open = props.pinned ? { op: "open_pinned", pinned: props.pinned, motion: motion() } : { op: "open", program: props.program, session_id: props.sessionId ?? null, occurrence: props.occurrence ?? 0, motion: motion() };
    const openSeq = ++seq;
    call(open, openSeq).catch((error) => setFailed(error instanceof Error ? error.message : String(error)));
    timer = window.setInterval(() => {
      const value = view();
      if (!value || document.hidden) return;
      if (value.timers || (value.animating && motion())) void act("tick");
    }, 120);
    poll = window.setInterval(() => { const value = view(); if (value?.data && !document.hidden) void act("poll"); }, 1500);
  });
  onCleanup(() => { window.clearInterval(timer); window.clearInterval(poll); });
  const handle = { pin };
  if (!props.pinned) { mounted.push(handle); onCleanup(() => { const at = mounted.indexOf(handle); if (at >= 0) mounted.splice(at, 1); }); }
  onCleanup(() => { closed = true; void props.store.api.request("/v1/console/panel", { method: "POST", body: JSON.stringify({ id, op: "close" }) }).catch(() => undefined); });
  async function pin(given?: string) {
    const name = given ?? window.prompt("Pin this panel as a mini-app. Name (a-z, 0-9, dashes):", "");
    if (name === null) return;
    try { const result = await props.store.api.request<{ pinned: { name: string } }>("/v1/console/panel", { method: "POST", body: JSON.stringify({ id, op: "pin", name: name.trim() }) }); props.store.showStatus(`Pinned as ${result.pinned.name} · open it from Library → Apps`); }
    catch (error) { props.store.showStatus(error instanceof Error ? error.message : String(error)); }
  }
  function onKey(event: KeyboardEvent) {
    const value = view();
    if (!value?.keys || event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) return;
    const key = keyNames[event.key] ?? (event.key.length === 1 ? event.key.toLowerCase() : "");
    if (!key) return;
    event.preventDefault();
    void act("key", { key });
  }
  return <Show when={view()} fallback={<Show when={failed()} fallback={<div class="lp-panel lp-loading"><span class="spinner" /> Loading panel…</div>}><pre class="lp-fallback"><code>{props.program}</code></pre><p class="lp-error">{failed()}</p></Show>}>{(value) =>
    <section class="lp-panel" classList={{ busy: busy(), compact: props.compact }} data-accent={value().accent} tabindex={value().keys ? 0 : undefined} onKeyDown={onKey} aria-label={value().title}>
      <header class="lp-head"><strong>{value().title}</strong><span class="lp-tag">{value().static ? "PANEL" : "INTERACTIVE"}</span><Show when={!props.pinned && !value().static}><button class="icon-button" aria-label="Pin panel as an app" title="Pin as a mini-app" onClick={() => void pin()}><Icon name="star" size={13} /></button></Show></header>
      <Show when={value().needs_load}><div class="lp-load"><span>{value().data_hint ?? "This panel loads live data with tools."}</span><button onClick={() => void act("load")}>Load data</button></div></Show>
      <Show when={!value().needs_load && value().data_hint}><p class="lp-hint">{value().data_hint}</p></Show>
      <div class="lp-body"><Nodes nodes={value().nodes} act={act} /></div>
      <Show when={value().keys}><p class="lp-hint">Click the panel, then use the keyboard.</p></Show>
      <Show when={value().error}><p class="lp-error" role="alert">{value().error}</p></Show>
    </section>
  }</Show>;
}

type Act = (op: string, extra?: Json) => Promise<void>;
const s = (value: unknown) => (typeof value === "string" ? value : value === null || value === undefined ? "" : String(value));
const n = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : Number(value) || 0);
const list = (value: unknown) => (Array.isArray(value) ? value as Json[] : []);
const strings = (value: unknown) => (Array.isArray(value) ? value.map(s) : []);

function Nodes(props: { nodes: Json[]; act: Act }) {
  return <For each={props.nodes}>{(node) => <NodeView node={node} act={props.act} />}</For>;
}

function SliderField(props: { node: Json; act: (op: string, extra?: Json) => void }) {
  const [preview, setPreview] = createSignal<string | null>(null);
  createEffect(() => { props.node.value; setPreview(null); });
  return <label class="lp-field"><span>{s(props.node.label)} <output>{preview() ?? s(props.node.value)}</output></span><input type="range" min={n(props.node.min)} max={n(props.node.max)} step={n(props.node.step)} value={preview() ?? n(props.node.value)} onInput={(event) => setPreview(event.currentTarget.value)} onChange={(event) => props.act("slide", { fraction: (Number(event.currentTarget.value) - n(props.node.min)) / Math.max(n(props.node.max) - n(props.node.min), 1e-9) })} /></label>;
}

function NodeView(props: { node: Json; act: Act }): JSX.Element {
  const node = () => props.node;
  const i = () => n(node().i);
  const act = (op: string, extra: Json = {}) => void props.act(op, { node: i(), ...extra });
  const type = () => s(node().type);
  return <Switch fallback={<p class="lp-text muted">{s(node().text) || type()}</p>}>
    <Match when={type() === "text"}><p class="lp-text" data-tone={s(node().tone)}>{s(node().text)}</p></Match>
    <Match when={type() === "md"}><div class="markdown lp-md" innerHTML={markdown(s(node().text))} /></Match>
    <Match when={type() === "hero"}><div class="lp-hero"><Show when={node().image}><img src={s(node().image)} alt={s(node().alt)} /></Show><div><h3>{s(node().title)}</h3><Show when={node().subtitle}><p>{s(node().subtitle)}</p></Show></div><Show when={node().badge}><span class="lp-badge" data-tone="accent">{s(node().badge)}</span></Show></div></Match>
    <Match when={type() === "image"}><img class="lp-image" src={s(node().src)} alt={s(node().alt)} loading="lazy" /></Match>
    <Match when={type() === "divider"}><div class="lp-divider"><Show when={node().label}><span>{s(node().label)}</span></Show></div></Match>
    <Match when={type() === "spacer"}><div style={{ height: `${n(node().rows) * 10}px` }} /></Match>
    <Match when={type() === "quote"}><blockquote class="lp-quote">{s(node().text)}<Show when={node().by}><cite>— {s(node().by)}</cite></Show></blockquote></Match>
    <Match when={type() === "callout"}><div class="lp-callout" data-tone={s(node().tone)}><Show when={node().title}><strong>{s(node().title)}</strong></Show><p>{s(node().text)}</p></div></Match>
    <Match when={type() === "badge"}><span class="lp-badge" data-tone={s(node().tone)}>{s(node().text)}</span></Match>
    <Match when={type() === "code"}><div class="lp-code"><button class="icon-button" aria-label="Copy code" onClick={() => act("copy")}><Icon name="copy" size={13} /></button><pre><code>{s(node().source)}</code></pre></div></Match>
    <Match when={type() === "diagram"}><pre class="lp-diagram" aria-label={s(node().alt)}>{s(node().source)}</pre></Match>
    <Match when={type() === "kv"}><dl class="lp-kv"><For each={list(node().items) as unknown as string[][]}>{(pair) => <><dt>{pair[0]}</dt><dd>{pair[1]}</dd></>}</For></dl></Match>
    <Match when={type() === "cards"}><div class="lp-cards"><For each={list(node().items)}>{(card) => <article class="lp-card" data-tone={s(card.tone)}><Show when={card.image}><img src={s(card.image)} alt={s(card.alt)} /></Show><div class="lp-card-head"><strong>{s(card.title)}</strong><Show when={card.badge}><span class="lp-badge">{s(card.badge)}</span></Show></div><p>{s(card.text)}</p></article>}</For></div></Match>
    <Match when={type() === "columns"}><div class="lp-columns"><For each={list(node().items)}>{(column) => <div><strong>{s(column.title)}</strong><ul><For each={list(column.items)}>{(item) => <li data-mark={s(item.mark)}>{s(item.text)}</li>}</For></ul></div>}</For></div></Match>
    <Match when={type() === "stats"}><div class="lp-stats" classList={{ big: Boolean(node().big) }}><For each={list(node().items)}>{(stat) => <div class="lp-stat" data-tone={s(stat.tone)}><strong>{s(stat.value)}</strong><span>{s(stat.label)}</span><Show when={stat.delta}><small>{s(stat.delta)}</small></Show></div>}</For></div></Match>
    <Match when={type() === "number"}><div class="lp-stat lone" data-tone={s(node().tone)}><strong>{s(node().value)}</strong><span>{s(node().label)}</span><Show when={node().delta}><small>{s(node().delta)}</small></Show></div></Match>
    <Match when={type() === "steps"}><ol class="lp-steps"><For each={list(node().items)}>{(step) => <li data-state={s(step.state)}><strong>{s(step.title)}</strong><Show when={step.text}><span>{s(step.text)}</span></Show></li>}</For></ol></Match>
    <Match when={type() === "timeline"}><ol class="lp-timeline"><For each={list(node().items)}>{(event) => <li data-tone={s(event.tone)}><time>{s(event.time)}</time><strong>{s(event.title)}</strong><Show when={event.text}><span>{s(event.text)}</span></Show></li>}</For></ol></Match>
    <Match when={type() === "progress" || type() === "meter" || type() === "gauge"}><div class="lp-progress" data-tone={s(node().tone)}><div class="lp-progress-label"><span>{s(node().label)}</span><span>{Math.round((n(node().value) / Math.max(n(node().max), 1e-9)) * 100)}%</span></div><div class="lp-bar"><span style={{ width: `${Math.min(100, Math.max(0, (n(node().value) / Math.max(n(node().max), 1e-9)) * 100))}%` }} /></div></div></Match>
    <Match when={type() === "bars"}><BarsView items={list(node().items)} /></Match>
    <Match when={type() === "sparkline"}><Spark values={(node().values as number[]) ?? []} /></Match>
    <Match when={type() === "chart"}><ChartView node={node()} /></Match>
    <Match when={type() === "heatmap"}><HeatmapView node={node()} /></Match>
    <Match when={type() === "canvas"}><CanvasView node={node()} act={act} /></Match>
    <Match when={type() === "board"}><div class="lp-board"><For each={list(node().lanes)}>{(lane) => <div class="lp-lane" data-tone={s(lane.tone)}><strong>{s(lane.title)}</strong><For each={strings(lane.items)}>{(item) => <div class="lp-lane-card">{item}</div>}</For></div>}</For></div></Match>
    <Match when={type() === "tree"}><ul class="lp-tree"><For each={list(node().items).map((item, index): Json & { index: number } => ({ ...item, index })).filter((item) => item.visible)}>{(item) => <li style={{ "padding-left": `${n(item.depth) * 16}px` }}><Show when={item.parent} fallback={<span class="lp-leaf" />}><button class="lp-twisty" aria-expanded={Boolean(item.open)} onClick={() => act("section", { index: item.index })}><Icon name="chevron" size={11} class={item.open ? "rot" : ""} /></button></Show>{s(item.label)}</li>}</For></ul></Match>
    <Match when={type() === "buttons"}><div class="lp-buttons"><For each={list(node().items)}>{(button, item) => <button classList={{ primary: Boolean(button.primary) }} title={button.sends ? "Prepares a message for you to review" : button.answers ? "Answers in the conversation" : undefined} onClick={() => act("button", { item: item() })}><Show when={button.image}><img src={s(button.image)} alt={s(button.alt)} /></Show>{s(button.label)}<Show when={button.sends}><Icon name="send" size={11} /></Show></button>}</For></div></Match>
    <Match when={type() === "input"}><label class="lp-field"><span>{s(node().label)}</span><Show when={n(node().rows) > 1} fallback={<input value={s(node().value)} placeholder={s(node().placeholder)} onChange={(event) => act("input", { key: node().key, value: event.currentTarget.value })} />}><textarea rows={n(node().rows)} value={s(node().value)} placeholder={s(node().placeholder)} onChange={(event) => act("input", { key: node().key, value: event.currentTarget.value })} /></Show><small classList={{ "lp-invalid": Boolean(node().error) }}>{s(node().error) || s(node().hint)}</small></label></Match>
    <Match when={type() === "editor"}><label class="lp-field"><span>{s(node().label)}</span><textarea class="lp-editor" spellcheck={false} rows={n(node().rows)} value={s(node().value)} onChange={(event) => act("code", { value: event.currentTarget.value })} /></label></Match>
    <Match when={type() === "select"}><label class="lp-field inline"><span>{s(node().label)}</span><select value={s(node().value)} onChange={(event) => act("select", { value: event.currentTarget.value })}><For each={strings(node().options)}>{(option) => <option value={option}>{option}</option>}</For></select></label></Match>
    <Match when={type() === "stepper"}><div class="lp-field inline"><span>{s(node().label)}</span><div class="lp-stepper"><button aria-label={`Decrease ${s(node().label)}`} onClick={() => act("step", { forward: false })}>−</button><output>{s(node().value)}</output><button aria-label={`Increase ${s(node().label)}`} onClick={() => act("step", { forward: true })}>+</button></div></div></Match>
    <Match when={type() === "slider"}><SliderField node={node()} act={act} /></Match>
    <Match when={type() === "toggle"}><label class="lp-check"><input type="checkbox" role="switch" class="switch" checked={Boolean(node().on)} onChange={() => act("toggle", { key: node().key })} /><span>{s(node().label)}</span></label></Match>
    <Match when={type() === "checklist"}><div class="lp-checklist"><For each={list(node().items)}>{(item) => <label class="lp-check"><input type="checkbox" checked={Boolean(item.checked)} onChange={() => act("toggle", { key: item.key })} /><span>{s(item.label)}</span></label>}</For></div></Match>
    <Match when={type() === "rating"}><div class="lp-field inline"><span>{s(node().label)}</span><div class="lp-rating" role="radiogroup" aria-label={s(node().label)}><For each={Array.from({ length: n(node().max) }, (_, index) => index + 1)}>{(value) => <button role="radio" aria-checked={n(node().value) === value} aria-label={`${value}`} classList={{ on: n(node().value) >= value }} onClick={() => act("rate", { value })}><Icon name="star" size={15} filled={n(node().value) >= value} /></button>}</For></div></div></Match>
    <Match when={type() === "choice"}><fieldset class="lp-choice"><legend>{s(node().label)}</legend><For each={strings(node().options)}>{(option, index) => <button classList={{ chosen: node().value === option, right: node().value === option && node().correct === true, wrong: node().value === option && node().correct === false }} onClick={() => act("choose", { option: index() })}>{option}</button>}</For><Show when={node().correct === false && node().answer}><small>Answer: {s(node().answer)}</small></Show></fieldset></Match>
    <Match when={type() === "quiz"}><div class="lp-quiz"><div class="lp-quiz-head"><strong>{s(node().title)}</strong><span>{n(node().current) + 1} / {n(node().count)}</span><Show when={Array.isArray(node().score)}><span class="lp-badge" data-tone="accent">{(node().score as number[])[0]} / {(node().score as number[])[1]}</span></Show></div><Nodes nodes={list(node().children)} act={props.act} /><Show when={node().revealed && node().answer}><p class="lp-callout" data-tone="tip">Answer: {s(node().answer)}<Show when={node().explain}><br />{s(node().explain)}</Show></p></Show><div class="lp-buttons"><button disabled={n(node().current) === 0} onClick={() => act("question", { index: n(node().current) - 1 })}>Previous</button><button onClick={() => act("reveal")}>Reveal</button><button disabled={n(node().current) + 1 >= n(node().count)} onClick={() => act("question", { index: n(node().current) + 1 })}>Next</button></div></div></Match>
    <Match when={type() === "table"}><TableView node={node()} act={act} /></Match>
    <Match when={type() === "tabs"}><div class="lp-tabs"><div class="lp-tab-row" role="tablist"><For each={strings(node().labels)}>{(label, index) => <button role="tab" aria-selected={n(node().selected) === index()} classList={{ selected: n(node().selected) === index() }} onClick={() => act("tab", { index: index() })}>{label}</button>}</For></div><Nodes nodes={list(node().children)} act={props.act} /></div></Match>
    <Match when={type() === "accordion"}><div class="lp-accordion"><For each={list(node().items)}>{(item, index) => <div><button class="lp-section" aria-expanded={Boolean(item.open)} onClick={() => act("section", { index: index() })}><Icon name="chevron" size={12} class={item.open ? "rot" : ""} />{s(item.title)}</button><Show when={item.open}><div class="lp-section-body"><Nodes nodes={list(item.children)} act={props.act} /></div></Show></div>}</For></div></Match>
    <Match when={type() === "form"}><form class="lp-form" onSubmit={(event) => { event.preventDefault(); act("submit"); }}><strong>{s(node().title)}</strong><Nodes nodes={list(node().children)} act={props.act} /><button class="primary" type="submit" disabled={!node().valid}>{s(node().submit_label)}</button></form></Match>
    <Match when={type() === "row"}><div class="lp-row"><Nodes nodes={list(node().children)} act={props.act} /></div></Match>
    <Match when={type() === "grid"}><div class="lp-grid" style={{ "grid-template-columns": `repeat(${Math.max(1, n(node().cols))}, minmax(0, 1fr))` }}><Nodes nodes={list(node().children)} act={props.act} /></div></Match>
    <Match when={type() === "stack"}><div class="lp-stack"><Nodes nodes={list(node().children)} act={props.act} /></div></Match>
  </Switch>;
}

function TableView(props: { node: Json; act: (op: string, extra?: Json) => void }) {
  const node = () => props.node;
  const sort = () => node().sort as [number, boolean] | null;
  return <div class="lp-table">
    <Show when={node().search}><input class="lp-table-search" aria-label="Filter rows" placeholder="Filter rows" value={s(node().query)} onChange={(event) => props.act("search", { query: event.currentTarget.value })} /></Show>
    <div class="table-wrap"><table class="data-table"><thead><tr><For each={strings(node().columns)}>{(column, index) => <th><Show when={node().sortable} fallback={column}><button class="lp-sort" onClick={() => props.act("sort", { column: index() })}>{column}<Show when={sort()?.[0] === index()}>{sort()![1] ? " ↓" : " ↑"}</Show></button></Show></th>}</For></tr></thead>
      <tbody><For each={list(node().rows)}>{(row) => <tr classList={{ selected: node().selectable === true && n(node().selected) === n(row.index), clickable: node().selectable === true }} onClick={() => { if (node().selectable) props.act("row", { row: n(row.index) }); }}><For each={strings(row.cells)}>{(cell) => <td>{cell}</td>}</For></tr>}</For></tbody></table></div>
    <Show when={node().paged}><div class="lp-pager"><button onClick={() => props.act("page", { forward: false })} disabled={n(node().page) === 0}>Previous</button><span>Page {n(node().page) + 1}</span><button onClick={() => props.act("page", { forward: true })}>Next</button></div></Show>
  </div>;
}

function BarsView(props: { items: Json[] }) {
  const max = () => Math.max(1e-9, ...props.items.map((item) => n(item.value)));
  return <div class="lp-bars"><For each={props.items}>{(item) => <div class="lp-bar-row"><span>{s(item.label)}</span><div class="lp-bar"><span style={{ width: `${(n(item.value) / max()) * 100}%` }} /></div><output>{n(item.value).toLocaleString()}</output></div>}</For></div>;
}

function path(values: number[], width: number, height: number, min: number, max: number) {
  const span = Math.max(max - min, 1e-9);
  return values.map((value, index) => `${index === 0 ? "M" : "L"}${(index / Math.max(values.length - 1, 1)) * width},${height - ((value - min) / span) * height}`).join(" ");
}

function Spark(props: { values: number[] }) {
  const min = () => Math.min(...props.values, 0);
  const max = () => Math.max(...props.values, 1);
  return <svg class="lp-spark" viewBox="0 0 200 32" preserveAspectRatio="none" aria-hidden="true"><path d={path(props.values, 200, 30, min(), max())} /></svg>;
}

function ChartView(props: { node: Json }) {
  const series = () => list(props.node.series).map((line) => ({ name: s(line.name), tone: s(line.tone), values: (line.values as number[]) ?? [] }));
  const all = () => series().flatMap((line) => line.values);
  const min = () => Math.min(0, ...all());
  const max = () => Math.max(1e-9, ...all());
  const kind = () => s(props.node.kind);
  const labels = () => strings(props.node.labels);
  const y = (value: number) => 116 - ((value - min()) / Math.max(max() - min(), 1e-9)) * 116;
  const x = (index: number, count: number) => (index / Math.max(count - 1, 1)) * 300;
  const bars = () => series().flatMap((line, group) => {
    const slot = 300 / Math.max(line.values.length, 1);
    const width = (slot * 0.8) / Math.max(series().length, 1);
    return line.values.map((value, at) => ({ tone: line.tone, x: at * slot + slot * 0.1 + group * width, width, y: y(Math.max(value, min())), height: 116 - y(Math.max(value, min())) }));
  });
  const dots = () => series().flatMap((line) => line.values.map((value, at) => ({ tone: line.tone, cx: x(at, line.values.length), cy: y(value) })));
  return <figure class="lp-chart">
    <Show when={kind() !== "pie"} fallback={<PieView values={series()[0]?.values ?? []} labels={labels()} />}>
      <svg viewBox="0 0 300 120" preserveAspectRatio="none" role="img" aria-label={series().map((line) => line.name).join(", ")}>
        <Show when={kind() === "bar"}><For each={bars()}>{(bar) => <rect class="lp-col" data-tone={bar.tone} x={bar.x} width={bar.width} y={bar.y} height={bar.height} />}</For></Show>
        <Show when={kind() === "scatter"}><For each={dots()}>{(dot) => <circle class="lp-dot" data-tone={dot.tone} cx={dot.cx} cy={dot.cy} r="2.5" />}</For></Show>
        <Show when={kind() === "area"}><For each={series()}>{(line) => <path class="area" data-tone={line.tone} d={`${path(line.values, 300, 116, min(), max())} L300,116 L0,116 Z`} />}</For></Show>
        <Show when={kind() === "line" || kind() === "area"}><For each={series()}>{(line) => <path class="line" data-tone={line.tone} d={path(line.values, 300, 116, min(), max())} />}</For></Show>
      </svg>
    </Show>
    <figcaption><For each={series()}>{(line) => <span data-tone={line.tone}><i />{line.name}</span>}</For><Show when={labels().length && kind() !== "pie"}><small>{labels()[0]} … {labels().at(-1)}</small></Show></figcaption>
  </figure>;
}

function PieView(props: { values: number[]; labels: string[] }) {
  const total = () => props.values.reduce((sum, value) => sum + Math.max(0, value), 0) || 1;
  const slices = () => {
    let angle = -Math.PI / 2;
    return props.values.map((value, index) => {
      const sweep = (Math.max(0, value) / total()) * Math.PI * 2;
      const start = angle;
      angle += sweep;
      const full = sweep >= Math.PI * 2 - 1e-4;
      const x1 = 60 + 50 * Math.cos(start);
      const y1 = 60 + 50 * Math.sin(start);
      const x2 = 60 + 50 * Math.cos(angle);
      const y2 = 60 + 50 * Math.sin(angle);
      return { full, d: `M60,60 L${x1},${y1} A50,50 0 ${sweep > Math.PI ? 1 : 0} 1 ${x2},${y2} Z`, index, label: props.labels[index] ?? `${index + 1}`, value };
    });
  };
  return <div class="lp-pie"><svg viewBox="0 0 120 120" role="img" aria-label="Pie chart"><For each={slices()}>{(slice) => slice.full ? <circle cx="60" cy="60" r="50" data-slice={slice.index % 6} /> : <path d={slice.d} data-slice={slice.index % 6} />}</For></svg><ul><For each={slices()}>{(slice) => <li><i data-slice={slice.index % 6} />{slice.label} <span>{slice.value.toLocaleString()}</span></li>}</For></ul></div>;
}

function HeatmapView(props: { node: Json }) {
  const rows = () => (props.node.values as number[][]) ?? [];
  const max = () => Math.max(1e-9, ...rows().flat());
  return <div class="lp-heatmap" data-tone={s(props.node.tone)}><For each={rows()}>{(row, index) => <div class="lp-heat-row"><Show when={strings(props.node.labels)[index()]}><span>{strings(props.node.labels)[index()]}</span></Show><For each={row}>{(value) => <i title={`${value}`} style={{ opacity: 0.12 + (value / max()) * 0.88 }} />}</For></div>}</For></div>;
}

/** Canvas units are 0–100 on both axes; radii, rays and arcs use the vertical
 * scale and angles run clockwise from twelve o'clock, as in the terminal. */
const ASPECT = 2.5;
function CanvasView(props: { node: Json; act: (op: string, extra?: Json) => void }) {
  const shapes = () => list(props.node.shapes);
  const X = (value: unknown) => n(value) * ASPECT;
  const polar = (cx: number, cy: number, r: number, degrees: number) => [cx + r * Math.sin((degrees * Math.PI) / 180), cy - r * Math.cos((degrees * Math.PI) / 180)];
  return <svg class="lp-canvas" viewBox={`0 0 ${100 * ASPECT} 100`} role="img" aria-label={s(props.node.alt) || "Canvas"}>
    <For each={shapes()}>{(shape) => {
      const click = shape.action ? () => props.act("shape", { shape: n(shape.shape) }) : undefined;
      const common = { "data-tone": s(shape.tone), class: shape.action ? "clickable" : undefined, onClick: click };
      const fill = shape.fill ? "currentColor" : "none";
      return <Switch>
        <Match when={shape.kind === "circle"}><circle {...common} cx={X(shape.x)} cy={n(shape.y)} r={n(shape.r)} fill={fill} /></Match>
        <Match when={shape.kind === "rect"}><rect {...common} x={X(shape.x)} y={n(shape.y)} width={X(shape.w)} height={n(shape.h)} fill={fill} /></Match>
        <Match when={shape.kind === "line"}><line {...common} x1={X(shape.x1)} y1={n(shape.y1)} x2={X(shape.x2)} y2={n(shape.y2)} /></Match>
        <Match when={shape.kind === "ray"}>{(() => { const [x2, y2] = polar(X(shape.x), n(shape.y), n(shape.len), n(shape.angle)); return <line {...common} x1={X(shape.x)} y1={n(shape.y)} x2={x2} y2={y2} />; })()}</Match>
        <Match when={shape.kind === "arc"}>{(() => { const cx = X(shape.x); const cy = n(shape.y); const r = n(shape.r); const sweep = n(shape.sweep); const [x1, y1] = polar(cx, cy, r, n(shape.start)); const [x2, y2] = polar(cx, cy, r, n(shape.start) + sweep); return <path {...common} fill="none" d={`M${x1},${y1} A${r},${r} 0 ${Math.abs(sweep) > 180 ? 1 : 0} ${sweep >= 0 ? 1 : 0} ${x2},${y2}`} />; })()}</Match>
        <Match when={shape.kind === "dot"}><circle {...common} cx={X(shape.x)} cy={n(shape.y)} r="1.2" fill="currentColor" /></Match>
        <Match when={shape.kind === "poly"}><polygon {...common} points={((shape.points as number[][]) ?? []).map((point) => `${point[0] * ASPECT},${point[1]}`).join(" ")} fill={fill} /></Match>
        <Match when={shape.kind === "label"}><text {...common} x={X(shape.x)} y={n(shape.y)} text-anchor="middle" dominant-baseline="middle">{s(shape.text)}</text></Match>
      </Switch>;
    }}</For>
  </svg>;
}
