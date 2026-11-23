import { For, Show, onCleanup } from "solid-js";
import { createStore, produce } from "solid-js/store";
import { classifyStatus, type StatusTone } from "./status";
import { Icon } from "./ui";

interface Toast { id: number; text: string; tone: StatusTone; count: number; leaving: boolean; bump: number }
interface Timer { handle: number; deadline: number; remaining: number }

/** Errors linger so they can be read; progress stays until replaced, with a ceiling. */
const lifetime: Record<StatusTone, number> = { error: 8000, success: 3200, info: 4500, progress: 8000 };
const VISIBLE = 3;
const EXIT_MS = 180;

/**
 * Status popups: one per message, repeats folded into a count, a newer progress line
 * replacing the older one, hover pausing the timer, and a short exit animation.
 */
export function createToaster() {
  const [state, setState] = createStore<{ list: Toast[] }>({ list: [] });
  const timers = new Map<number, Timer>();
  let nextId = 0;

  function arm(id: number, ms: number) {
    const existing = timers.get(id);
    if (existing) window.clearTimeout(existing.handle);
    timers.set(id, { handle: window.setTimeout(() => dismiss(id), ms), deadline: Date.now() + ms, remaining: ms });
  }
  function dismiss(id: number) {
    const timer = timers.get(id);
    if (timer) window.clearTimeout(timer.handle);
    timers.delete(id);
    const index = state.list.findIndex((toast) => toast.id === id);
    if (index < 0 || state.list[index].leaving) return;
    setState("list", index, "leaving", true);
    window.setTimeout(() => setState("list", (list) => list.filter((toast) => toast.id !== id)), EXIT_MS);
  }
  function push(raw: string, forced?: StatusTone) {
    const { tone: guessed, text } = classifyStatus(raw);
    if (!text) return;
    const tone = forced ?? guessed;
    const same = state.list.find((toast) => !toast.leaving && toast.text === text);
    if (same) {
      setState("list", (toast) => toast.id === same.id, produce((toast) => { toast.count += 1; toast.bump += 1; toast.tone = tone; }));
      arm(same.id, lifetime[tone]);
      return;
    }
    // A fresh progress line supersedes the last one; so does the result that ends it.
    for (const toast of state.list) if (toast.tone === "progress" && !toast.leaving) dismiss(toast.id);
    const id = ++nextId;
    setState("list", (list) => [...list, { id, text, tone, count: 1, leaving: false, bump: 0 }]);
    arm(id, lifetime[tone]);
    const live = state.list.filter((toast) => !toast.leaving);
    for (const old of live.slice(0, Math.max(0, live.length - VISIBLE))) dismiss(old.id);
  }
  function pause(id: number) {
    const timer = timers.get(id); if (!timer) return;
    window.clearTimeout(timer.handle);
    timer.remaining = Math.max(800, timer.deadline - Date.now());
  }
  function resume(id: number) {
    const timer = timers.get(id); if (timer) arm(id, timer.remaining);
  }
  onCleanup(() => { for (const timer of timers.values()) window.clearTimeout(timer.handle); timers.clear(); });
  return { state, push, dismiss, pause, resume };
}

export type Toaster = ReturnType<typeof createToaster>;

const icons: Record<StatusTone, "check" | "close" | "info"> = { success: "check", error: "close", info: "info", progress: "info" };

export function ToastViewport(props: { toaster: Toaster }) {
  return <div class="toasts" aria-label="Notifications">
    <For each={props.toaster.state.list}>{(toast) => <div class={`toast ${toast.tone}`} classList={{ leaving: toast.leaving }} role={toast.tone === "error" ? "alert" : "status"}
      onMouseEnter={() => props.toaster.pause(toast.id)} onMouseLeave={() => props.toaster.resume(toast.id)} onFocusIn={() => props.toaster.pause(toast.id)} onFocusOut={() => props.toaster.resume(toast.id)}>
      <span class="toast-icon" aria-hidden="true"><Show when={toast.tone === "progress"} fallback={<Icon name={icons[toast.tone]} size={13} />}><span class="spinner" /></Show></span>
      <span class="toast-text">{toast.text}</span>
      <Show when={toast.count > 1}>{/* keyed on bump so the badge pops each repeat */}<Show when={toast.bump} keyed><span class="toast-count" aria-label={`${toast.count} times`}>×{toast.count}</span></Show></Show>
      <button class="toast-close" aria-label="Dismiss" onClick={() => props.toaster.dismiss(toast.id)}><Icon name="close" size={12} /></button>
    </div>}</For>
  </div>;
}
