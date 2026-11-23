import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { CommandEntry } from "./console";
import { ModelChip } from "./ModelPicker";
import type { DugixStore } from "./state";
import { Icon } from "./ui";
import { newVim, vimKey, type VimMode } from "./vim";
import { FolderPicker } from "./FolderPicker";
import { IconButton, Menu, Modal, Tip, type MenuItems } from "./kit";

/** Commands the browser answers itself; the host parses everything else. */
export const webCommands: CommandEntry[] = [
  { name: "theme", desc: "switch the web theme: /theme light|dark|system" },
  { name: "copy", desc: "copy the last reply" },
  { name: "help", desc: "keys & commands" },
];

interface Suggestion { name: string; desc: string; skill?: boolean }

export function Composer(props: {
  store: DugixStore;
  value: string;
  setValue: (value: string) => void;
  onSend: () => void;
  running: boolean;
  onStop: () => void;
  onAttach: (file: File) => void;
  uploading: boolean;
}) {
  const state = props.store.state;
  const [cursor, setCursor] = createSignal(0);
  const [dismissed, setDismissed] = createSignal("");
  let textarea!: HTMLTextAreaElement;
  let composerEl!: HTMLDivElement;
  const vim = newVim();
  const [vimMode, setVimMode] = createSignal<VimMode>("insert");
  const vimOn = () => state.console?.keymap === "vim";
  const [choosingRoot, setChoosingRoot] = createSignal(false);
  let fileInput!: HTMLInputElement;
  createEffect(() => { props.value; queueMicrotask(() => { if (!textarea) return; textarea.style.height = "auto"; textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`; }); });
  createEffect(() => { if (!vimOn()) { vim.mode = "insert"; setVimMode("insert"); } });
  const token = createMemo(() => { const match = props.value.match(/^\/([\w!-]*)$/); return match ? match[1].toLowerCase() : null; });
  const suggestions = createMemo<Suggestion[]>(() => {
    const word = token();
    if (word === null || dismissed() === props.value) return [];
    const catalog = state.commands ?? { commands: [], skills: [] };
    const builtins = [...catalog.commands, ...webCommands.filter((command) => !catalog.commands.some((entry) => entry.name === command.name))];
    const rows: Suggestion[] = [
      ...builtins.map((command) => ({ name: command.name, desc: command.desc })),
      { name: "research!", desc: "research without approval gates" },
      ...catalog.skills.map((skill) => ({ name: skill.name, desc: skill.desc, skill: true })),
    ];
    const starts = rows.filter((row) => row.name.startsWith(word));
    const contains = rows.filter((row) => !row.name.startsWith(word) && (row.name.includes(word) || row.desc.toLowerCase().includes(word)));
    return [...starts, ...contains].slice(0, 9);
  });
  createEffect(() => { suggestions(); setCursor(0); });
  createEffect(() => {
    if (!suggestions().length) return;
    const onPointer = (event: PointerEvent) => {
      if (composerEl && !composerEl.contains(event.target as Node)) setDismissed(props.value);
    };
    window.addEventListener("pointerdown", onPointer);
    onCleanup(() => window.removeEventListener("pointerdown", onPointer));
  });
  createEffect(() => { if (props.value.startsWith("/") && !state.commands) void props.store.loadCommands(); });
  function complete(row: Suggestion) {
    props.setValue(`/${row.name} `);
    queueMicrotask(() => textarea?.focus());
  }
  function onKeyDown(event: KeyboardEvent) {
    const rows = suggestions();
    if (rows.length) {
      if (event.key === "ArrowDown") { event.preventDefault(); setCursor((value) => (value + 1) % rows.length); return; }
      if (event.key === "ArrowUp") { event.preventDefault(); setCursor((value) => (value - 1 + rows.length) % rows.length); return; }
      if (event.key === "Tab") { event.preventDefault(); complete(rows[cursor()]); return; }
      if (event.key === "Escape") { event.preventDefault(); setDismissed(props.value); return; }
      if (event.key === "Enter" && !event.shiftKey && rows[cursor()].name !== token()) { event.preventDefault(); complete(rows[cursor()]); return; }
    }
    if (vimOn() && !event.isComposing && vimKey(vim, event, textarea, props.setValue)) { event.preventDefault(); setVimMode(vim.mode); return; }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); props.onSend(); vim.mode = "insert"; setVimMode("insert"); }
  }
  const mode = () => state.console?.work_mode;
  const queued = createMemo(() => state.console?.queued ?? state.snapshot?.queued ?? []);
  const context = createMemo(() => {
    const used = state.console?.context_used ?? 0;
    const limit = state.console?.context_limit;
    return limit ? Math.min(100, Math.round((used / limit) * 100)) : null;
  });
  const agent = () => mode() === "agent";
  const incognito = () => state.snapshot?.settings.incognito ?? false;
  const [pickingFile, setPickingFile] = createSignal(false);
  const insert = (text: string) => { props.setValue(text); queueMicrotask(() => { textarea?.focus(); textarea?.setSelectionRange(text.length, text.length); }); };
  const plusItems = (): MenuItems => {
    const skills = state.commands?.skills ?? [];
    return [
      { label: "Upload an image", icon: "image", disabled: props.uploading, onSelect: () => fileInput.click() },
      { label: "Add a file from this space", icon: "files", onSelect: () => setPickingFile(true) },
      "divider",
      { label: "Deep research", icon: "research", hint: "/research", onSelect: () => insert("/research ") },
      { label: "Use a skill", icon: "sparkle", disabled: skills.length === 0, items: skills.slice(0, 30).map((skill) => ({ label: skill.name, onSelect: () => insert(`/${skill.name} `) })) },
      "divider",
      ...(mode() ? [{ label: "Agent mode", icon: "terminal" as const, checked: agent(), onSelect: () => { if (agent()) void props.store.command({ SetWorkMode: { mode: "Chat", root: null } }); else setChoosingRoot(true); } }] : []),
      { label: "Incognito", icon: "mask", checked: incognito(), onSelect: () => void props.store.command({ Incognito: { on: !incognito() } }) },
    ];
  };
  return <div class="composer-wrap">
    <Show when={queued().length}><div class="queue-strip" aria-label="Queued messages"><div class="queue-head"><Icon name="queue" size={13} /><span>{queued().length} waiting for the reply</span><button onClick={() => void props.store.command({ Queue: { action: "Send" } })}>Send now</button><button onClick={() => void props.store.command({ Queue: { action: { Edit: null } } })}>Edit last</button><button onClick={() => void props.store.command({ Queue: { action: "Clear" } })}>Clear</button></div>
      <For each={queued()}>{(text, index) => <div class="queue-row"><span>{text}</span><button aria-label={`Drop queued message ${index() + 1}`} onClick={() => void props.store.command({ Queue: { action: { Drop: index() + 1 } } })}><Icon name="close" size={12} /></button></div>}</For>
    </div></Show>
    <div class="composer" ref={composerEl} classList={{ "has-menu": suggestions().length > 0, busy: props.running }}>
      <Show when={suggestions().length}><div class="slash-menu" role="listbox" aria-label="Commands"><For each={suggestions()}>{(row, index) => <button role="option" aria-selected={cursor() === index()} classList={{ active: cursor() === index() }} onMouseEnter={() => setCursor(index())} onMouseDown={(event) => { event.preventDefault(); complete(row); }}><code>/{row.name}</code><span>{row.desc}</span><Show when={row.skill}><em>skill</em></Show></button>}</For><div class="slash-foot"><kbd>tab</kbd> complete <kbd>↵</kbd> run <kbd>esc</kbd> close</div></div></Show>
      <Show when={state.console?.skill_armed}><div class="armed-skill"><Icon name="sparkle" size={12} /> Skill <strong>{state.console!.skill_armed}</strong> is armed for the next message</div></Show>
      <textarea ref={textarea} value={props.value} onInput={(event) => props.setValue(event.currentTarget.value)} onKeyDown={onKeyDown} placeholder="Ask Dugix anything…" aria-label="Message" rows="1" />
      <div class="composer-bar">
        <div class="composer-left">
          <Menu label="Add to conversation" placement="top-start" triggerClass="icon-button composer-plus" items={plusItems()} onOpenChange={(open) => { if (open && !state.commands) void props.store.loadCommands(); }} trigger={<Icon name="plus" size={18} />} />
          <input ref={fileInput} class="visually-hidden" aria-label="Attach image" type="file" accept="image/png,image/jpeg,image/webp,image/gif" disabled={props.uploading} onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) props.onAttach(file); event.currentTarget.value = ""; }} />
          <ModelChip store={props.store} />
          <Show when={agent()}><Tip text={`Tools may edit files in ${state.console?.workspace_root ?? "the current folder"}. Click to leave agent mode.`}><button class="chip chip-agent" aria-label="Mode: agent" onClick={() => void props.store.command({ SetWorkMode: { mode: "Chat", root: null } })}><Icon name="terminal" size={13} /><span class="chip-text">Agent</span><Icon name="close" size={11} class="chip-x" /></button></Tip></Show>
          <Show when={choosingRoot()}><FolderPicker store={props.store} initial={state.console?.workspace_root} title="Agent mode works in this folder" onClose={() => setChoosingRoot(false)} onPick={(root) => { setChoosingRoot(false); void props.store.command({ SetWorkMode: { mode: "Agent", root } }); }} /></Show>
          {/* Typing works as usual in insert mode, so only the mode where keys don't type is flagged. */}
          <Show when={vimOn() && vimMode() === "normal"}><Tip text="Vim normal mode: keys move and edit. Press i to type."><span class="chip vim-chip normal" role="status">NORMAL</span></Tip></Show>
          <Show when={incognito()}><Tip text="Nothing is saved while incognito. Click to turn it off."><button class="chip chip-warn" aria-label="Incognito on" onClick={() => void props.store.command({ Incognito: { on: false } })}><Icon name="mask" size={13} /><span class="chip-text">Incognito</span></button></Tip></Show>
        </div>
        <div class="composer-right">
          <Show when={props.uploading}><span class="uploading"><span class="spinner" />Uploading</span></Show>
          <Show when={context() !== null && context()! >= 50}><Tip text={`${context()}% of the context window used`}><span class="context-meter" classList={{ high: context()! >= 80 }} aria-label={`Context ${context()}% used`}><svg viewBox="0 0 20 20" width="16" height="16"><circle cx="10" cy="10" r="8" /><circle cx="10" cy="10" r="8" class="fill" style={{ "stroke-dasharray": `${(context()! / 100) * 50.3} 50.3` }} /></svg></span></Tip></Show>
          <Show when={props.running} fallback={<button class="send-button" onClick={props.onSend} disabled={!props.value.trim()} aria-label="Send"><Icon name="arrowUp" size={18} /></button>}>
            <Show when={props.value.trim()}><IconButton class="send-button queue" label="Queue message" tip="Queue for after this reply" icon="queue" size={15} onClick={props.onSend} /></Show>
            <button class="stop-button" onClick={props.onStop} aria-label="Stop response"><Icon name="stop" size={12} filled /></button>
          </Show>
        </div>
      </div>
    </div>
    <p class="composer-hint"><kbd>↵</kbd> send <kbd>⇧↵</kbd> new line <kbd>/</kbd> commands</p>
    <SpaceFilePicker store={props.store} open={pickingFile()} onClose={() => setPickingFile(false)} onPick={(markdown) => { setPickingFile(false); insert(`${props.value}${props.value ? "\n" : ""}${markdown}`); }} />
  </div>;
}

interface SpaceFile { name: string; size: number; kind: string; mime: string }

/** Pick a file already in the space and attach it to the message being written. */
function SpaceFilePicker(props: { store: DugixStore; open: boolean; onClose: () => void; onPick: (markdown: string) => void }) {
  const [files, setFiles] = createSignal<SpaceFile[]>();
  const [query, setQuery] = createSignal("");
  const [error, setError] = createSignal("");
  createEffect(() => {
    if (!props.open) return;
    const space = props.store.state.snapshot?.active_space_id; if (!space) return;
    setFiles(undefined); setError(""); setQuery("");
    props.store.api.request<{ files: SpaceFile[]; images: SpaceFile[]; videos: SpaceFile[] }>(`/v1/media?space_id=${encodeURIComponent(space)}`)
      .then((catalog) => setFiles([...catalog.files, ...catalog.images, ...catalog.videos]))
      .catch((reason) => { setError(String(reason)); setFiles([]); });
  });
  const shown = createMemo(() => (files() ?? []).filter((file) => file.name.toLowerCase().includes(query().toLowerCase())));
  async function pick(file: SpaceFile) {
    const space = props.store.state.snapshot?.active_space_id; if (!space) return;
    // The host's attach action embeds pictures; documents are referenced by name for the files tool to read.
    if (file.kind !== "image" && file.kind !== "video") { props.onPick(`\`${file.name}\` `); return; }
    try { const result = await props.store.api.request<{ markdown: string }>(`/v1/media/action?space_id=${encodeURIComponent(space)}`, { method: "POST", body: JSON.stringify({ action: "attach", kind: file.kind, name: file.name }) }); props.onPick(result.markdown); }
    catch (reason) { setError(String(reason)); }
  }
  return <Modal open={props.open} onClose={props.onClose} title="Add a file from this space" class="file-picker">
    <div class="picker-search"><Icon name="search" size={16} /><input aria-label="Search files" placeholder="Search files" value={query()} onInput={(event) => setQuery(event.currentTarget.value)} /></div>
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    <div class="picker-list">
      <Show when={files()} fallback={<div class="skeleton-list"><span /><span /><span /></div>}>
        <For each={shown()} fallback={<p class="picker-empty">{query() ? "Nothing matches." : "No files in this space yet. Upload them from the Library."}</p>}>{(file) => <button class="palette-row" onClick={() => void pick(file)}><Icon name={file.kind === "image" ? "image" : file.kind === "video" ? "play" : "files"} size={16} /><span class="palette-label">{file.name}</span><span class="palette-detail">{formatBytes(file.size)}</span></button>}</For>
      </Show>
    </div>
  </Modal>;
}

function formatBytes(value: number) {
  const units = ["B", "KB", "MB", "GB"]; let size = value; let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}
