import { For, Show, createEffect, createMemo, createSignal, onCleanup, useContext } from "solid-js";
import { Composer } from "./Composer";
import { DisplayPanel, sanitizeDisplayParts } from "./DisplayPanel";
import { MarkdownContent, MediaContext } from "./MarkdownContent";
import { markdown } from "./markdown";
import type { DugixStore } from "./state";
import type { DisplayPart, Gate, Message, StreamDraft } from "./types";
import { Icon } from "./ui";
import { LivePanel, PanelHost, uiBlocks } from "./LivePanel";

interface ToolCallData { name: string; arguments: string; result: string }

export function ChatScreen(props: {
  store: DugixStore;
  composer: string;
  setComposer: (value: string) => void;
  onSend: () => void;
  showReasoning: boolean;
}) {
  const state = props.store.state;
  const [uploading, setUploading] = createSignal(false);
  const [attachmentError, setAttachmentError] = createSignal("");
  const activeSession = createMemo(() => state.snapshot?.sessions.find((session) => session.id === state.activeSessionId));
  const messages = createMemo(() => state.activeSessionId ? state.messages[state.activeSessionId] ?? [] : []);
  const draft = createMemo(() => state.activeSessionId ? state.drafts[state.activeSessionId] : undefined);
  const running = createMemo(() => Boolean(activeSession() && state.snapshot?.tasks.some((task) => task.session_id === activeSession()?.id)));
  const lastAssistant = createMemo(() => { const list = messages(); for (let index = list.length - 1; index >= 0; index--) if (list[index].role === "assistant") return list[index]; return undefined; });

  async function attachImage(file: File) {
    const space = state.snapshot?.active_space_id;
    const session = state.activeSessionId;
    if (!space || uploading()) return;
    setUploading(true); setAttachmentError("");
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error("Chat images must be 10 MiB or smaller.");
      const result = await props.store.api.request<{ markdown: string }>(`/v1/attachments?space_id=${encodeURIComponent(space)}`, { method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" } });
      if (space === state.snapshot?.active_space_id && session === state.activeSessionId) props.setComposer(`${props.composer}${props.composer ? "\n" : ""}${result.markdown}`);
    } catch (error) { setAttachmentError(String(error)); }
    finally { setUploading(false); }
  }

  let messageScroll!: HTMLDivElement;
  let pinnedToBottom = true;
  const keepPinned = () => { if (messageScroll && pinnedToBottom) messageScroll.scrollTop = messageScroll.scrollHeight; };
  createEffect(() => { messages(); draft(); queueMicrotask(keepPinned); });
  createEffect(() => { state.activeSessionId; pinnedToBottom = true; queueMicrotask(keepPinned); });

  return <PanelHost.Provider value={{ review: (text) => props.setComposer(text), motion: () => state.console?.motion ?? true }}><div class="chat-screen" onPaste={(event) => { const file = Array.from(event.clipboardData?.files ?? []).find((item) => item.type.startsWith("image/")); if (file) { event.preventDefault(); void attachImage(file); } }}>
    <div class="message-scroll" ref={messageScroll} onScroll={() => { pinnedToBottom = messageScroll.scrollHeight - messageScroll.scrollTop - messageScroll.clientHeight < 80; }}>
      <Show when={state.error}><div class="error-banner" role="alert">{state.error}</div></Show>
      <Show when={messages().length > 0 || draft()} fallback={<EmptyState store={props.store} onSuggestion={(text) => props.setComposer(text)} />}>
        <div class="message-column">
          <MessageList messages={messages()} lastAssistant={lastAssistant()} running={running()} store={props.store} />
          <Show when={draft()}>{(value) => <DraftView draft={value()} showReasoning={props.showReasoning} store={props.store} />}</Show>
        </div>
      </Show>
    </div>
    <Show when={state.console?.approval}>{(approval) => <ApprovalBar approval={approval()} onDecide={(decision) => void props.store.command({ Approve: { decision } })} />}</Show>
    <Show when={state.gate && state.gate.session_id === state.activeSessionId ? state.gate : undefined}>{(gate) => <GateBar gate={gate()} onAnswer={async (answer) => { await props.store.command({ AnswerGate: { text: answer } }); props.setComposer(""); }} />}</Show>
    <Show when={attachmentError()}><p class="error-banner" role="alert">{attachmentError()}</p></Show>
    <Composer store={props.store} value={props.composer} setValue={props.setComposer} onSend={props.onSend} running={running()} onStop={() => void props.store.command({ Cancel: { task: null } })} onAttach={(file) => void attachImage(file)} uploading={uploading()} />
  </div></PanelHost.Provider>;
}

/** Copy, export, and context controls for the open conversation; lives in the top bar. */
export function ConversationMenu(props: { store: DugixStore }) {
  const state = props.store.state;
  const [open, setOpen] = createSignal(false);
  const [context, setContext] = createSignal<{ system_tokens: number; memory_tokens: number; skills_tokens: number; conversation_tokens: number; limit: number | null; compacted: boolean }>();
  const messages = createMemo(() => state.activeSessionId ? state.messages[state.activeSessionId] ?? [] : []);
  const text = createMemo(() => messages().filter((message) => message.role === "user" || message.role === "assistant").map((message) => `## ${message.role === "user" ? "You" : message.persona || "Dugix"}\n\n${message.content}`).join("\n\n"));
  async function toggle() {
    const next = !open(); setOpen(next);
    if (next && state.activeSessionId) { try { setContext(await props.store.api.context(state.activeSessionId)); } catch { setContext(undefined); } }
  }
  async function copy() { try { await navigator.clipboard.writeText(text()); props.store.showStatus("Copied conversation."); } catch { props.store.showStatus("Clipboard unavailable. Use Export conversation to download it."); } setOpen(false); }
  function exportConversation() { download(new Blob([text()], { type: "text/markdown;charset=utf-8" }), `conversation-${state.activeSessionId ?? "draft"}.md`); setOpen(false); }
  const run = (command: unknown) => { void props.store.command(command); setOpen(false); };
  const total = () => { const value = context(); return value ? value.system_tokens + value.memory_tokens + value.skills_tokens + value.conversation_tokens : 0; };
  return <div class="menu-wrap">
    <button class="icon-button" aria-label="Conversation actions" aria-expanded={open()} onClick={() => void toggle()}><Icon name="dots" size={18} /></button>
    <Show when={open()}><button class="popover-scrim" aria-label="Close conversation actions" onClick={() => setOpen(false)} /><div class="menu" role="menu">
      <Show when={context()} fallback={<p class="menu-note">{messages().reduce((sum, message) => sum + message.content.length, 0).toLocaleString()} characters in transcript</p>}>{(value) => <div class="context-card"><div class="context-bar">
        <span style={{ flex: value().system_tokens }} class="seg-system" /><span style={{ flex: value().memory_tokens }} class="seg-memory" /><span style={{ flex: value().skills_tokens }} class="seg-skills" /><span style={{ flex: value().conversation_tokens }} class="seg-conversation" /><Show when={value().limit}><span style={{ flex: Math.max(0, value().limit! - total()) }} class="seg-free" /></Show>
      </div><p class="menu-note">{value().conversation_tokens.toLocaleString()} conversation tokens · {value().system_tokens.toLocaleString()} system · {value().memory_tokens.toLocaleString()} memory · {value().skills_tokens.toLocaleString()} skills{value().limit ? ` / ${value().limit!.toLocaleString()}` : ""}</p></div>}</Show>
      <button role="menuitem" onClick={() => void copy()}><Icon name="copy" size={14} />Copy conversation</button>
      <button role="menuitem" onClick={exportConversation}><Icon name="files" size={14} />Export conversation</button>
      <button role="menuitem" onClick={() => run("Export")}><Icon name="research" size={14} />Export report and sources</button>
      <div class="menu-divider" />
      <button role="menuitem" onClick={() => run("Retry")}><Icon name="retry" size={14} />Regenerate last reply</button>
      <button role="menuitem" onClick={() => run("Undo")}><Icon name="undo" size={14} />Undo the agent's file changes</button>
      <button role="menuitem" onClick={() => run("Compact")}><Icon name="queue" size={14} />Compact context</button>
      <button role="menuitem" onClick={() => run("RefreshPrompt")}><Icon name="sparkle" size={14} />Refresh frozen prompt</button>
      <button role="menuitem" onClick={() => run({ RunResearch: { topic: "", gated: true } })}><Icon name="research" size={14} />Research this conversation</button>
    </div></Show>
  </div>;
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob); const link = document.createElement("a");
  link.href = url; link.download = name; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function MessageList(props: { messages: Message[]; lastAssistant: Message | undefined; running: boolean; store: DugixStore }) {
  const toolCalls = createMemo(() => props.messages.filter((message) => message.role === "tool_call").map((message) => parseToolCall(message.content)));
  const compact = createMemo(() => toolCalls().length > 10);
  const firstToolIndex = createMemo(() => props.messages.findIndex((message) => message.role === "tool_call"));
  // Equal panel sources are numbered through the conversation, as the terminal keys saved state.
  const occurrences = createMemo(() => {
    const seen = new Map<string, number>();
    return props.messages.map((message) => message.role === "assistant" ? uiBlocks(message.content).map((block) => { const count = seen.get(block.source) ?? 0; seen.set(block.source, count + 1); return count; }) : []);
  });
  return <For each={props.messages}>{(message, index) => <Show when={message.role === "tool_call" && compact()} fallback={<MessageView message={message} last={message === props.lastAssistant && !props.running} store={props.store} occurrences={occurrences()[index()]} />}><Show when={index() === firstToolIndex()}><ToolCallsSummary calls={toolCalls()} /></Show></Show>}</For>;
}

function ToolCallsSummary(props: { calls: ToolCallData[] }) {
  const [open, setOpen] = createSignal(false);
  return <><button class="tool-summary" onClick={() => setOpen(true)}><span class="tool-summary-icon"><Icon name="tools" size={15} /></span><span><strong>{props.calls.length} tool calls</strong><small>Collapsed to keep the conversation readable</small></span><span class="tool-summary-open">Inspect</span></button><Show when={open()}><div class="modal-backdrop" role="presentation" onClick={(event) => event.target === event.currentTarget && setOpen(false)}><section class="modal" role="dialog" aria-modal="true" aria-label="Tool calls"><header><div><span class="eyebrow">ACTIVITY</span><h2>{props.calls.length} tool calls</h2></div><button class="icon-button" onClick={() => setOpen(false)} aria-label="Close tool calls"><Icon name="close" /></button></header><div class="modal-body"><For each={props.calls}>{(call) => <ToolCallView call={call} />}</For></div></section></div></Show></>;
}

function MessageView(props: { message: Message; last: boolean; store: DugixStore; occurrences?: number[] }) {
  const preferences = useContext(MediaContext);
  const [copied, setCopied] = createSignal(false);
  if (props.message.role === "tool_call") return <ToolCallView call={parseToolCall(props.message.content)} />;
  // Memory hints are for the model; the terminal shows them as one dim line.
  if (props.message.role === "recall") return null;
  const assistant = props.message.role !== "user";
  async function copy() { try { await navigator.clipboard.writeText(props.message.content); setCopied(true); window.setTimeout(() => setCopied(false), 1400); } catch { props.store.showStatus("Clipboard unavailable."); } }
  return <article classList={{ message: true, user: !assistant, assistant }}>
    <Show when={assistant}><div class="message-avatar"><Icon name="sparkle" size={15} /></div></Show>
    <div class="message-body"><Show when={assistant}><div class="message-meta"><strong>{props.message.persona || "Dugix"}</strong><Show when={props.message.model}><span>{props.message.model}</span></Show></div></Show>
      <Show when={props.message.reasoning}><details class="reasoning" open={preferences?.showReasoning()}><summary>Reasoning</summary><div class="reasoning-copy">{props.message.reasoning}</div></details></Show>
      <MessageContent content={props.message.content} displayParts={assistant ? props.message.display_parts : undefined} store={assistant ? props.store : undefined} occurrences={props.occurrences} />
      <Show when={assistant}><div class="message-footer">
        <Show when={assistant && (props.message.tokens || props.message.cost)}><div class="message-stats"><Show when={props.message.tokens}><span>{props.message.tokens} tokens</span></Show><Show when={props.message.secs}><span>{props.message.secs!.toFixed(1)}s</span></Show><Show when={props.message.cost}><span>${props.message.cost!.toFixed(4)}</span></Show></div></Show>
        <div class="message-actions"><button class="icon-button" aria-label={copied() ? "Copied" : "Copy message"} title="Copy" onClick={() => void copy()}><Icon name={copied() ? "check" : "copy"} size={14} /></button><Show when={props.last}><button class="icon-button" aria-label="Regenerate reply" title="Regenerate" onClick={() => void props.store.command("Retry")}><Icon name="retry" size={14} /></button></Show></div>
      </div></Show>
    </div>
  </article>;
}

function MessageContent(props: { content: string; displayParts?: DisplayPart[] | null; store?: DugixStore; occurrences?: number[]; live?: boolean }) {
  const parts = createMemo(() => sanitizeDisplayParts(props.displayParts));
  // Interactive `dugix-ui` fences become live panels; the prose around them stays Markdown.
  const pieces = createMemo(() => {
    if (!props.store || parts()) return null;
    const blocks = uiBlocks(props.content);
    if (!blocks.length) return null;
    const out: ({ kind: "md"; text: string } | { kind: "panel"; source: string; occurrence: number })[] = [];
    let at = 0;
    blocks.forEach((block, index) => {
      const before = props.content.slice(at, block.start);
      if (before.trim()) out.push({ kind: "md", text: before });
      out.push({ kind: "panel", source: block.source, occurrence: props.occurrences?.[index] ?? 0 });
      at = block.end;
    });
    const rest = props.content.slice(at);
    if (rest.trim()) out.push({ kind: "md", text: rest });
    return out;
  });
  return <Show when={pieces()} fallback={<Show when={parts()} fallback={<MarkdownWithSources content={props.content} />}>{(items) => <div class="display-parts"><For each={items()}>{(part, index) => <Show when={part.type === "panel" ? part : undefined} fallback={<Show when={index() === items().length - 1} fallback={<MarkdownContent content={part.type === "markdown" ? part.text : ""} />}><MarkdownWithSources content={part.type === "markdown" ? part.text : ""} /></Show>}>{(panel) => <DisplayPanel panel={panel()} />}</Show>}</For></div>}</Show>}>{(items) =>
    <div class="display-parts"><For each={items()}>{(piece) => piece.kind === "md" ? <MarkdownContent content={piece.text} /> : <LivePanel store={props.store!} program={piece.source} sessionId={props.live ? null : props.store!.state.activeSessionId} occurrence={piece.occurrence} />}</For></div>
  }</Show>;
}

function MarkdownWithSources(props: { content: string }) {
  const sources = createMemo(() => splitSources(props.content));
  return <><Show when={sources().body}><MarkdownContent content={sources().body} /></Show><Show when={sources().items}><section class="sources"><h3>Sources</h3><div class="source-list markdown" innerHTML={markdown(sources().items)} /></section></Show></>;
}

function splitSources(content: string): { body: string; items: string } {
  const match = content.match(/(?:^|\n)(Sources|References):\s*\n([\s\S]*)$/i);
  if (!match || match.index === undefined) return { body: content, items: "" };
  return { body: content.slice(0, match.index).trimEnd(), items: match[2].trim() };
}

function ToolCallView(props: { call: ToolCallData }) {
  return <article class="tool-message"><div class="tool-avatar"><Icon name="tools" size={14} /></div><div class="tool-content"><details><summary><strong>{toolSummary(props.call)}</strong><span>tool call</span></summary><div class="tool-detail"><label>ARGUMENTS</label><pre>{prettyJson(props.call.arguments)}</pre><label>RESULT</label><pre>{props.call.result || "(no result)"}</pre></div></details></div></article>;
}

function parseToolCall(content: string): ToolCallData {
  try { const value = JSON.parse(content) as Partial<ToolCallData>; return { name: value.name || "unknown", arguments: value.arguments || "{}", result: value.result || "" }; }
  catch { return { name: "tool call", arguments: content, result: "" }; }
}

function prettyJson(value: string): string { try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; } }

function toolSummary(call: ToolCallData): string {
  let args: Record<string, unknown> = {};
  try { args = JSON.parse(call.arguments) as Record<string, unknown>; } catch { /* keep raw arguments below */ }
  const text = (key: string) => typeof args[key] === "string" ? args[key] as string : "";
  if (call.name === "batch" && Array.isArray(args.calls)) return `batch · ${args.calls.length} operations`;
  if (call.name === "search") return `search · ${text("query") || "web query"}`;
  if (call.name === "fetch_url") return `fetch_url · ${text("url") || "URL"}`;
  const first = Object.values(args).find((value) => typeof value === "string") as string | undefined;
  return first ? `${call.name} · ${first.slice(0, 90)}` : call.name;
}

function DraftView(props: { draft: StreamDraft; showReasoning: boolean; store: DugixStore }) {
  return <><Show when={props.draft.tools.length > 10} fallback={<For each={props.draft.tools}>{(tool) => <ToolCallView call={tool} />}</For>}><ToolCallsSummary calls={props.draft.tools} /></Show><article class="message assistant draft-message"><div class="message-avatar"><Icon name="sparkle" size={15} /></div><div class="message-body"><div class="message-meta"><strong>Dugix</strong><span class="live-label">LIVE</span></div><Show when={props.draft.reasoning}><details class="reasoning" open={props.showReasoning}><summary>Reasoning</summary><div class="reasoning-copy">{props.draft.reasoning}</div></details></Show><Show when={props.draft.status}><div class="stream-status"><span class="spinner" /> {props.draft.status}</div></Show><MessageContent content={props.draft.answer} store={props.store} live /><Show when={!props.draft.done && !props.draft.error}><span class="cursor" /></Show><Show when={props.draft.error}><div class="stream-error">{props.draft.error}</div></Show></div></article></>;
}

function GateBar(props: { gate: Gate; onAnswer: (answer: string) => Promise<void> }) {
  const [answer, setAnswer] = createSignal("");
  const plan = "Approve" in props.gate.phase;
  return <div class="gate-bar"><span><Icon name="research" size={14} /> {plan ? "Approve the research plan, or describe changes" : "Dugix is waiting for your input"}</span><input value={answer()} onInput={(event) => setAnswer(event.currentTarget.value)} placeholder={plan ? "approve, or what to change…" : "Answer the research question…"} onKeyDown={(event) => { if (event.key === "Enter" && answer().trim()) void props.onAnswer(answer()); }} /><button onClick={() => { if (answer().trim()) void props.onAnswer(answer()); }}>Reply</button></div>;
}

function ApprovalBar(props: { approval: NonNullable<NonNullable<DugixStore["state"]["console"]>["approval"]>; onDecide: (decision: string) => void }) {
  const [detail, setDetail] = createSignal(false);
  const onKey = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    if (event.key === "y") props.onDecide("Allow"); else if (event.key === "n") props.onDecide("Deny"); else if (event.key === "a" && props.approval.allow_session) props.onDecide("AllowForSession");
  };
  window.addEventListener("keydown", onKey);
  onCleanup(() => window.removeEventListener("keydown", onKey));
  return <div class="approval-bar" role="alertdialog" aria-label="Tool approval"><div class="approval-head"><Icon name="harness" size={15} /><div><strong>{props.approval.tool}{props.approval.action ? ` · ${props.approval.action}` : ""}</strong><p>{props.approval.summary}</p></div><Show when={props.approval.detail}><button class="link-button" onClick={() => setDetail(!detail())}>{detail() ? "Hide" : "Preview"}</button></Show></div>
    <Show when={detail()}><pre class="approval-detail">{props.approval.detail}</pre></Show>
    <div class="approval-actions"><button class="primary" onClick={() => props.onDecide("Allow")}>Allow <kbd>y</kbd></button><Show when={props.approval.allow_session}><button onClick={() => props.onDecide("AllowForSession")}>Allow for session <kbd>a</kbd></button></Show><Show when={props.approval.connector}><button onClick={() => props.onDecide("AllowAlways")}>Always allow</button></Show><button onClick={() => props.onDecide("ReviewEach")}>Review each</button><button class="danger" onClick={() => props.onDecide("Deny")}>Deny <kbd>n</kbd></button></div>
  </div>;
}

function EmptyState(props: { store: DugixStore; onSuggestion: (text: string) => void }) {
  const suggestions = [
    { icon: "research" as const, title: "Research a topic", text: "/research " },
    { icon: "chat" as const, title: "Think through a decision", text: "Help me think through a decision: " },
    { icon: "apps" as const, title: "Build a small app", text: "Build me an app that " },
  ];
  return <div class="empty-state"><div class="empty-icon"><Icon name="sparkle" size={26} /></div><h1>What are we working on?</h1><p>New conversation in <strong>{props.store.state.snapshot?.active_space_name ?? "this space"}</strong>. Type <kbd>/</kbd> for commands.</p><div class="suggestions"><For each={suggestions}>{(suggestion) => <button onClick={() => props.onSuggestion(suggestion.text)}><Icon name={suggestion.icon} size={16} /><span>{suggestion.title}</span></button>}</For></div></div>;
}
