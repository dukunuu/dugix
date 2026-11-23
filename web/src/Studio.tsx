import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { LivePanel } from "./LivePanel";
import { markdown } from "./markdown";
import type { Router } from "./router";
import type { DugixStore } from "./state";
import { Empty, Icon } from "./ui";

interface StudioFile {
  kind: "deck" | "doc" | "sheet";
  path: string;
  title: string;
  slides?: { id: string; name: string }[];
  markdown?: string;
  csv?: string;
  tabs?: string[];
  formats: string[];
}

/** The studio in the browser: slides rendered by the host's deck renderer,
 * docs and sheets read through the same library operations as the canvas,
 * and comments routed into the open conversation. */
export function StudioView(props: { store: DugixStore; router: Router; path: string; onDiscuss: (text: string) => void }) {
  const [file, setFile] = createSignal<StudioFile>();
  const [error, setError] = createSignal("");
  const [slide, setSlide] = createSignal(0);
  const [images, setImages] = createSignal<Record<string, string>>({});
  const [comment, setComment] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const api = props.store.api;
  let loadGen = 0;
  async function load() {
    const gen = ++loadGen;
    setError("");
    try {
      const loaded = await api.request<StudioFile>(`/v1/console/studio?path=${encodeURIComponent(props.path)}`);
      if (gen !== loadGen) return;
      setFile(loaded); setImages({}); setSlide(0);
    }
    catch (reason) { if (gen === loadGen) setError(reason instanceof Error ? reason.message : String(reason)); }
  }
  createEffect(() => { props.path; props.store.state.snapshot?.active_space_id; void load(); });
  async function render(id: string, width: number, gen: number) {
    const key = `${id}@${width}`;
    if (images()[key]) return;
    try {
      const result = await api.request<{ data_url: string }>(`/v1/console/studio/slide?${new URLSearchParams({ path: props.path, id, width: String(width) })}`);
      if (gen === loadGen) setImages((previous) => ({ ...previous, [key]: result.data_url }));
    }
    catch (reason) { if (gen === loadGen) setError(String(reason)); }
  }
  createEffect(() => { const value = file(); const gen = loadGen; if (value?.kind !== "deck" || !value.slides?.length) return; const current = value.slides[slide()]; if (current) void render(current.id, 1280, gen); });
  createEffect(() => { const value = file(); const gen = loadGen; value?.slides?.forEach((entry) => void render(entry.id, 320, gen)); });
  const onKey = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) return;
    const count = file()?.slides?.length ?? 0;
    if (event.key === "ArrowRight" || event.key === "PageDown") setSlide((value) => Math.min(count - 1, value + 1));
    if (event.key === "ArrowLeft" || event.key === "PageUp") setSlide((value) => Math.max(0, value - 1));
  };
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));
  async function post<T>(route: string, body: Record<string, unknown>) {
    setBusy(true); setError("");
    try { return await api.request<T>(`/v1/console/studio/${route}`, { method: "POST", body: JSON.stringify({ path: props.path, ...body }) }); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); return undefined; }
    finally { setBusy(false); }
  }
  async function exportAs(format: string) {
    const result = await post<{ file_name: string; data: string; warnings: string[] }>("export", { format });
    if (!result) return;
    const bytes = Uint8Array.from(atob(result.data), (char) => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes]));
    const link = document.createElement("a"); link.href = url; link.download = result.file_name; link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    props.store.showStatus(result.warnings.length ? `Exported ${result.file_name} · ${result.warnings.join(" · ")}` : `Exported ${result.file_name}`);
  }
  async function rename() {
    const title = window.prompt("New title", file()?.title ?? "");
    if (!title?.trim()) return;
    if (await post("rename", { title: title.trim() })) await load();
  }
  async function duplicate() {
    const result = await post<{ path: string }>("duplicate", {});
    if (result) props.router.go("library", "documents", result.path);
  }
  async function remove() {
    if (!window.confirm(`Move “${file()?.title}” to the space's trash?`)) return;
    if (await post("delete", {})) props.router.go("library", "documents");
  }
  async function sendComment(event: SubmitEvent) {
    event.preventDefault();
    const text = comment().trim(); const value = file();
    if (!text || !value) return;
    const where = value.kind === "deck" ? `slide ${slide() + 1} (“${value.slides?.[slide()]?.name ?? ""}”) of ${value.path}` : value.path;
    if (await props.store.command({ Send: { text: `Studio comment on ${where}: ${text}` } })) { setComment(""); props.store.showStatus("Comment sent to the conversation."); }
  }
  const rows = createMemo(() => parseCsv(file()?.csv ?? ""));
  return <div class="panel studio">
    <div class="panel-toolbar">
      <div class="studio-title"><button class="icon-button" aria-label="Back to library" onClick={() => props.router.go("library", "documents")}><Icon name="chevron" size={14} class="flip" /></button><div><strong>{file()?.title ?? "Loading…"}</strong><small>{props.path}</small></div></div>
      <div class="toolbar-actions">
        <Show when={file()}><label class="inline-field">Export<select aria-label="Export format" disabled={busy()} onChange={(event) => { const value = event.currentTarget.value; event.currentTarget.value = ""; if (value) void exportAs(value); }}><option value="">as…</option><For each={file()!.formats}>{(format) => <option value={format}>{format.toUpperCase()}</option>}</For></select></label></Show>
        <button disabled={busy()} onClick={() => void rename()}>Rename</button>
        <button disabled={busy()} onClick={() => void duplicate()}>Duplicate</button>
        <button class="danger" disabled={busy()} onClick={() => void remove()}>Delete</button>
        <button class="primary" onClick={() => props.onDiscuss(`Open ${props.path} and `)}>Edit in chat</button>
      </div>
    </div>
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    <Show when={file()}>{(value) => <>
      <Show when={value().kind === "deck"}>
        <div class="studio-deck">
          <div class="studio-strip" role="listbox" aria-label="Slides"><For each={value().slides ?? []} fallback={<Empty icon="apps" title="No slides" />}>{(entry, index) => <button role="option" aria-selected={slide() === index()} classList={{ selected: slide() === index() }} onClick={() => setSlide(index())}><Show when={images()[`${entry.id}@320`]} fallback={<span class="studio-thumb-empty">{index() + 1}</span>}><img src={images()[`${entry.id}@320`]} alt="" /></Show><small>{index() + 1}. {entry.name}</small></button>}</For></div>
          <div class="studio-stage">
            <Show when={value().slides?.[slide()]}>{(current) => <Show when={images()[`${current().id}@1280`]} fallback={<div class="studio-slide loading"><span class="spinner" /> Rendering slide…</div>}><img class="studio-slide" src={images()[`${current().id}@1280`]} alt={`Slide ${slide() + 1}: ${current().name}`} /></Show>}</Show>
            <div class="studio-nav"><button aria-label="Previous slide" disabled={slide() === 0} onClick={() => setSlide(slide() - 1)}>Previous</button><span>{slide() + 1} / {value().slides?.length ?? 0}</span><button aria-label="Next slide" disabled={slide() + 1 >= (value().slides?.length ?? 0)} onClick={() => setSlide(slide() + 1)}>Next</button></div>
          </div>
        </div>
      </Show>
      <Show when={value().kind === "doc"}><article class="studio-doc markdown" innerHTML={markdown(value().markdown ?? "")} /></Show>
      <Show when={value().kind === "sheet"}><div class="table-wrap"><table class="data-table"><thead><tr><For each={rows()[0] ?? []}>{(cell) => <th>{cell}</th>}</For></tr></thead><tbody><For each={rows().slice(1, 501)}>{(row) => <tr><For each={row}>{(cell) => <td>{cell}</td>}</For></tr>}</For></tbody></table></div><Show when={(value().tabs?.length ?? 0) > 1}><p class="muted small">Showing the first tab of {value().tabs!.length}. Export as XLSX for the whole workbook.</p></Show></Show>
      <form class="studio-comment" onSubmit={sendComment}><Icon name="chat" size={14} /><input aria-label="Comment for the conversation" placeholder={value().kind === "deck" ? `Comment on slide ${slide() + 1} — it goes to the conversation` : "Comment — it goes to the conversation"} value={comment()} onInput={(event) => setComment(event.currentTarget.value)} /><button class="primary" type="submit" disabled={!comment().trim()}>Send</button></form>
    </>}</Show>
  </div>;
}

/** Pinned panels as mini-apps: open full size with their saved state, rename or unpin. */
export function PinnedPanels(props: { store: DugixStore }) {
  const [pinned, setPinned] = createSignal<{ id: string; name: string; title: string }[]>([]);
  const [open, setOpen] = createSignal<string>();
  async function load() { try { setPinned((await props.store.api.request<{ pinned: { id: string; name: string; title: string }[] }>("/v1/console/pinned")).pinned ?? []); } catch { setPinned([]); } }
  createEffect(() => { props.store.state.snapshot?.active_space_id; props.store.state.statusRevision; void load(); });
  async function rename(name: string) {
    const next = window.prompt("New name (a-z, 0-9, dashes)", name);
    if (next && next !== name && await props.store.command({ RenamePanel: { from: name, to: next } })) await load();
  }
  async function unpin(name: string) {
    if (window.confirm(`Unpin ${name}?`) && await props.store.command({ UnpinPanel: { name } })) { if (open() === name) setOpen(undefined); await load(); }
  }
  return <Show when={pinned().length}><section class="pinned-panels"><h3 class="section-label">Pinned panels</h3>
    <div class="list"><For each={pinned()}>{(entry) => <article class="job-card"><div class="job-head"><Icon name="star" size={15} class="row-icon" /><button class="row-title" aria-expanded={open() === entry.name} onClick={() => setOpen(open() === entry.name ? undefined : entry.name)}><strong>{entry.title || entry.name}</strong><small>{entry.name}</small></button><button class="icon-button" aria-label={`Rename ${entry.name}`} onClick={() => void rename(entry.name)}><Icon name="edit" size={14} /></button><button class="icon-button danger" aria-label={`Unpin ${entry.name}`} onClick={() => void unpin(entry.name)}><Icon name="trash" size={14} /></button></div>
      <Show when={open() === entry.name}><div class="job-body"><LivePanel store={props.store} pinned={entry.name} compact /></div></Show></article>}</For></div>
  </section></Show>;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ""; let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) { if (char === "\"" && text[index + 1] === "\"") { cell += "\""; index++; } else if (char === "\"") quoted = false; else cell += char; }
    else if (char === "\"") quoted = true;
    else if (char === ",") { row.push(cell); cell = ""; }
    else if (char === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (char !== "\r") cell += char;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
