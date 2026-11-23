import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, useContext } from "solid-js";
import { Composer } from "./Composer";
import { DisplayPanel, sanitizeDisplayParts } from "./DisplayPanel";
import { MarkdownContent, MediaContext } from "./MarkdownContent";
import { markdown } from "./markdown";
import type { DugixStore } from "./state";
import type { DisplayPart, Gate, Message, StreamDraft } from "./types";
import { Icon } from "./ui";
import { IconButton, Menu, Modal, type MenuItems } from "./kit";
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
  const pendingUser = createMemo(() => {
    const pending = state.pendingUser;
    return pending && pending.sessionId === state.activeSessionId ? pending : undefined;
  });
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
  const [scrolledUp, setScrolledUp] = createSignal(false);
  // Instant, not smooth: mid-animation the scroll handler would read "not at the bottom"
  // and let go of the pin while a reply is still growing.
  let pinnedTop = 0;
  const keepPinned = () => { if (messageScroll && pinnedToBottom) { messageScroll.scrollTo({ top: messageScroll.scrollHeight, behavior: "instant" }); pinnedTop = messageScroll.scrollTop; } };
  const scrollToBottom = () => {
    if (!messageScroll) return;
    pinnedToBottom = true;
    setScrolledUp(false);
    messageScroll.scrollTo({ top: messageScroll.scrollHeight, behavior: state.console?.motion === false ? "auto" : "smooth" });
  };
  // Let go only when the reader moved up. Content growing below after our own jump
  // also leaves a gap, and must not unpin (scroll events arrive after layout changes).
  const onScroll = () => {
    const gap = messageScroll.scrollHeight - messageScroll.scrollTop - messageScroll.clientHeight;
    if (gap < 80) pinnedToBottom = true;
    else if (messageScroll.scrollTop < pinnedTop - 4) pinnedToBottom = false;
    setScrolledUp(!pinnedToBottom && gap > 140 && messageScroll.scrollHeight > messageScroll.clientHeight + 20);
  };
  let content!: HTMLDivElement;
  // Panels and images render after the text arrives and grow the reply; follow them too.
  // The wrapper is always there, so this also works for a chat that starts empty.
  onMount(() => { const observer = new ResizeObserver(() => keepPinned()); observer.observe(content); onCleanup(() => observer.disconnect()); });
  createEffect(() => { messages(); draft(); pendingUser(); queueMicrotask(keepPinned); });
  createEffect(() => { state.activeSessionId; pinnedToBottom = true; setScrolledUp(false); queueMicrotask(keepPinned); });

  const empty = createMemo(() => messages().length === 0 && !draft() && !pendingUser());
  return <PanelHost.Provider value={{ review: (text) => props.setComposer(text), motion: () => state.console?.motion ?? true }}><div class="chat-screen" classList={{ empty: empty() }} onPaste={(event) => { const file = Array.from(event.clipboardData?.files ?? []).find((item) => item.type.startsWith("image/")); if (file) { event.preventDefault(); void attachImage(file); } }}>
    <div class="message-scroll" ref={messageScroll} onScroll={onScroll}><div ref={content}>
      <Show when={state.error}><div class="error-banner" role="alert">{state.error}</div></Show>
      <Show when={!empty()} fallback={<Greeting store={props.store} />}>
        <div class="message-column">
          <MessageList messages={messages()} lastAssistant={lastAssistant()} running={running()} store={props.store} />
          <Show when={pendingUser()}>{(pending) => <article class="message user pending-message"><div class="message-body"><MarkdownContent content={pending().text} /></div></article>}</Show>
          <Show when={draft()} fallback={<Show when={pendingUser()}><article class="message assistant draft-message" aria-busy="true"><div class="message-body"><div class="stream-status"><span class="shimmer">Thinking</span></div></div></article></Show>}>{(value) => <DraftView draft={value()} showReasoning={props.showReasoning} store={props.store} />}</Show>
        </div>
      </Show>
    </div></div>
    <Show when={scrolledUp() && !empty()}><button type="button" class="scroll-bottom" aria-label="Scroll to bottom" title="Scroll to bottom" onClick={scrollToBottom}><Icon name="arrowDown" size={16} /></button></Show>
    <Show when={state.console?.approval}>{(approval) => <ApprovalBar approval={approval()} onDecide={(decision) => void props.store.command({ Approve: { decision } })} />}</Show>
    <Show when={state.gate && state.gate.session_id === state.activeSessionId ? state.gate : undefined}>{(gate) => <GateBar gate={gate()} onAnswer={async (answer) => { await props.store.command({ AnswerGate: { text: answer } }); props.setComposer(""); }} />}</Show>
    <Show when={attachmentError()}><p class="error-banner" role="alert">{attachmentError()}</p></Show>
    <Composer store={props.store} value={props.composer} setValue={props.setComposer} onSend={props.onSend} running={running()} onStop={() => void props.store.command({ Cancel: { task: null } })} onAttach={(file) => void attachImage(file)} uploading={uploading()} />
    <Show when={empty() && !props.composer}><Suggestions onPick={(text) => props.setComposer(text)} /></Show>
  </div></PanelHost.Provider>;
}

/** Copy, export, and context controls for the open conversation; lives in the top bar. */
export function ConversationMenu(props: { store: DugixStore }) {
  const state = props.store.state;
  const [context, setContext] = createSignal<{ system_tokens: number; memory_tokens: number; skills_tokens: number; conversation_tokens: number; limit: number | null; compacted: boolean }>();
  const messages = createMemo(() => state.activeSessionId ? state.messages[state.activeSessionId] ?? [] : []);
  const text = createMemo(() => messages().filter((message) => message.role === "user" || message.role === "assistant").map((message) => `## ${message.role === "user" ? "You" : message.persona || "Dugix"}\n\n${message.content}`).join("\n\n"));
  async function load(open: boolean) {
    if (open && state.activeSessionId) { try { setContext(await props.store.api.context(state.activeSessionId)); } catch { setContext(undefined); } }
  }
  async function copy() { try { await navigator.clipboard.writeText(text()); props.store.showStatus("Copied conversation."); } catch { props.store.showStatus("Clipboard unavailable. Use Export conversation to download it."); } }
  function exportConversation() { download(new Blob([text()], { type: "text/markdown;charset=utf-8" }), `conversation-${state.activeSessionId ?? "draft"}.md`); }
  const run = (command: unknown) => () => void props.store.command(command);
  const total = () => { const value = context(); return value ? value.system_tokens + value.memory_tokens + value.skills_tokens + value.conversation_tokens : 0; };
  const items: MenuItems = [
    { label: "Copy conversation", icon: "copy", onSelect: () => void copy() },
    { label: "Export conversation", icon: "files", onSelect: exportConversation },
    { label: "Export report and sources", icon: "research", onSelect: run("Export") },
    "divider",
    { label: "Regenerate last reply", icon: "retry", onSelect: run("Retry") },
    { label: "Research this conversation", icon: "research", onSelect: run({ RunResearch: { topic: "", gated: true } }) },
    { group: "Advanced" },
    { label: "Compact context", icon: "queue", onSelect: run("Compact") },
    { label: "Refresh frozen prompt", icon: "sparkle", onSelect: run("RefreshPrompt") },
    { label: "Undo the agent's file changes", icon: "undo", onSelect: run("Undo") },
  ];
  return <Menu label="Conversation actions" class="conversation-menu" items={items} onOpenChange={(open) => void load(open)} trigger={<Icon name="dots" size={18} />} header={
    <Show when={context()} fallback={<p class="menu-note">{messages().reduce((sum, message) => sum + message.content.length, 0).toLocaleString()} characters in transcript</p>}>{(value) => <div class="context-card"><div class="context-bar">
      <span style={{ flex: value().system_tokens }} class="seg-system" /><span style={{ flex: value().memory_tokens }} class="seg-memory" /><span style={{ flex: value().skills_tokens }} class="seg-skills" /><span style={{ flex: value().conversation_tokens }} class="seg-conversation" /><Show when={value().limit}><span style={{ flex: Math.max(0, value().limit! - total()) }} class="seg-free" /></Show>
    </div><p class="menu-note">{value().conversation_tokens.toLocaleString()} conversation tokens · {value().system_tokens.toLocaleString()} system · {value().memory_tokens.toLocaleString()} memory · {value().skills_tokens.toLocaleString()} skills{value().limit ? ` / ${value().limit!.toLocaleString()}` : ""}</p></div>}</Show>
  } />;
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob); const link = document.createElement("a");
  link.href = url; link.download = name; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type TimelineItem =
  | { kind: "message"; message: Message; last: boolean; occurrences: number[] }
  | { kind: "tool_run"; calls: ToolCallData[] };

function MessageList(props: { messages: Message[]; lastAssistant: Message | undefined; running: boolean; store: DugixStore }) {
  // Equal panel sources are numbered through the conversation, as the terminal keys saved state.
  const occurrences = createMemo(() => {
    const seen = new Map<string, number>();
    return props.messages.map((message) => message.role === "assistant" ? uiBlocks(message.content).map((block) => { const count = seen.get(block.source) ?? 0; seen.set(block.source, count + 1); return count; }) : []);
  });
  const timeline = createMemo<TimelineItem[]>(() => {
    const out: TimelineItem[] = [];
    let toolRun: ToolCallData[] = [];
    const flushTools = () => {
      if (!toolRun.length) return;
      out.push({ kind: "tool_run", calls: toolRun });
      toolRun = [];
    };
    const occs = occurrences();
    props.messages.forEach((message, index) => {
      if (message.role === "tool_call") {
        toolRun.push(parseToolCall(message.content));
        return;
      }
      flushTools();
      out.push({
        kind: "message",
        message,
        last: message === props.lastAssistant && !props.running,
        occurrences: occs[index] ?? [],
      });
    });
    flushTools();
    return out;
  });
  return <For each={timeline()}>{(item) => <Show when={item.kind === "tool_run"} fallback={<MessageView message={(item as Extract<TimelineItem, { kind: "message" }>).message} last={(item as Extract<TimelineItem, { kind: "message" }>).last} store={props.store} occurrences={(item as Extract<TimelineItem, { kind: "message" }>).occurrences} />}>
    {(() => {
      const run = (item as Extract<TimelineItem, { kind: "tool_run" }>).calls;
      return run.length > 10 ? <ToolCallsSummary calls={run} /> : <For each={run}>{(call) => <ToolCallView call={call} />}</For>;
    })()}
  </Show>}</For>;
}

function ToolCallsSummary(props: { calls: ToolCallData[] }) {
  const [open, setOpen] = createSignal(false);
  const names = createMemo(() => [...new Set(props.calls.map((call) => call.name))].slice(0, 4).join(", "));
  return <><button class="tool-summary" onClick={() => setOpen(true)}><Icon name="tools" size={14} class="tool-summary-icon" /><span>Used {props.calls.length} tools<small>{names()}</small></span><Icon name="chevron" size={13} class="tool-caret" /></button>
    <Modal open={open()} onClose={() => setOpen(false)} title={`${props.calls.length} tool calls`} eyebrow="Activity" closeLabel="Close tool calls"><div class="dialog-body"><For each={props.calls}>{(call) => <ToolCallView call={call} />}</For></div></Modal></>;
}

function parseModeNote(content: string): string {
  try {
    const parsed = JSON.parse(content) as { mode?: string; workspace?: string | null };
    if (parsed.mode === "agent") return parsed.workspace ? `Agent mode · ${parsed.workspace}` : "Agent mode";
    if (parsed.mode === "chat") return "Chat mode";
  } catch { /* fallback below */ }
  const trimmed = content.trim();
  return trimmed.length <= 120 && !trimmed.startsWith("{") ? trimmed : "Mode changed";
}

function MessageView(props: { message: Message; last: boolean; store: DugixStore; occurrences?: number[] }) {
  const preferences = useContext(MediaContext);
  const [copied, setCopied] = createSignal(false);
  let copyTimer = 0;
  onCleanup(() => window.clearTimeout(copyTimer));
  if (props.message.role === "tool_call") return <ToolCallView call={parseToolCall(props.message.content)} />;
  // Memory hints are for the model; mode switches and compaction boundaries become clean pills.
  if (props.message.role === "recall") return null;
  if (props.message.role === "mode") return <div class="mode-divider" role="note"><span>{parseModeNote(props.message.content)}</span></div>;
  if (props.message.role === "summary") return <div class="summary-divider" role="note"><span>Context compacted</span></div>;
  const assistant = props.message.role !== "user";
  async function copy() {
    try {
      await navigator.clipboard.writeText(props.message.content);
      setCopied(true);
      window.clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => setCopied(false), 1400);
    } catch { props.store.showStatus("Clipboard unavailable."); }
  }
  const persona = () => props.message.persona && props.message.persona !== "Dugix" ? props.message.persona : "";
  return <article classList={{ message: true, user: !assistant, assistant }}>
    <div class="message-body"><Show when={assistant && persona()}><div class="message-meta"><strong>{persona()}</strong></div></Show>
      <Show when={props.message.reasoning}><Reasoning text={props.message.reasoning!} open={preferences?.showReasoning() ?? false} /></Show>
      <MessageContent content={props.message.content} displayParts={assistant ? props.message.display_parts : undefined} store={assistant ? props.store : undefined} occurrences={props.occurrences} />
      <div class="message-footer">
        <div class="message-actions">
          <IconButton label={copied() ? "Copied" : "Copy message"} tip={copied() ? "Copied" : "Copy"} icon={copied() ? "check" : "copy"} size={15} onClick={() => void copy()} />
          <Show when={assistant && props.last}><IconButton label="Regenerate reply" tip="Regenerate" icon="retry" size={15} onClick={() => void props.store.command("Retry")} /></Show>
        </div>
        <Show when={assistant && (props.message.model || props.message.tokens || props.message.cost)}><div class="message-stats"><Show when={props.message.model}><span>{props.message.model}</span></Show><Show when={props.message.tokens}><span>{props.message.tokens} tokens</span></Show><Show when={props.message.secs}><span>{props.message.secs!.toFixed(1)}s</span></Show><Show when={props.message.cost}><span>${props.message.cost!.toFixed(4)}</span></Show></div></Show>
      </div>
    </div>
  </article>;
}

function Reasoning(props: { text: string; open: boolean; live?: boolean }) {
  return <details class="reasoning" open={props.open}><summary><Show when={props.live} fallback="Reasoning">
    <span class="shimmer">Thinking</span></Show><Icon name="chevron" size={12} class="reasoning-caret" /></summary><div class="reasoning-copy">{props.text}</div></details>;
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
  return <article class="tool-message"><details><summary><Icon name="tools" size={13} class="tool-icon" /><span class="tool-name">{toolSummary(props.call)}</span><Icon name="chevron" size={12} class="tool-caret" /></summary><div class="tool-detail"><label>Arguments</label><pre>{prettyJson(props.call.arguments)}</pre><label>Result</label><pre>{props.call.result || "(no result)"}</pre></div></details></article>;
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
  const waiting = () => !props.draft.answer && !props.draft.done && !props.draft.error;
  return <><Show when={props.draft.tools.length > 10} fallback={<For each={props.draft.tools}>{(tool) => <ToolCallView call={tool} />}</For>}><ToolCallsSummary calls={props.draft.tools} /></Show><article class="message assistant draft-message" aria-busy={!props.draft.done}><div class="message-body">
    <Show when={props.draft.reasoning}><Reasoning text={props.draft.reasoning} open={props.showReasoning} live={waiting()} /></Show>
    <Show when={props.draft.status} fallback={<Show when={waiting() && !props.draft.reasoning}><div class="stream-status"><span class="shimmer">Thinking</span></div></Show>}><div class="stream-status"><span class="shimmer">{props.draft.status}</span></div></Show>
    <MessageContent content={props.draft.answer} store={props.store} live />
    <Show when={props.draft.answer && !props.draft.done && !props.draft.error}><span class="cursor" aria-hidden="true" /></Show>
    <Show when={props.draft.error}><div class="stream-error" role="alert">{props.draft.error}</div></Show></div></article></>;
}

function GateBar(props: { gate: Gate; onAnswer: (answer: string) => Promise<void> }) {
  const [answer, setAnswer] = createSignal("");
  const plan = "Approve" in props.gate.phase;
  return <div class="gate-bar"><span><Icon name="research" size={14} /> {plan ? "Approve the research plan, or describe changes" : "Dugix is waiting for your input"}</span><input value={answer()} onInput={(event) => setAnswer(event.currentTarget.value)} placeholder={plan ? "approve, or what to change…" : "Answer the research question…"} onKeyDown={(event) => { if (event.key === "Enter" && answer().trim()) void props.onAnswer(answer()); }} /><button onClick={() => { if (answer().trim()) void props.onAnswer(answer()); }}>Reply</button></div>;
}

function ApprovalBar(props: { approval: NonNullable<NonNullable<DugixStore["state"]["console"]>["approval"]>; onDecide: (decision: string) => void }) {
  const [detail, setDetail] = createSignal(false);
  const onKey = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) return;
    if (event.target instanceof HTMLElement && event.target.isContentEditable) return;
    if (document.querySelector('[role="dialog"]:not([data-closed]), [role="menu"]:not([data-closed])')) return;
    if (event.key === "y") props.onDecide("Allow");
    else if (event.key === "n") props.onDecide("Deny");
    else if (event.key === "a" && props.approval.allow_session) props.onDecide("AllowForSession");
  };
  window.addEventListener("keydown", onKey);
  onCleanup(() => window.removeEventListener("keydown", onKey));
  return <div class="approval-bar" role="alertdialog" aria-label="Tool approval"><div class="approval-head"><Icon name="harness" size={15} /><div><strong>{props.approval.tool}{props.approval.action ? ` · ${props.approval.action}` : ""}</strong><p>{props.approval.summary}</p></div><Show when={props.approval.detail}><button class="link-button" onClick={() => setDetail(!detail())}>{detail() ? "Hide" : "Preview"}</button></Show></div>
    <Show when={detail()}><pre class="approval-detail">{props.approval.detail}</pre></Show>
    <div class="approval-actions"><button class="primary" onClick={() => props.onDecide("Allow")}>Allow <kbd>y</kbd></button><Show when={props.approval.allow_session}><button onClick={() => props.onDecide("AllowForSession")}>Allow for session <kbd>a</kbd></button></Show><Show when={props.approval.connector}><button onClick={() => props.onDecide("AllowAlways")}>Always allow</button></Show><button onClick={() => props.onDecide("ReviewEach")}>Review each</button><button class="danger" onClick={() => props.onDecide("Deny")}>Deny <kbd>n</kbd></button></div>
  </div>;
}

function Greeting(props: { store: DugixStore }) {
  const hour = new Date().getHours();
  const hello = hour < 5 ? "Working late?" : hour < 12 ? "Good morning." : hour < 18 ? "Good afternoon." : "Good evening.";
  return <div class="greeting"><h1>{hello} What are we working on?</h1><p>New chat in <strong>{props.store.state.snapshot?.active_space_name ?? "this space"}</strong></p></div>;
}

function Suggestions(props: { onPick: (text: string) => void }) {
  const suggestions = [
    { icon: "research" as const, title: "Research a topic", text: "/research " },
    { icon: "brain" as const, title: "Think through a decision", text: "Help me think through a decision: " },
    { icon: "apps" as const, title: "Build a small app", text: "Build me an app that " },
    { icon: "files" as const, title: "Summarize a document", text: "Summarize this document: " },
  ];
  return <div class="suggestions"><For each={suggestions}>{(suggestion, index) => <button style={{ "animation-delay": `${index() * 40}ms` }} onClick={() => props.onPick(suggestion.text)}><Icon name={suggestion.icon} size={15} /><span>{suggestion.title}</span></button>}</For></div>;
}
