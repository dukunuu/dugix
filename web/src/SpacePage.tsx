import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { relativeTime, type MemoryChapter } from "./console";
import type { Router } from "./router";
import type { DugixStore } from "./state";
import { Badge, Empty, Icon, Tabs } from "./ui";

type SpaceTab = "conversations" | "instructions" | "memory";

/** One space as a place: its conversations, the instructions it gives the model, and what it remembers. */
export function SpacePage(props: { store: DugixStore; router: Router; spaceId: string | undefined; tab: string | undefined }) {
  const state = props.store.state;
  const space = createMemo(() => state.tree.find((entry) => entry.id === (props.spaceId ?? state.snapshot?.active_space_id)));
  const tab = createMemo<SpaceTab>(() => (["conversations", "instructions", "memory"].includes(props.tab ?? "") ? props.tab : "conversations") as SpaceTab);
  const [renaming, setRenaming] = createSignal(false);
  const [name, setName] = createSignal("");
  const [error, setError] = createSignal("");
  const isDefault = () => space()?.name === "default";
  let renameInFlight = false;
  async function rename() {
    if (!renaming() || renameInFlight) return;
    const value = name().trim(); const current = space();
    if (!current || !value || value === current.name) { setRenaming(false); return; }
    renameInFlight = true;
    try { await props.store.consoleRequest("space/rename", { id: current.id, name: value }); setRenaming(false); }
    catch (reason) { setError(String(reason)); }
    finally { renameInFlight = false; }
  }
  async function remove() {
    const current = space();
    if (!current || !window.confirm(`Delete the space “${current.name}” with all of its conversations and files? This cannot be undone.`)) return;
    try { await props.store.consoleRequest("space/delete", { id: current.id }); props.router.go("chat"); }
    catch (reason) { setError(String(reason)); }
  }
  async function newChat() {
    const current = space(); if (!current) return;
    if (!(await props.store.switchSpace(current.id))) return;
    if (props.router.go("chat")) await props.store.command("NewSession");
  }
  return <section class="workspace-page space-page">
    <Show when={space()} fallback={<Empty icon="folder" title="Space not found">It may have been deleted on another device.</Empty>}>{(current) => <>
      <header class="page-header space-header">
        <div class="space-title"><span class="space-glyph"><Icon name="folderOpen" size={22} /></span><div>
          <p class="eyebrow">Space</p>
          <Show when={renaming()} fallback={<h1>{current().name}</h1>}><form onSubmit={(event) => { event.preventDefault(); void rename(); }}><input class="title-input" aria-label="Space name" value={name()} onInput={(event) => setName(event.currentTarget.value)} onBlur={() => void rename()} onKeyDown={(event) => { if (event.key === "Escape") setRenaming(false); }} ref={(element) => queueMicrotask(() => { element.focus(); element.select(); })} /></form></Show>
          <p class="muted">{current().sessions?.length ?? 0} conversations<Show when={current().created_at}> · created {relativeTime(current().created_at)}</Show></p>
        </div></div>
        <div class="page-actions">
          <Show when={current().active} fallback={<button class="primary" onClick={() => void props.store.switchSpace(current().id)}>Switch to this space</button>}><Badge tone="accent">Active</Badge></Show>
          <button onClick={() => void newChat()}><Icon name="plus" size={14} />New conversation</button>
          <Show when={!isDefault() && state.consoleAvailable}><button class="icon-button" aria-label="Rename space" title="Rename" onClick={() => { setName(current().name); setRenaming(true); }}><Icon name="edit" size={15} /></button><button class="icon-button danger" aria-label="Delete space" title="Delete space" onClick={() => void remove()}><Icon name="trash" size={15} /></button></Show>
        </div>
      </header>
      <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
      <div class="space-shortcuts">
        <button onClick={() => { void props.store.switchSpace(current().id).then((ok) => ok && props.router.go("library", "files")); }}><Icon name="files" size={16} /><span><strong>Files</strong><small>Documents, images, videos, scripts</small></span></button>
        <button onClick={() => { void props.store.switchSpace(current().id).then((ok) => ok && props.router.go("library", "apps")); }}><Icon name="apps" size={16} /><span><strong>Apps</strong><small>Generated mini-apps</small></span></button>
        <button onClick={() => { void props.store.switchSpace(current().id).then((ok) => ok && props.router.go("library", "documents")); }}><Icon name="library" size={16} /><span><strong>Documents</strong><small>Decks, docs and sheets</small></span></button>
        <button onClick={() => { void props.store.switchSpace(current().id).then((ok) => ok && props.router.go("research")); }}><Icon name="research" size={16} /><span><strong>Research</strong><small>Runs and reports</small></span></button>
      </div>
      <Tabs label="Space sections" value={tab()} onChange={(value) => props.router.go("space", current().id, value)} items={[{ id: "conversations", label: "Conversations", icon: "chat" }, { id: "instructions", label: "Instructions", icon: "edit" }, { id: "memory", label: "Memory", icon: "brain" }]} />
      <Show when={tab() === "conversations"}><Conversations store={props.store} router={props.router} spaceId={current().id} /></Show>
      <Show when={tab() !== "conversations"}><Show when={current().active} fallback={<Empty icon="folder" title="Switch to this space to edit it"><button class="primary" onClick={() => void props.store.switchSpace(current().id)}>Switch to {current().name}</button></Empty>}>
        <Show when={tab() === "instructions"}><DocumentEditor store={props.store} kind="instructions" label="Space instructions" hint="Added to every prompt in this space. Use it for tone, goals, and house rules." /></Show>
        <Show when={tab() === "memory"}><MemoryPanel store={props.store} /></Show>
      </Show></Show>
    </>}</Show>
  </section>;
}

function Conversations(props: { store: DugixStore; router: Router; spaceId: string }) {
  const state = props.store.state;
  const [filter, setFilter] = createSignal("");
  const [editing, setEditing] = createSignal<string>();
  const [title, setTitle] = createSignal("");
  const [error, setError] = createSignal("");
  const space = createMemo(() => state.tree.find((entry) => entry.id === props.spaceId));
  const active = () => space()?.active ?? false;
  const sessions = createMemo(() => (space()?.sessions ?? []).filter((session) => `${session.title} ${session.slug ?? ""}`.toLowerCase().includes(filter().toLowerCase())));
  async function rename(id: string) {
    if (!title().trim()) return;
    try { await props.store.api.request(`/v1/sessions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ space_id: props.spaceId, title: title().trim() }) }); setEditing(undefined); await props.store.refresh(); }
    catch (value) { setError(String(value)); }
  }
  async function remove(id: string) {
    if (!window.confirm("Delete this conversation and its messages?")) return;
    try { await props.store.api.request(`/v1/sessions/${encodeURIComponent(id)}`, { method: "DELETE", body: JSON.stringify({ space_id: props.spaceId }) }); await props.store.refresh(); }
    catch (value) { setError(String(value)); }
  }
  return <div class="panel">
    <div class="panel-toolbar"><label class="inline-search"><Icon name="search" size={14} /><input aria-label="Search conversations" placeholder="Search conversations" value={filter()} onInput={(event) => setFilter(event.currentTarget.value)} /></label><Show when={!active()}><span class="muted small">Switch to this space to rename or delete.</span></Show></div>
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    <div class="list">
      <For each={sessions()} fallback={<Empty icon="chat" title={filter() ? "Nothing matches" : "No conversations yet"}>Start one with the New conversation button.</Empty>}>{(session) => <article class="list-row">
        <Icon name={session.kind === "research" ? "research" : "chat"} size={15} class="row-icon" />
        <div class="row-main"><Show when={editing() === session.id} fallback={<button class="row-title" onClick={() => { if (props.router.go("chat")) void props.store.openSession(props.spaceId, session.id); }}>{session.title || "Untitled conversation"}</button>}><input aria-label="Conversation title" value={title()} onInput={(event) => setTitle(event.currentTarget.value)} onKeyDown={(event) => { if (event.key === "Enter") void rename(session.id); if (event.key === "Escape") setEditing(undefined); }} ref={(element) => queueMicrotask(() => element.focus())} /></Show><small>{session.kind}{session.created_at ? ` · ${relativeTime(session.created_at)}` : ""}</small></div>
        <div class="row-actions"><Show when={active()}><Show when={editing() === session.id} fallback={<button class="icon-button" aria-label={`Rename ${session.title || "conversation"}`} onClick={() => { setEditing(session.id); setTitle(session.title); }}><Icon name="edit" size={14} /></button>}><button onClick={() => void rename(session.id)}>Save</button></Show><button class="icon-button danger" aria-label={`Delete ${session.title || "conversation"}`} disabled={state.activeSessionId === session.id} onClick={() => void remove(session.id)}><Icon name="trash" size={14} /></button></Show></div>
      </article>}</For>
    </div>
  </div>;
}

/** A hash-checked text document on the host (instructions, memory, or the base prompt). */
export function DocumentEditor(props: { store: DugixStore; kind: "instructions" | "memory" | "system"; label: string; hint: string }) {
  const [document, setDocument] = createSignal<{ content: string; hash: string }>();
  const [draft, setDraft] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const dirty = () => Boolean(document() && draft() !== document()!.content);
  onCleanup(props.store.guardNavigation(() => !dirty() || window.confirm("Discard unsaved document changes?")));
  const path = () => `/v1/settings/document?${new URLSearchParams({ kind: props.kind, space_id: props.store.state.snapshot?.active_space_id ?? "" })}`;
  let generation = 0;
  async function load() {
    const current = ++generation; setBusy(true); setError(""); setNotice("");
    try { const result = await props.store.api.request<{ content: string; hash: string }>(path()); if (current === generation) { setDocument(result); setDraft(result.content); } }
    catch (reason) { if (current === generation) setError(String(reason)); }
    finally { if (current === generation) setBusy(false); }
  }
  createEffect(() => { props.store.state.snapshot?.active_space_id; props.kind; void load(); });
  async function save() {
    setBusy(true); setError("");
    try { const result = await props.store.api.request<{ content: string; hash: string }>(path(), { method: "PUT", body: JSON.stringify({ content: draft(), hash: document()?.hash }) }); setDocument(result); setDraft(result.content); setNotice("Saved."); }
    catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  }
  return <div class="panel doc-editor">
    <div class="panel-toolbar"><div><strong>{props.label}</strong><p class="muted small">{props.hint}</p></div><div class="toolbar-actions"><span class="save-state" role="status">{busy() ? "Working…" : dirty() ? "Unsaved changes" : notice()}</span><button disabled={busy() || !dirty()} onClick={() => setDraft(document()?.content ?? "")}>Revert</button><button class="primary" disabled={busy() || !dirty()} onClick={() => void save()}>Save</button></div></div>
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    <textarea class="code-editor" aria-label={`${props.label} editor`} spellcheck={false} value={draft()} disabled={busy() && !document()} onInput={(event) => setDraft(event.currentTarget.value)} onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === "s") { event.preventDefault(); if (dirty()) void save(); } }} />
  </div>;
}

function MemoryPanel(props: { store: DugixStore }) {
  const [chapters, setChapters] = createSignal<MemoryChapter[]>();
  const [open, setOpen] = createSignal<string>();
  const [raw, setRaw] = createSignal(false);
  const [error, setError] = createSignal("");
  async function load() {
    try { setChapters((await props.store.api.request<{ chapters: MemoryChapter[] }>("/v1/console/memory")).chapters); }
    catch { setChapters(undefined); setRaw(true); }
  }
  createEffect(() => { props.store.state.snapshot?.active_space_id; void load(); });
  const otherSpaces = createMemo(() => props.store.state.tree.filter((space) => !space.active).map((space) => space.name));
  async function share(chapter: MemoryChapter, value: string) {
    const target = value === "all" ? "All" : value === "none" ? "None" : { Spaces: [value] };
    if (await props.store.command({ Memory: { action: { Share: { chapter: chapter.title, with: target } } } })) await load();
  }
  const shareLabel = (value: unknown) => value === "All" || value === "all" ? "all spaces" : value && typeof value === "object" && "Spaces" in (value as object) ? "some spaces" : "private";
  return <div class="panel">
    <div class="panel-toolbar"><div><strong>What Dugix remembers here</strong><p class="muted small">Chapters of facts the model reads. Pinned chapters are in every prompt.</p></div><div class="toolbar-actions"><button onClick={() => void props.store.command({ Memory: { action: "Tidy" } }).then(load)} title="Merge duplicates and reorganise chapters"><Icon name="sparkle" size={14} />Tidy</button><button onClick={() => setRaw(!raw())}>{raw() ? "Chapters" : "Edit as text"}</button></div></div>
    <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
    <Show when={!raw()} fallback={<DocumentEditor store={props.store} kind="memory" label="Memory as text" hint="The memory book as markdown. Saving replaces the chapters." />}>
      <div class="list">
        <For each={chapters() ?? []} fallback={<Empty icon="brain" title="Nothing remembered yet">Dugix writes memory as you talk. You can also edit it as text.</Empty>}>{(chapter) => <article class="memory-chapter">
          <button class="chapter-head" aria-expanded={open() === chapter.id} onClick={() => setOpen(open() === chapter.id ? undefined : chapter.id)}><Icon name="chevron" size={12} class={open() === chapter.id ? "rot" : ""} /><span><strong>{chapter.title}</strong><small>{chapter.description}</small></span><Show when={chapter.pinned}><Badge tone="accent">pinned</Badge></Show><Badge>{chapter.facts.length} facts</Badge></button>
          <Show when={open() === chapter.id}><div class="chapter-body"><ul><For each={chapter.facts}>{(fact) => <li>{fact.text}</li>}</For></ul>
            <label class="inline-field">Shared with<select aria-label={`Share ${chapter.title}`} value="" onChange={(event) => { const target = event.currentTarget.value; event.currentTarget.value = ""; if (target) void share(chapter, target).catch((reason) => setError(String(reason))); }}><option value="" disabled>{shareLabel(chapter.shared_with)}</option><option value="none">this space only</option><option value="all">all spaces</option><For each={otherSpaces()}>{(name) => <option value={name}>{name}</option>}</For></select></label>
          </div></Show>
        </article>}</For>
      </div>
    </Show>
  </div>;
}
