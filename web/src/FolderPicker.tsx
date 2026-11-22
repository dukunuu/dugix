import { For, Show, createEffect, createMemo, createSignal, untrack } from "solid-js";
import { Portal } from "solid-js/web";
import type { DugixStore } from "./state";
import { Icon } from "./ui";

interface Listing { path: string; parent: string | null; home: string; git: boolean; entries: { name: string; path: string; git: boolean }[]; truncated: boolean }

/** Browse folders on the host machine (not this browser's) and pick one. */
export function FolderPicker(props: { store: DugixStore; initial?: string | null; title?: string; onPick: (path: string) => void; onClose: () => void }) {
  const [listing, setListing] = createSignal<Listing>();
  const [path, setPath] = createSignal(props.initial ?? "");
  const [filter, setFilter] = createSignal("");
  const [hidden, setHidden] = createSignal(false);
  const [error, setError] = createSignal("");
  const [typed, setTyped] = createSignal("");
  let generation = 0;
  async function load(next: string) {
    const current = ++generation;
    const typedBefore = untrack(typed);
    setError("");
    try {
      const value = await props.store.api.request<Listing>(`/v1/console/dirs?${new URLSearchParams({ path: next, hidden: untrack(hidden) ? "1" : "0" })}`);
      // A slower, older listing must not replace the folder navigated to since.
      if (current !== generation) return;
      setListing(value); setPath(value.path); setFilter("");
      // Keep a path the person typed while this listing was on its way.
      if (untrack(typed) === typedBefore) setTyped(value.path);
    } catch (reason) { if (current === generation) setError(reason instanceof Error ? reason.message : String(reason)); }
  }
  createEffect(() => { hidden(); void load(untrack(path)); });
  const crumbs = createMemo(() => {
    const value = listing()?.path ?? "";
    const parts = value.split("/").filter(Boolean);
    return parts.map((name, index) => ({ name, path: `/${parts.slice(0, index + 1).join("/")}` }));
  });
  const shown = createMemo(() => (listing()?.entries ?? []).filter((entry) => entry.name.toLowerCase().includes(filter().toLowerCase())));
  // A portal: the picker is often opened from inside another form or label.
  return <Portal><div class="modal-backdrop" role="presentation" onClick={(event) => event.target === event.currentTarget && props.onClose()} onKeyDown={(event) => event.key === "Escape" && props.onClose()}>
    <section class="modal folder-picker" role="dialog" aria-modal="true" aria-label={props.title ?? "Choose a folder"}>
      <header><div><span class="eyebrow">ON THE HOST MACHINE</span><h2>{props.title ?? "Choose a folder"}</h2></div><button type="button" class="icon-button" aria-label="Close folder picker" onClick={props.onClose}><Icon name="close" /></button></header>
      <div class="folder-bar">
        <button type="button" class="icon-button" aria-label="Home folder" title="Home" onClick={() => void load(listing()?.home ?? "")}><Icon name="folder" size={15} /></button>
        <button type="button" class="icon-button" aria-label="Parent folder" title="Up one level" disabled={!listing()?.parent} onClick={() => void load(listing()!.parent!)}><Icon name="chevron" size={14} class="flip" /></button>
        <nav class="crumbs" aria-label="Path"><button type="button" onClick={() => void load("/")}>/</button><For each={crumbs()}>{(crumb) => <><button type="button" onClick={() => void load(crumb.path)}>{crumb.name}</button><span>/</span></>}</For></nav>
      </div>
      <div class="folder-path"><input aria-label="Folder path" value={typed()} onInput={(event) => setTyped(event.currentTarget.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void load(typed()); } }} placeholder="~/projects/app" spellcheck={false} /><button type="button" onClick={() => void load(typed())}>Go</button></div>
      <div class="folder-tools"><label class="inline-search grow"><Icon name="search" size={13} /><input aria-label="Filter folders" placeholder="Filter" value={filter()} onInput={(event) => setFilter(event.currentTarget.value)} /></label><label class="check"><input type="checkbox" checked={hidden()} onChange={(event) => setHidden(event.currentTarget.checked)} /> Hidden</label></div>
      <Show when={error()}><p class="error-banner" role="alert">{error()}</p></Show>
      <div class="folder-list" role="listbox" aria-label="Folders">
        <For each={shown()} fallback={<p class="picker-empty">{listing() ? "No subfolders here." : "Loading…"}</p>}>{(entry) => <button type="button" role="option" class="folder-row" onDblClick={() => props.onPick(entry.path)} onClick={() => void load(entry.path)}><Icon name="folder" size={15} /><span>{entry.name}</span><Show when={entry.git}><span class="badge accent">git</span></Show><Icon name="chevron" size={12} class="row-caret" /></button>}</For>
        <Show when={listing()?.truncated}><p class="picker-empty">Showing the first 500 — type a path or filter.</p></Show>
      </div>
      <footer class="folder-foot"><code title={listing()?.path}>{listing()?.path}</code><Show when={listing()?.git}><span class="badge accent">git repository</span></Show><button type="button" onClick={props.onClose}>Cancel</button><button type="button" class="primary" disabled={!listing()} onClick={() => props.onPick(listing()!.path)}>Use this folder</button></footer>
    </section>
  </div></Portal>;
}

/** A path field with a Browse button that opens the host folder picker. */
export function FolderField(props: { store: DugixStore; label: string; value: string; onChange: (value: string) => void; placeholder?: string; required?: boolean }) {
  const [open, setOpen] = createSignal(false);
  return <div class="field folder-field"><label>{props.label}
    <span class="folder-input"><input value={props.value} required={props.required} placeholder={props.placeholder ?? "Default: the host's current folder"} onInput={(event) => props.onChange(event.currentTarget.value)} spellcheck={false} /><button type="button" onClick={() => setOpen(true)}><Icon name="folderOpen" size={14} />Browse</button></span></label>
    <Show when={open()}><FolderPicker store={props.store} initial={props.value || null} title={props.label} onPick={(path) => { props.onChange(path); setOpen(false); }} onClose={() => setOpen(false)} /></Show>
  </div>;
}
