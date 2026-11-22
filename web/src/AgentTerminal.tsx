import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { Show, createSignal, onCleanup, onMount } from "solid-js";
import type { DugixStore } from "./state";

interface ScreenFrame { unchanged?: boolean; revision: string; ansi?: string; rows?: number; cols?: number; cursor?: [number, number]; cursor_hidden?: boolean; alive: boolean; manual?: boolean }

function token(name: string, fallback: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

/** A fleet agent's live terminal: the host's own screen model redrawn in
 * xterm, with keystrokes, paste and resizes going straight to the agent. */
export function AgentTerminal(props: { store: DugixStore; id: number; onExit?: () => void }) {
  let host!: HTMLDivElement;
  const [scrolled, setScrolled] = createSignal(0);
  const [error, setError] = createSignal("");
  const [focused, setFocused] = createSignal(false);
  onMount(() => {
    const term = new Terminal({
      fontFamily: 'ui-monospace, SFMono-Regular, "DM Mono", Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 0,
      allowProposedApi: false,
      theme: { background: token("--sunken", "#0c0e0f"), foreground: token("--text", "#e9e8e4"), cursor: token("--accent", "#d5ff64"), selectionBackground: "#5d713055" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    let revision = "";
    let stopped = false;
    let offset = 0;
    let size = "";
    const api = props.store.api;
    const post = (route: string, body: Record<string, unknown>) => api.request(`/v1/console/agents/${route}`, { method: "POST", body: JSON.stringify({ id: props.id, ...body }) });
    function resize() {
      try { fit.fit(); } catch { return; }
      const next = `${term.rows}x${term.cols}`;
      if (next === size || term.rows < 2 || term.cols < 2) return;
      size = next;
      void post("resize", { rows: term.rows, cols: term.cols }).catch(() => undefined);
    }
    const observer = new ResizeObserver(() => resize());
    observer.observe(host);
    resize();
    // Keystrokes go out strictly in order: one request at a time, with
    // anything typed meanwhile batched into the next.
    let pending = "";
    let sending = false;
    async function flush() {
      if (sending || !pending) return;
      sending = true;
      const data = pending;
      pending = "";
      try { await post("input", { data }); }
      catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
      finally { sending = false; void flush(); }
    }
    term.onData((data) => {
      if (offset) { offset = 0; setScrolled(0); }
      pending += data;
      void flush();
    });
    term.attachCustomWheelEventHandler((event) => {
      offset = Math.max(0, offset + (event.deltaY < 0 ? 3 : -3));
      setScrolled(offset);
      void post("scroll", { rows: offset }).catch(() => undefined);
      return false;
    });
    term.textarea?.addEventListener("focus", () => setFocused(true));
    term.textarea?.addEventListener("blur", () => setFocused(false));
    async function poll() {
      while (!stopped) {
        if (!document.hidden) {
          try {
            const frame = await api.request<ScreenFrame>(`/v1/console/agents/screen?${new URLSearchParams({ id: String(props.id), since: revision })}`);
            if (stopped) break;
            if (!frame.unchanged && frame.ansi !== undefined) {
              revision = frame.revision;
              const [row, col] = frame.cursor ?? [0, 0];
              term.write(`\x1b[H\x1b[2J${frame.ansi}\x1b[${row + 1};${col + 1}H${frame.cursor_hidden ? "\x1b[?25l" : "\x1b[?25h"}`);
            }
            setError("");
            if (!frame.alive) props.onExit?.();
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
          }
        }
        await new Promise((done) => setTimeout(done, focused() ? 120 : 300));
      }
    }
    void poll();
    onCleanup(() => { stopped = true; observer.disconnect(); if (offset) void post("scroll", { rows: 0 }).catch(() => undefined); term.dispose(); });
  });
  return <div class="agent-terminal" classList={{ focused: focused() }}>
    <div class="agent-terminal-host" ref={host} aria-label="Agent terminal" />
    <Show when={scrolled()}><div class="terminal-note">Scrolled back {scrolled()} lines — type or scroll down to return</div></Show>
    <Show when={error()}><div class="terminal-note error">{error()}</div></Show>
  </div>;
}
