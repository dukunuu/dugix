import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { formatContext, shortModelName, splitModelId, type RichModel } from "./console";
import type { DugixStore } from "./state";
import { Icon } from "./ui";

/** Every model the host knows, richest view first; older hosts only list id and name. */
export function useModels(store: DugixStore) {
  return createMemo<RichModel[]>(() => store.state.models.length ? store.state.models : (store.state.snapshot?.models ?? []).map((model) => ({ ...model, backend: splitModelId(model.id).backend })));
}

const backendLabels: Record<string, string> = { openrouter: "OpenRouter", openai: "OpenAI", opencode: "OpenCode Zen", opencodego: "OpenCode Go", "opencode-go": "OpenCode Go", codex: "Codex", mistral: "Mistral", local: "Local" };
export function backendLabel(value: string) { return backendLabels[value.toLowerCase()] ?? value; }

function price(model: RichModel) {
  if (!model.pricing) return "";
  const format = (value: number) => value >= 10 ? value.toFixed(0) : value.toFixed(value >= 1 ? 1 : 2);
  return `$${format(model.pricing.prompt)} / $${format(model.pricing.completion)}`;
}

/** The model chip inside the composer: shows the session model and opens a searchable switcher. */
export function ModelChip(props: { store: DugixStore }) {
  const [open, setOpen] = createSignal(false);
  const models = useModels(props.store);
  const current = createMemo(() => models().find((model) => model.id === props.store.state.snapshot?.settings.model));
  const onKey = (event: KeyboardEvent) => { if ((event.metaKey || event.ctrlKey) && event.key === "/") { event.preventDefault(); setOpen((value) => !value); } };
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));
  let seen = props.store.state.modelPickerRequested;
  createEffect(() => { const value = props.store.state.modelPickerRequested; if (value !== seen) { seen = value; setOpen(true); } });
  return <div class="model-chip-wrap">
    <button class="chip model-chip" aria-haspopup="dialog" aria-expanded={open()} aria-label="Choose model" title="Switch model (Ctrl or Cmd + /)" onClick={() => setOpen(!open())}>
      <span class="backend-dot" data-backend={splitModelId(current()?.id ?? "").backend} />
      <span class="chip-text">{shortModelName(current(), props.store.state.snapshot?.settings.model ? splitModelId(props.store.state.snapshot.settings.model).wire : "Choose model")}</span>
      <Show when={current()?.effort}><span class="chip-tag">{current()!.effort}</span></Show>
      <Icon name="chevron" size={12} class="chip-caret" />
    </button>
    <Show when={open()}><ModelPicker store={props.store} onClose={() => setOpen(false)} /></Show>
  </div>;
}

export function ModelPicker(props: { store: DugixStore; onClose: () => void }) {
  const [query, setQuery] = createSignal("");
  const [cursor, setCursor] = createSignal(0);
  const [busy, setBusy] = createSignal(false);
  const [refreshing, setRefreshing] = createSignal(false);
  const models = useModels(props.store);
  const currentId = () => props.store.state.snapshot?.settings.model ?? "";
  const filtered = createMemo(() => {
    const words = query().toLowerCase().split(/\s+/).filter(Boolean);
    return models().filter((model) => {
      const hay = `${model.name} ${model.id} ${backendLabel(model.backend)}`.toLowerCase();
      return words.every((word) => hay.includes(word));
    });
  });
  const groups = createMemo(() => {
    const favorites = filtered().filter((model) => model.favorite);
    const rest = new Map<string, RichModel[]>();
    for (const model of filtered()) {
      if (model.favorite) continue;
      const label = backendLabel(model.backend || "Models");
      rest.set(label, [...(rest.get(label) ?? []), model]);
    }
    const out: { label: string; models: RichModel[] }[] = [];
    if (favorites.length) out.push({ label: "Favorites", models: favorites });
    for (const [label, list] of [...rest.entries()].sort(([a], [b]) => a.localeCompare(b))) out.push({ label, models: list });
    return out;
  });
  const flat = createMemo(() => groups().flatMap((group) => group.models));
  const indexMap = createMemo(() => new Map(flat().map((model, index) => [model.id, index])));
  createEffect(() => { query(); setCursor(Math.max(0, flat().findIndex((model) => model.id === currentId()))); });
  let list!: HTMLDivElement;
  // Only keyboard moves scroll the list; scrolling under a hovering pointer makes rows jump.
  let pointer = false;
  createEffect(() => { const index = cursor(); if (pointer) { pointer = false; return; } queueMicrotask(() => list?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" })); });
  async function choose(model: RichModel) {
    if (busy()) return;
    setBusy(true);
    if (await props.store.command({ SetModel: { id: model.id } })) props.onClose();
    setBusy(false);
  }
  async function star(model: RichModel, event: MouseEvent) {
    event.stopPropagation();
    try { await props.store.consoleRequest("favorite", { id: model.id }); }
    catch (error) { props.store.showStatus(String(error)); }
  }
  async function effort(model: RichModel, value: string | null) {
    try { await props.store.consoleRequest("reasoning", { id: model.id, effort: value }); }
    catch (error) { props.store.showStatus(String(error)); }
  }
  function onKey(event: KeyboardEvent) {
    if (event.key === "Escape") { event.preventDefault(); props.onClose(); }
    else if (event.key === "ArrowDown") { event.preventDefault(); setCursor((value) => Math.max(0, Math.min(flat().length - 1, value + 1))); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setCursor((value) => Math.max(0, value - 1)); }
    else if (event.key === "Enter") { event.preventDefault(); const model = flat()[cursor()]; if (model) void choose(model); }
  }
  const focused = createMemo(() => flat()[cursor()]);
  return <>
    <button class="popover-scrim" aria-label="Close model picker" onClick={props.onClose} />
    <section class="model-picker" role="dialog" aria-label="Models" onKeyDown={onKey}>
      <div class="picker-search"><Icon name="search" size={15} /><input autofocus aria-label="Search models" placeholder="Search models, providers…" value={query()} onInput={(event) => setQuery(event.currentTarget.value)} ref={(element) => queueMicrotask(() => element.focus())} /><kbd>esc</kbd></div>
      <div class="picker-list" ref={list} role="listbox" aria-label="Available models">
        <Show when={flat().length} fallback={<p class="picker-empty">{models().length ? "No model matches." : "No models yet. Add a provider key in Settings."}</p>}>
          <For each={groups()}>{(group) => <div class="picker-group"><div class="picker-group-label">{group.label === "Favorites" ? <><Icon name="star" size={11} filled /> Favorites</> : group.label}<span>{group.models.length}</span></div>
            <For each={group.models}>{(model) => {
              const at = () => indexMap().get(model.id) ?? -1;
              return <div role="option" tabindex="-1" data-index={at()} aria-selected={model.id === currentId()} classList={{ "model-row": true, active: cursor() === at(), current: model.id === currentId() }} onMouseEnter={() => { const index = at(); if (index >= 0 && cursor() !== index) { pointer = true; setCursor(index); } }} onClick={() => void choose(model)}>
                <button class="star-button" classList={{ on: model.favorite }} aria-label={model.favorite ? `Unfavorite ${model.name}` : `Favorite ${model.name}`} onClick={(event) => void star(model, event)}><Icon name="star" size={13} filled={model.favorite} /></button>
                <span class="model-main"><strong>{shortModelName(model)}</strong><small>{splitModelId(model.id).wire}</small></span>
                <span class="model-badges">
                  <Show when={model.images}><span class="mini-badge" title="Accepts images"><Icon name="image" size={12} /></span></Show>
                  <Show when={model.efforts?.length}><span class="mini-badge" title="Reasoning model"><Icon name="brain" size={12} /></span></Show>
                  <Show when={model.context_length}><span class="mini-badge text">{formatContext(model.context_length)}</span></Show>
                  <Show when={price(model)}><span class="mini-badge text price">{price(model)}</span></Show>
                </span>
                <span class="model-check"><Show when={model.id === currentId()}><Icon name="check" size={14} /></Show></span>
              </div>;
            }}</For>
          </div>}</For>
        </Show>
      </div>
      {/* Always mounted at one height: the picker is anchored at its bottom, so a row that came and went with the hovered model would move every row under the pointer. */}
      <Show when={models().some((model) => model.efforts?.length)}><Show when={focused()?.efforts?.length ? focused() : undefined} fallback={<div class="effort-row"><span>{focused() ? `${shortModelName(focused())} has no reasoning levels` : "No model selected"}</span></div>}>{(model) => <div class="effort-row"><span>Reasoning for {shortModelName(model())}</span><div><button classList={{ selected: !model().effort }} onClick={() => void effort(model(), null)}>default</button><For each={model().efforts!.filter((value) => value !== "none")}>{(value) => <button classList={{ selected: model().effort === value }} onClick={() => void effort(model(), value)}>{value}</button>}</For><Show when={model().efforts!.includes("none")}><button classList={{ selected: model().effort === "none" }} onClick={() => void effort(model(), "none")}>off</button></Show></div></div>}</Show></Show>
      <footer class="picker-footer"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>↵</kbd> use</span><span><Icon name="star" size={11} /> pin to top</span><button class="link-button" disabled={refreshing()} onClick={() => {
        if (refreshing()) return;
        setRefreshing(true);
        void props.store.api.request("/v1/models/refresh", { method: "POST" })
          .then(() => props.store.refresh())
          .catch((error) => props.store.showStatus(error instanceof Error ? error.message : String(error)))
          .finally(() => setRefreshing(false));
      }}>{refreshing() ? "Refreshing…" : "Refresh list"}</button></footer>
    </section>
  </>;
}
