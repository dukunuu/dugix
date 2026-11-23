import { Show, createEffect, createSignal, onCleanup, onMount, untrack } from "solid-js";
import { IconButton } from "./kit";
import type { DugixStore } from "./state";
import type { LinkMessage } from "./studio-link";
import { Icon } from "./ui";

/** A request to show the studio: a file of the space, or the library when empty. */
export interface StudioRequest { deck: string; nonce: number }

const WIDTH_KEY = "dugix.studio-width";
const MIN_WIDTH = 380;
/** The width last chosen, else 60% of the window: the studio is built for 900px and up. */
function loadWidth() {
  const fallback = Math.round(Math.min(Math.max(MIN_WIDTH, window.innerWidth * 0.6), 1100));
  try { return Number(localStorage.getItem(WIDTH_KEY)) || fallback; } catch { return fallback; }
}

/**
 * The desktop studio itself, running beside the chat: the host starts
 * `dugix-studio --bridge` for the file and serves its own page here, so every
 * tool, panel and shortcut is the studio's. Collapses to a rail, resizes, closes.
 */
export function StudioPanel(props: { store: DugixStore; request: StudioRequest | undefined; onClose: () => void; onPreview: (deck: string) => void; onLink: (message: LinkMessage, reply: (message: LinkMessage) => void) => void }) {
  const [session, setSession] = createSignal<{ id: string; url: string }>();
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const [ended, setEnded] = createSignal(false);
  const [collapsed, setCollapsed] = createSignal(false);
  const [width, setWidth] = createSignal(loadWidth());
  const [dragging, setDragging] = createSignal(false);
  let generation = 0;

  async function close(id: string | undefined) {
    if (!id) return;
    try { await fetch(`${props.store.api.baseUrl}/studio/${id}/close`, { method: "POST" }); } catch { /* the host reaps idle sessions */ }
  }
  createEffect(() => {
    const request = props.request;
    const current = ++generation;
    const previous = untrack(session);
    if (!request) { void close(previous?.id); setSession(undefined); return; }
    setError(""); setEnded(false); setCollapsed(false); setLoading(true);
    void (async () => {
      try {
        const opened = await props.store.api.request<{ id: string; url: string }>("/v1/studio/open", { method: "POST", body: JSON.stringify({ path: request.deck }) });
        if (current !== generation) { void close(opened.id); return; }
        void close(previous?.id);
        setSession(opened);
      } catch (reason) { if (current === generation) setError(reason instanceof Error ? reason.message : String(reason)); }
      finally { if (current === generation) setLoading(false); }
    })();
  });
  onCleanup(() => { generation++; void close(session()?.id); });

  const onMessage = (event: MessageEvent) => {
    if (event.origin !== new URL(props.store.api.baseUrl, location.href).origin) return;
    const data = event.data as { dugixStudio?: string; session?: string; message?: LinkMessage };
    if (data?.dugixStudio === "ended") setEnded(true);
    const current = session();
    // Only the open session speaks for the conversation; an old page may still be closing.
    if (data?.dugixStudio === "link" && data.message && current && data.session === current.url) {
      const id = current.id;
      props.onLink(data.message, (reply) => void fetch(`${props.store.api.baseUrl}/studio/${id}/link`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(reply) }).catch(() => undefined));
    }
  };
  onMount(() => window.addEventListener("message", onMessage));
  onCleanup(() => window.removeEventListener("message", onMessage));

  function resize(next: number) {
    const clamped = Math.round(Math.min(Math.max(MIN_WIDTH, next), window.innerWidth * 0.78));
    setWidth(clamped);
    try { localStorage.setItem(WIDTH_KEY, String(clamped)); } catch { /* per-browser convenience */ }
  }
  function startDrag(event: PointerEvent) {
    event.preventDefault();
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);
    setDragging(true);
    const move = (moved: PointerEvent) => resize(window.innerWidth - moved.clientX);
    const stop = () => { setDragging(false); handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", stop); handle.removeEventListener("pointercancel", stop); };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
  }
  const title = () => props.request?.deck ? props.request.deck.replace(/^.*\//, "").replace(/\.(deck|doc|sheet)\.json$/, "") : "Library";
  const src = () => { const value = session(); return value ? `${props.store.api.baseUrl}${value.url}` : ""; };

  return <Show when={props.request}>
    <aside class="studio-panel" classList={{ collapsed: collapsed(), dragging: dragging() }} style={{ "--studio-width": `${width()}px` }} aria-label="Studio">
      <Show when={!collapsed()} fallback={
        <button class="studio-rail" onClick={() => setCollapsed(false)} aria-label="Expand studio"><Icon name="chevron" size={14} class="flip" /><span>Studio · {title()}</span></button>
      }>
        <div class="studio-resize" role="separator" aria-orientation="vertical" aria-label="Resize studio" aria-valuenow={width()} aria-valuemin={MIN_WIDTH} tabIndex={0}
          onPointerDown={startDrag} onDblClick={() => resize(640)}
          onKeyDown={(event) => { if (event.key === "ArrowLeft") { event.preventDefault(); resize(width() + 40); } else if (event.key === "ArrowRight") { event.preventDefault(); resize(width() - 40); } }} />
        <header class="studio-head">
          <Icon name="library" size={15} />
          <strong title={props.request?.deck || "Studio library"}>{title()}</strong>
          <span class="studio-head-spacer" />
          <Show when={src()}><a class="icon-button" href={src()} target="_blank" rel="noopener" aria-label="Open studio in a new tab" title="Open in a new tab"><Icon name="external" size={15} /></a></Show>
          <IconButton label="Collapse studio" tip="Collapse" icon="chevron" size={15} onClick={() => setCollapsed(true)} />
          <IconButton label="Close studio" tip="Close" icon="close" size={15} onClick={props.onClose} />
        </header>
        <div class="studio-body">
          <Show when={error()}>{(message) => <div class="studio-state" role="alert"><Icon name="close" size={18} /><strong>Studio couldn't open</strong><p>{message()}</p>
            <Show when={props.request?.deck}><button class="primary" onClick={() => { const deck = props.request!.deck; props.onClose(); props.onPreview(deck); }}>Open a read-only preview</button></Show></div>}</Show>
          <Show when={!error() && loading()}><div class="studio-state"><span class="spinner" /><p>Starting the studio…</p></div></Show>
          <Show when={!error() && src()}><iframe class="studio-frame" src={src()} title={`Studio — ${title()}`} allow="clipboard-read; clipboard-write; fullscreen" /></Show>
          <Show when={ended()}><div class="studio-state overlay"><strong>This studio session ended</strong><p>Your work is saved in the file.</p><button class="primary" onClick={() => { setEnded(false); const request = props.request; if (request) { setSession(undefined); generation++; void props.store.api.request<{ id: string; url: string }>("/v1/studio/open", { method: "POST", body: JSON.stringify({ path: request.deck }) }).then(setSession, (reason) => setError(String(reason))); } }}>Reopen</button></div></Show>
        </div>
      </Show>
    </aside>
  </Show>;
}
