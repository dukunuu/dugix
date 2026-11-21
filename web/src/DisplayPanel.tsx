import { For, Show, createUniqueId } from "solid-js";
import "./display-panels.css";
import type {
  DisplayCalloutTone,
  DisplayCardItem,
  DisplayNode,
  DisplayPanelPart,
  DisplayPart,
  DisplayStatItem,
  DisplayTone,
} from "./types";

const MAX_DEPTH = 12;

const TONES = new Set<DisplayTone>(["normal", "muted", "accent", "success", "warning", "error"]);
const CALLOUT_TONES = new Set<DisplayCalloutTone>(["info", "tip", "warning", "danger"]);

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asOptionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function safeArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function normalizeTone(value: unknown): DisplayTone | undefined {
  if (typeof value !== "string") return undefined;
  return TONES.has(value as DisplayTone) ? (value as DisplayTone) : undefined;
}

function normalizeCalloutTone(value: unknown): DisplayCalloutTone {
  if (typeof value !== "string") return "info";
  return CALLOUT_TONES.has(value as DisplayCalloutTone) ? (value as DisplayCalloutTone) : "info";
}

export function sanitizeDisplayParts(parts: DisplayPart[] | null | undefined): DisplayPart[] | null {
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const valid: DisplayPart[] = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "markdown") {
      if (typeof part.text === "string" && part.text.trim().length > 0) {
        valid.push({ type: "markdown", text: part.text });
      }
      continue;
    }
    if (part.type === "panel" && Array.isArray(part.nodes)) {
      valid.push({
        type: "panel",
        title: typeof part.title === "string" ? part.title : "",
        nodes: part.nodes,
      });
    }
  }
  return valid.length > 0 ? valid : null;
}

export function DisplayPanel(props: { panel: DisplayPanelPart }) {
  const headingId = createUniqueId();
  const title = () => asOptionalText(props.panel.title) ?? "Panel";
  return (
    <section class="dugix-panel" aria-labelledby={headingId}>
      <header class="dugix-panel-header">
        <h3 id={headingId} class="dugix-panel-title">{title()}</h3>
        <span class="dugix-panel-tag" aria-hidden="true">PANEL</span>
      </header>
      <div class="dugix-panel-body">
        <For each={safeArray<DisplayNode>(props.panel.nodes)}>
          {(node) => <DisplayNodeView node={node} depth={0} panelTitle={title()} />}
        </For>
      </div>
    </section>
  );
}

function DisplayNodeView(props: { node: DisplayNode; depth: number; panelTitle: string }) {
  return <>{renderNode(props.node, props.depth, props.panelTitle)}</>;
}

function renderNode(node: DisplayNode, depth: number, panelTitle: string) {
  if (!node || typeof node !== "object") return null;
  switch (node.type) {
    case "text":
      return (
        <p class="dugix-node dugix-text" data-tone={normalizeTone(node.tone)}>
          {asText(node.text)}
        </p>
      );
    case "hero": {
      const badge = asOptionalText(node.badge);
      const subtitle = asOptionalText(node.subtitle);
      return (
        <header class="dugix-node dugix-hero">
          <Show when={badge}>{(value) => <span class="dugix-badge">{value()}</span>}</Show>
          <h4 class="dugix-hero-title">{asText(node.title)}</h4>
          <Show when={subtitle}>{(value) => <p class="dugix-hero-subtitle">{value()}</p>}</Show>
        </header>
      );
    }
    case "cards": {
      const cards = safeArray<DisplayCardItem>(node.items).filter(
        (item): item is DisplayCardItem => Boolean(item && typeof item === "object"),
      );
      return (
        <ul class="dugix-node dugix-cards" role="list">
          <For each={cards}>
            {(item) => {
              const badge = asOptionalText(item.badge);
              const text = asOptionalText(item.text);
              return (
                <li class="dugix-card" data-tone={normalizeTone(item.tone)}>
                  <div class="dugix-card-head">
                    <h4 class="dugix-card-title">{asText(item.title)}</h4>
                    <Show when={badge}>{(value) => <span class="dugix-badge">{value()}</span>}</Show>
                  </div>
                  <Show when={text}>{(value) => <p class="dugix-card-text">{value()}</p>}</Show>
                </li>
              );
            }}
          </For>
        </ul>
      );
    }
    case "stats": {
      const stats = safeArray<DisplayStatItem>(node.items).filter(
        (item): item is DisplayStatItem => Boolean(item && typeof item === "object"),
      );
      return (
        <dl class="dugix-node dugix-stats">
          <For each={stats}>
            {(item) => {
              const delta = asOptionalText(item.delta);
              return (
                <div class="dugix-stat" data-tone={normalizeTone(item.tone)}>
                  <dt class="dugix-stat-label">{asText(item.label)}</dt>
                  <dd class="dugix-stat-value">{asText(item.value)}</dd>
                  <Show when={delta}>{(value) => <dd class="dugix-stat-delta">{value()}</dd>}</Show>
                </div>
              );
            }}
          </For>
        </dl>
      );
    }
    case "number": {
      const delta = asOptionalText(node.delta);
      return (
        <dl class="dugix-node dugix-number" data-tone={normalizeTone(node.tone)}>
          <div class="dugix-number-inner">
            <dt class="dugix-stat-label">{asText(node.label)}</dt>
            <dd class="dugix-number-value">{asText(node.value)}</dd>
            <Show when={delta}>{(value) => <dd class="dugix-stat-delta">{value()}</dd>}</Show>
          </div>
        </dl>
      );
    }
    case "callout": {
      const title = asOptionalText(node.title);
      return (
        <div
          class="dugix-node dugix-callout"
          role="note"
          data-callout-tone={normalizeCalloutTone(node.tone)}
        >
          <Show when={title}>{(value) => <h4 class="dugix-callout-title">{value()}</h4>}</Show>
          <p class="dugix-callout-text">{asText(node.text)}</p>
        </div>
      );
    }
    case "table": {
      const columns = safeArray<unknown>(node.columns).map(asText);
      const rows = safeArray<unknown>(node.rows)
        .filter((row): row is unknown[] => Array.isArray(row))
        .map((row) => {
          const width = Math.max(columns.length, row.length);
          return Array.from({ length: width }, (_, index) => asText(row[index]));
        });
      return (
        <div
          class="dugix-node dugix-table-scroll"
          role="region"
          tabindex="0"
          aria-label={`${panelTitle} table`}
        >
          <table class="dugix-table">
            <Show when={columns.length > 0}>
              <thead>
                <tr>
                  <For each={columns}>{(column) => <th scope="col">{column}</th>}</For>
                </tr>
              </thead>
            </Show>
            <tbody>
              <For each={rows}>
                {(row) => (
                  <tr>
                    <For each={row}>{(cell) => <td>{cell}</td>}</For>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      );
    }
    case "row":
    case "grid":
    case "stack": {
      if (depth >= MAX_DEPTH) return null;
      const children = safeArray<DisplayNode>(node.items);
      return (
        <div class={`dugix-node dugix-${node.type}`}>
          <For each={children}>
            {(child) => <DisplayNodeView node={child} depth={depth + 1} panelTitle={panelTitle} />}
          </For>
        </div>
      );
    }
    default:
      return null;
  }
}
