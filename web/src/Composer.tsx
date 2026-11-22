import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { CommandEntry } from "./console";
import { ModelChip } from "./ModelPicker";
import type { DugixStore } from "./state";
import { Icon } from "./ui";
import { newVim, vimKey, type VimMode } from "./vim";
import { FolderPicker } from "./FolderPicker";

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
  const vim = newVim();
  const [vimMode, setVimMode] = createSignal<VimMode>("insert");
  const vimOn = () => state.console?.keymap === "vim";
  const [choosingRoot, setChoosingRoot] = createSignal(false);
  let fileInput!: HTMLInputElement;
  createEffect(() => { props.value; queueMicrotask(() => { if (!textarea) return; textarea.style.height = "auto"; textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`; }); });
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
  return <div class="composer-wrap">
    <Show when={queued().length}><div class="queue-strip" aria-label="Queued messages"><div class="queue-head"><Icon name="queue" size={13} /><span>{queued().length} waiting for the reply</span><button onClick={() => void props.store.command({ Queue: { action: "Send" } })}>Send now</button><button onClick={() => void props.store.command({ Queue: { action: { Edit: null } } })}>Edit last</button><button onClick={() => void props.store.command({ Queue: { action: "Clear" } })}>Clear</button></div>
      <For each={queued()}>{(text, index) => <div class="queue-row"><span>{text}</span><button aria-label={`Drop queued message ${index() + 1}`} onClick={() => void props.store.command({ Queue: { action: { Drop: index() + 1 } } })}><Icon name="close" size={12} /></button></div>}</For>
    </div></Show>
    <div class="composer" classList={{ "has-menu": suggestions().length > 0 }}>
      <Show when={suggestions().length}><div class="slash-menu" role="listbox" aria-label="Commands"><For each={suggestions()}>{(row, index) => <button role="option" aria-selected={cursor() === index()} classList={{ active: cursor() === index() }} onMouseEnter={() => setCursor(index())} onMouseDown={(event) => { event.preventDefault(); complete(row); }}><code>/{row.name}</code><span>{row.desc}</span><Show when={row.skill}><em>skill</em></Show></button>}</For><div class="slash-foot"><kbd>tab</kbd> complete <kbd>↵</kbd> run <kbd>esc</kbd> close</div></div></Show>
      <Show when={state.console?.skill_armed}><div class="armed-skill"><Icon name="sparkle" size={12} /> skill <strong>{state.console!.skill_armed}</strong> armed for the next message</div></Show>
      <textarea ref={textarea} value={props.value} onInput={(event) => props.setValue(event.currentTarget.value)} onKeyDown={onKeyDown} placeholder="Ask Dugix anything…" aria-label="Message" rows="1" />
      <div class="composer-bar">
        <div class="composer-left">
          <button class="icon-button" aria-label="Attach an image" title="Attach an image (or paste one)" disabled={props.uploading} onClick={() => fileInput.click()}><Icon name="attach" size={16} /></button>
          <input ref={fileInput} class="visually-hidden" aria-label="Attach image" type="file" accept="image/png,image/jpeg,image/webp,image/gif" disabled={props.uploading} onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) props.onAttach(file); event.currentTarget.value = ""; }} />
          <ModelChip store={props.store} />
          <Show when={mode()}><button class="chip" classList={{ "chip-agent": mode() === "agent" }} title={mode() === "agent" ? `Agent mode in ${state.console?.workspace_root ?? "the current folder"} — tools may edit files` : "Chat mode — no file edits"} aria-label={`Mode: ${mode()}`} onClick={() => { if (mode() === "agent") void props.store.command({ SetWorkMode: { mode: "Chat", root: null } }); else setChoosingRoot(true); }}><Icon name={mode() === "agent" ? "terminal" : "chat"} size={13} /><span class="chip-text">{mode() === "agent" ? "Agent" : "Chat"}</span></button></Show>
          <Show when={choosingRoot()}><FolderPicker store={props.store} initial={state.console?.workspace_root} title="Agent mode works in this folder" onClose={() => setChoosingRoot(false)} onPick={(root) => { setChoosingRoot(false); void props.store.command({ SetWorkMode: { mode: "Agent", root } }); }} /></Show>
          <Show when={vimOn()}><span class="chip vim-chip" classList={{ normal: vimMode() === "normal" }} title="Vim keys: Esc for normal mode, i to insert">{vimMode() === "normal" ? "NORMAL" : "INSERT"}</span></Show>
          <Show when={state.snapshot?.settings.incognito}><span class="chip chip-warn" title="Nothing is saved while incognito"><Icon name="mask" size={13} /><span class="chip-text">Incognito</span></span></Show>
        </div>
        <div class="composer-right">
          <Show when={props.uploading}><span class="composer-hint">Uploading…</span></Show>
          <Show when={context() !== null}><span class="context-meter" classList={{ high: context()! >= 80 }} title={`${context()}% of the context window used`} aria-label={`Context ${context()}% used`}><svg viewBox="0 0 20 20" width="14" height="14"><circle cx="10" cy="10" r="8" /><circle cx="10" cy="10" r="8" class="fill" style={{ "stroke-dasharray": `${(context()! / 100) * 50.3} 50.3` }} /></svg>{context()}%</span></Show>
          <span class="composer-hint"><kbd>/</kbd> commands · <kbd>⇧↵</kbd> newline</span>
          <Show when={props.running} fallback={<button class="send-button" onClick={props.onSend} disabled={!props.value.trim()} aria-label="Send"><Icon name="send" size={16} /></button>}>
            <Show when={props.value.trim()}><button class="send-button queue" onClick={props.onSend} aria-label="Queue message" title="Queue for after this reply"><Icon name="queue" size={15} /></button></Show>
            <button class="stop-button" onClick={props.onStop} aria-label="Stop response"><Icon name="stop" size={13} filled /></button>
          </Show>
        </div>
      </div>
    </div>
  </div>;
}
