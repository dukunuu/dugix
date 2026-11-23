import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { Modal } from "./kit";
import { MarkdownContent } from "./MarkdownContent";
import type { DugixStore } from "./state";
import { Icon } from "./ui";

export interface ViewedFile { name: string; size: number; kind: string; mime: string; modified?: string }

type Shape = "markdown" | "csv" | "json" | "code" | "text" | "image" | "video" | "pdf" | "extract";

const code = /\.(js|mjs|ts|tsx|jsx|py|rs|go|rb|java|kt|swift|c|h|cpp|hpp|cs|sh|bash|zsh|toml|ya?ml|ini|sql|css|scss|html?|xml|lua|r|php)$/i;

/** How a file is best shown: rendered, tabulated, highlighted, played — or extracted by the host. */
export function fileShape(file: ViewedFile): Shape {
  const name = file.name.toLowerCase();
  if (file.kind === "image" || file.mime.startsWith("image/")) return "image";
  if (file.kind === "video" || file.mime.startsWith("video/")) return "video";
  if (/\.(md|markdown|mdx)$/.test(name)) return "markdown";
  if (/\.(csv|tsv)$/.test(name)) return "csv";
  if (/\.json$/.test(name)) return "json";
  if (name.endsWith(".pdf") || file.mime === "application/pdf") return "pdf";
  if (code.test(name) || file.kind === "script") return "code";
  if (/\.(txt|log|text)$/.test(name) || file.mime.startsWith("text/")) return "text";
  return "extract";
}

/** Small CSV/TSV reader: quoted fields, escaped quotes, first 200 rows. */
export function parseTable(text: string, tab: boolean): string[][] {
  const separator = tab ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = []; let cell = ""; let quoted = false;
  for (let index = 0; index < text.length && rows.length < 201; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { cell += '"'; index++; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === separator) { row.push(cell); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += char;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((entry) => entry.some((value) => value.trim()));
}

/** Opens a space file in place: Markdown rendered, tables as tables, PDFs inline, the rest as text. */
export function FileViewer(props: { store: DugixStore; file: ViewedFile | undefined; onClose: () => void; onAttach?: (file: ViewedFile) => void }) {
  const [text, setText] = createSignal<string>();
  const [url, setUrl] = createSignal<string>();
  const [error, setError] = createSignal("");
  const [raw, setRaw] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const shape = createMemo(() => props.file ? fileShape(props.file) : "text");
  const space = () => props.store.state.snapshot?.active_space_id ?? "";
  const blobPath = (file: ViewedFile) => `/v1/media/blob?${new URLSearchParams({ space_id: space(), kind: file.kind, name: file.name })}`;
  let generation = 0;
  createEffect(() => {
    const file = props.file;
    const current = ++generation;
    setText(undefined); setError(""); setRaw(false);
    const previous = untrack(url); if (previous) URL.revokeObjectURL(previous); setUrl(undefined);
    if (!file) return;
    void (async () => {
      try {
        const kind = untrack(shape);
        if (kind === "extract") {
          const result = await props.store.api.runTool(space(), "files", { action: "read", name: file.name });
          if (current === generation) setText(result);
          return;
        }
        const blob = await props.store.api.binary(blobPath(file));
        if (current !== generation) return;
        if (["image", "video", "pdf"].includes(kind)) setUrl(URL.createObjectURL(kind === "pdf" ? new Blob([blob], { type: "application/pdf" }) : blob));
        else setText(await blob.text());
      } catch (reason) { if (current === generation) setError(reason instanceof Error ? reason.message : String(reason)); }
    })();
  });
  onCleanup(() => { generation++; const value = url(); if (value) URL.revokeObjectURL(value); });

  const table = createMemo(() => shape() === "csv" && text() !== undefined ? parseTable(text()!, props.file!.name.toLowerCase().endsWith(".tsv")) : []);
  const pretty = createMemo(() => { if (shape() !== "json" || text() === undefined) return text(); try { return JSON.stringify(JSON.parse(text()!), null, 2); } catch { return text(); } });
  const canToggle = () => ["markdown", "csv"].includes(shape()) && text() !== undefined;

  async function download() {
    const file = props.file; if (!file) return;
    try {
      const blob = await props.store.api.binary(blobPath(file));
      const link = document.createElement("a"); const href = URL.createObjectURL(blob);
      link.href = href; link.download = file.name; link.click(); window.setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch (reason) { setError(String(reason)); }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(text() ?? ""); setCopied(true); window.setTimeout(() => setCopied(false), 1400); }
    catch { setError("Clipboard unavailable."); }
  }

  return <Modal open={Boolean(props.file)} onClose={props.onClose} title={props.file?.name ?? "File"} class="file-viewer" closeLabel="Close file" footer={
    <div class="viewer-foot">
      <span class="muted small">{props.file ? `${formatSize(props.file.size)}${props.file.modified ? ` · ${props.file.modified}` : ""}` : ""}</span>
      <div class="viewer-actions">
        <Show when={canToggle()}><button onClick={() => setRaw(!raw())}>{raw() ? "Rendered" : "Source"}</button></Show>
        <Show when={text() !== undefined}><button onClick={() => void copy()}><Icon name={copied() ? "check" : "copy"} size={14} />{copied() ? "Copied" : "Copy text"}</button></Show>
        <button onClick={() => void download()}><Icon name="external" size={14} />Download</button>
        <Show when={props.onAttach}><button class="primary" onClick={() => props.file && props.onAttach!(props.file)}><Icon name="attach" size={14} />Use in chat</button></Show>
      </div>
    </div>
  }>
    <div class={`viewer-body ${shape()}`}>
      <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
      <Show when={!error() && text() === undefined && !url()}><div class="skeleton-list" aria-label="Loading file"><span /><span /><span /><span /></div></Show>
      <Show when={text() !== undefined && !raw()}>
        <Show when={shape() === "markdown"}><article class="viewer-doc"><MarkdownContent content={text()!} /></article></Show>
        <Show when={shape() === "csv"}><div class="table-wrap viewer-table"><table class="data-table"><thead><tr><For each={table()[0] ?? []}>{(cell) => <th scope="col">{cell}</th>}</For></tr></thead><tbody><For each={table().slice(1, 200)}>{(row) => <tr><For each={row}>{(cell) => <td>{cell}</td>}</For></tr>}</For></tbody></table></div>
          <Show when={table().length > 200}><p class="muted small">Showing the first 200 rows. Download the file for the rest.</p></Show></Show>
        <Show when={shape() === "json" || shape() === "code"}><pre class="viewer-code"><code>{pretty()}</code></pre></Show>
        <Show when={shape() === "text" || shape() === "extract"}><div class="viewer-text">{text() || "This file has no readable text."}</div></Show>
      </Show>
      <Show when={text() !== undefined && raw()}><pre class="viewer-code"><code>{text()}</code></pre></Show>
      <Show when={url()}>{(src) => <>
        <Show when={shape() === "image"}><img class="viewer-image" src={src()} alt={props.file?.name} /></Show>
        <Show when={shape() === "video"}><video class="viewer-image" src={src()} controls /></Show>
        <Show when={shape() === "pdf"}><iframe class="viewer-pdf" src={src()} title={props.file?.name} /></Show>
      </>}</Show>
    </div>
  </Modal>;
}

export function formatSize(value: number) {
  const units = ["bytes", "KB", "MB", "GB"]; let size = value; let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${unit === 0 ? size : size >= 10 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}
