import { For, Show, createEffect, createSignal, onCleanup, onMount, type JSX } from "solid-js";

/** One line-icon set (24px grid, stroke) so every screen speaks the same visual language. */
const paths: Record<string, string> = {
  chat: "M4 5h16v11H8l-4 4z",
  plus: "M12 5v14M5 12h14",
  folder: "M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z",
  folderOpen: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H7.5L5 19H5a2 2 0 0 1-2-2zM7.5 10H22l-2.5 9H5z",
  chevron: "M9 6l6 6-6 6",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-5-5",
  tools: "M14.5 6.5a4 4 0 0 0 5 5L12 19l-3 1 1-3 7.5-7.5zM4 4l6 6M3 9l3-3",
  files: "M6 3h8l5 5v13H6zM14 3v5h5",
  apps: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  library: "M5 4h4v16H5zM10 4h4v16h-4zM15 5l4 1-3 14-4-1z",
  usage: "M4 20V10M10 20V4M16 20v-7M22 20H2",
  harness: "M12 3l9 16H3zM12 10v4M12 17v.5",
  automation: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1",
  agents: "M4 5h16v12H4zM8 21h8M7.5 9.5l2 2-2 2M12 14h4",
  research: "M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM15 15l6 6M7 10h6M10 7v6",
  settings: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1V21a2 2 0 1 1-4 0v-.1A1.6 1.6 0 0 0 7 19.5l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0-1.1-2.7H3a2 2 0 1 1 0-4h.1A1.6 1.6 0 0 0 4.5 7l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 2.7-1.1V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 2.7 1.1l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0 1.1 2.7H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1.3z",
  close: "M6 6l12 12M18 6L6 18",
  menu: "M4 7h16M4 12h16M4 17h16",
  attach: "M20 11.5l-7.8 7.8a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8",
  send: "M12 19V5M6 11l6-6 6 6",
  stop: "M7 7h10v10H7z",
  star: "M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z",
  check: "M5 12.5l4.5 4.5L19 7",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  retry: "M4 12a8 8 0 0 1 14-5.3L20 9M20 4v5h-5M20 12a8 8 0 0 1-14 5.3L4 15M4 20v-5h5",
  undo: "M9 14L4 9l5-5M4 9h11a5 5 0 0 1 0 10h-3",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  edit: "M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4",
  external: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
  play: "M7 4.5v15l12-7.5z",
  brain: "M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.4 1.1 2.2h5c0-.8.4-1.6 1.1-2.2A6 6 0 0 0 12 3z",
  image: "M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15.5 9a1 1 0 1 0 0 .1",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  eyeOff: "M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a16.7 16.7 0 0 1-3.3 4.3M6.6 6.6C4 8.3 2 12 2 12s3.5 7 10 7a10.4 10.4 0 0 0 5.4-1.5",
  mask: "M3 9c3-2 6-2 9 0 3-2 6-2 9 0v2c0 4-3 6-5 6-2.5 0-3-2-4-2s-1.5 2-4 2c-2 0-5-2-5-6zM7.5 11.5h2M14.5 11.5h2",
  terminal: "M4 5h16v14H4zM7 9l3 3-3 3M12 15h5",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6L19 19M5 19l1.4-1.4M17.6 6.4L19 5",
  moon: "M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z",
  logout: "M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10",
  sparkle: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z",
  dots: "M5 12h.01M12 12h.01M19 12h.01",
  keyboard: "M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M7 14h10",
  plug: "M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4",
  queue: "M4 6h16M4 12h10M4 18h7M17 15l4 3-4 3z",
  compose: "M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6M17.6 3.4a2 2 0 0 1 2.9 2.9L12 14.8l-3.6.8.8-3.6z",
  sidebar: "M4 5h16v14H4zM9.5 5v14",
  help: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17v.5",
  info: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5.5M12 7.6v.4",
  chevronDown: "M6 9l6 6 6-6",
  arrowUp: "M12 19V5M6 11l6-6 6 6",
  arrowDown: "M12 5v14M6 13l6 6 6-6",
  refresh: "M20 4v5h-5M20 9a8 8 0 1 0 2 5.3",
  bolt: "M13 3L5 13.5h6L10 21l8-10.5h-6z",
  globe: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9z",
};

export type IconName = keyof typeof paths;

export function Icon(props: { name: IconName; size?: number; class?: string; filled?: boolean }) {
  return <svg class={`icon ${props.class ?? ""}`} width={props.size ?? 16} height={props.size ?? 16} viewBox="0 0 24 24" fill={props.filled ? "currentColor" : "none"} stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={paths[props.name]} /></svg>;
}

export function PageHeader(props: { eyebrow?: string; title: string; subtitle?: string; actions?: JSX.Element }) {
  return <header class="page-header"><div><Show when={props.eyebrow}><p class="eyebrow">{props.eyebrow}</p></Show><h1>{props.title}</h1><Show when={props.subtitle}><p class="muted">{props.subtitle}</p></Show></div><Show when={props.actions}><div class="page-actions">{props.actions}</div></Show></header>;
}

export interface TabItem<T extends string> { id: T; label: string; icon?: IconName; hint?: string }

/** Real tabs with roving focus (arrow keys, Home, End) and a sliding indicator; the parent owns which one is open. */
export function Tabs<T extends string>(props: { label: string; items: TabItem<T>[]; value: T; onChange: (value: T) => void }) {
  let list!: HTMLDivElement;
  const [indicator, setIndicator] = createSignal({ left: 0, width: 0 });
  // Fade the edge only while some tabs are scrolled out of view.
  const [overflow, setOverflow] = createSignal(false);
  const measure = () => {
    if (!list) return;
    setOverflow(list.scrollWidth - list.scrollLeft - list.clientWidth > 2);
    const active = list.querySelector<HTMLElement>(".tab.selected");
    if (!active) { setIndicator({ left: 0, width: 0 }); return; }
    setIndicator({ left: active.offsetLeft, width: active.offsetWidth });
  };
  createEffect(() => {
    props.value;
    props.items;
    queueMicrotask(measure);
  });
  let observer: ResizeObserver | undefined;
  onMount(() => {
    measure();
    observer = new ResizeObserver(measure);
    observer.observe(list);
  });
  onCleanup(() => observer?.disconnect());
  function onKey(event: KeyboardEvent) {
    const index = props.items.findIndex((item) => item.id === props.value);
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const next = event.key === "Home" ? 0 : event.key === "End" ? props.items.length - 1 : step ? (index + step + props.items.length) % props.items.length : -1;
    if (next < 0) return;
    event.preventDefault();
    props.onChange(props.items[next].id);
    queueMicrotask(() => list.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus());
  }
  return <div class="tabs" classList={{ overflowing: overflow() }} role="tablist" aria-label={props.label} ref={list} onKeyDown={onKey} onScroll={measure}>
    <For each={props.items}>{(item) => <button role="tab" aria-selected={props.value === item.id} tabIndex={props.value === item.id ? 0 : -1} classList={{ tab: true, selected: props.value === item.id }} title={item.hint} onClick={() => props.onChange(item.id)}><Show when={item.icon}><Icon name={item.icon!} size={15} /></Show><span>{item.label}</span></button>}</For>
    <span class="tab-indicator" aria-hidden="true" style={{ transform: `translateX(${indicator().left}px)`, width: `${indicator().width}px`, opacity: indicator().width > 0 ? 1 : 0 }} />
  </div>;
}

export function Empty(props: { icon: IconName; title: string; children?: JSX.Element }) {
  return <div class="empty-panel"><Icon name={props.icon} size={22} /><strong>{props.title}</strong><Show when={props.children}><p>{props.children}</p></Show></div>;
}

export function Badge(props: { children: JSX.Element; tone?: "accent" | "warn" | "danger" | "muted" }) {
  return <span class={`badge ${props.tone ?? "muted"}`}>{props.children}</span>;
}
