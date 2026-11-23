/* The studio's link to the browser conversation, as the terminal does it
 * (crates/tui/src/studio.rs): what you are looking at rides along with your
 * next message, once per change, and a comment asked of Dugix becomes a chat turn
 * whose progress is reported back on its thread. Pure, so it unit-tests in Node. */

export interface LinkMessage {
  type: string;
  path?: string;
  deck_path?: string;
  slide?: string;
  blocks?: string[];
  block?: string | null;
  selection?: string | null;
  tab?: string;
  range?: string;
  thread_id?: string;
  thread?: string;
  quote?: string;
  text?: string;
}

export interface StudioFocus { kind: "deck" | "doc" | "sheet"; path: string; where: string; selected: string[] }

/** How much of a selected doc passage the context line carries, as in the terminal. */
const SELECTION_CHARS = 200;

const pathOf = (message: LinkMessage) => message.path ?? message.deck_path ?? "";

/** `…/files/decks/a.deck.json` → `decks/a.deck.json`: the path inside the space. */
export function spacePath(absolute: string): string {
  const match = absolute.replace(/\\/g, "/").match(/(?:^|\/)((?:decks|docs|sheets)\/[^/]+)$/);
  return match ? match[1] : absolute.replace(/^.*\//, "");
}

export function focusFrom(message: LinkMessage): StudioFocus | null {
  const path = pathOf(message);
  if (message.type === "Focus") return { kind: "deck", path, where: message.slide ?? "", selected: message.blocks ?? [] };
  if (message.type === "DocFocus") return { kind: "doc", path, where: message.block ?? "", selected: message.selection ? [message.selection] : [] };
  if (message.type === "SheetFocus") return { kind: "sheet", path, where: `${message.tab ?? ""}!${message.range ?? ""}`, selected: [] };
  return null;
}

export const sameFocus = (a: StudioFocus | null | undefined, b: StudioFocus | null | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The line appended to a message; `slideNumber` turns a slide id into "slide 2". */
export function focusLine(focus: StudioFocus, slideNumber?: number): string {
  if (focus.kind === "sheet") return `studio: viewing ${focus.where}`;
  if (focus.kind === "doc") {
    if (!focus.where) return "";
    const selected = focus.selected[0];
    return selected ? `studio: viewing ${focus.where}, selected ${JSON.stringify([...selected].slice(0, SELECTION_CHARS).join(""))}` : `studio: viewing ${focus.where}`;
  }
  const slide = slideNumber ?? focus.where;
  return `studio: viewing slide ${slide}, selected ${focus.selected.length ? focus.selected.join(", ") : "nothing"}`;
}

/** A comment asked of Dugix, as the chat turn the terminal would send. */
export function commentTurn(message: LinkMessage, slideNumber?: number): { thread: string; path: string; text: string } | null {
  const path = pathOf(message);
  const shown = spacePath(path);
  const thread = message.thread_id ?? message.thread ?? "";
  const flat = (value: string, limit = 80) => [...value.replace(/\n/g, " ")].slice(0, limit).join("");
  const text = message.text ?? "";
  if (message.type === "Comment") {
    const where = `slide ${slideNumber ?? message.slide}${message.block ? ` (${message.block})` : " (slide)"}`;
    return { thread, path, text: `Comment on ${shown} · ${where}: ${text}\nthread ${thread}` };
  }
  if (message.type === "DocComment") return { thread, path, text: `Comment on ${shown} · ${message.block ?? ""} "${flat(message.quote ?? "")}": ${text}\nthread ${thread}` };
  if (message.type === "SheetComment") return { thread, path, text: `Comment on ${shown} · ${message.tab ?? ""}!${message.range ?? ""} "${flat(message.quote ?? "")}": ${text}\nthread ${thread}` };
  return null;
}

/** Progress on a comment's thread, for the studio's activity pill. */
export function activity(path: string, thread: string, state: "working" | "progress" | "done" | "failed" | "stopped", detail?: string): LinkMessage & { state: string; detail?: string } {
  return { type: "Activity", path, thread_id: thread, state, ...(detail ? { detail: [...detail].slice(0, 1024).join("") } : {}) };
}
