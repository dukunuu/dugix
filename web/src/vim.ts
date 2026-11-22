/** Vim keys for a textarea, honouring the terminal's `/vim on` setting:
 * insert mode types normally; Esc enters normal mode with motions
 * (h j k l w b e 0 ^ $ gg G), edits (x X dd D cc C yy p P u) and
 * insert entries (i a I A o O). Returns true when the key was consumed. */
export type VimMode = "insert" | "normal";

export interface VimState { mode: VimMode; pending: string; register: string; undo: string[] }

export function newVim(): VimState { return { mode: "insert", pending: "", register: "", undo: [] }; }

function lineStart(text: string, at: number) { return text.lastIndexOf("\n", at - 1) + 1; }
function lineEnd(text: string, at: number) { const end = text.indexOf("\n", at); return end === -1 ? text.length : end; }
const word = (ch: string | undefined) => Boolean(ch && /\w/.test(ch));

export function vimKey(vim: VimState, event: KeyboardEvent, area: HTMLTextAreaElement, setValue: (value: string) => void): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (vim.mode === "insert") {
    if (event.key === "Escape") { vim.mode = "normal"; area.selectionStart = area.selectionEnd = Math.max(lineStart(area.value, area.selectionStart), area.selectionStart - 1); return true; }
    return false;
  }
  const text = area.value;
  let at = area.selectionStart;
  const move = (to: number) => { area.selectionStart = area.selectionEnd = Math.max(0, Math.min(text.length, to)); };
  const edit = (next: string, cursor: number) => { vim.undo.push(text); if (vim.undo.length > 50) vim.undo.shift(); setValue(next); queueMicrotask(() => { area.value = next; move(Math.min(cursor, next.length)); }); };
  const key = vim.pending + event.key;
  vim.pending = "";
  switch (key) {
    case "h": case "ArrowLeft": move(Math.max(lineStart(text, at), at - 1)); return true;
    case "l": case "ArrowRight": move(Math.min(lineEnd(text, at), at + 1)); return true;
    case "j": case "ArrowDown": { const column = at - lineStart(text, at); const next = lineEnd(text, at) + 1; if (next <= text.length) move(Math.min(next + column, lineEnd(text, next))); return true; }
    case "k": case "ArrowUp": { const start = lineStart(text, at); if (start === 0) return true; const column = at - start; const previous = lineStart(text, start - 1); move(Math.min(previous + column, start - 1)); return true; }
    case "w": { while (at < text.length && word(text[at])) at++; while (at < text.length && !word(text[at])) at++; move(at); return true; }
    case "b": { at--; while (at > 0 && !word(text[at])) at--; while (at > 0 && word(text[at - 1])) at--; move(at); return true; }
    case "e": { at++; while (at < text.length && !word(text[at])) at++; while (at + 1 < text.length && word(text[at + 1])) at++; move(at); return true; }
    case "0": move(lineStart(text, at)); return true;
    case "^": { let first = lineStart(text, at); while (text[first] === " " || text[first] === "\t") first++; move(first); return true; }
    case "$": move(Math.max(lineStart(text, at), lineEnd(text, at) - 1)); return true;
    case "gg": move(0); return true;
    case "G": move(lineStart(text, text.length)); return true;
    case "g": case "d": case "c": case "y": vim.pending = key; return true;
    case "x": if (at < lineEnd(text, at)) edit(text.slice(0, at) + text.slice(at + 1), at); return true;
    case "X": if (at > lineStart(text, at)) edit(text.slice(0, at - 1) + text.slice(at), at - 1); return true;
    case "D": vim.register = text.slice(at, lineEnd(text, at)); edit(text.slice(0, at) + text.slice(lineEnd(text, at)), at); return true;
    case "C": edit(text.slice(0, at) + text.slice(lineEnd(text, at)), at); vim.mode = "insert"; return true;
    case "dd": case "cc": {
      const start = lineStart(text, at); const end = lineEnd(text, at);
      vim.register = `${text.slice(start, end)}\n`;
      if (key === "cc") { edit(text.slice(0, start) + text.slice(end), start); vim.mode = "insert"; return true; }
      const next = text.slice(0, start) + text.slice(Math.min(end + 1, text.length));
      edit(start > 0 && end === text.length ? next.replace(/\n$/, "") : next, start); return true;
    }
    case "yy": vim.register = `${text.slice(lineStart(text, at), lineEnd(text, at))}\n`; return true;
    case "p": case "P": {
      if (!vim.register) return true;
      if (vim.register.endsWith("\n")) {
        const insertAt = key === "p" ? Math.min(lineEnd(text, at) + 1, text.length) : lineStart(text, at);
        const chunk = key === "p" && insertAt === text.length && !text.endsWith("\n") ? `\n${vim.register.slice(0, -1)}` : vim.register;
        edit(text.slice(0, insertAt) + chunk + text.slice(insertAt), insertAt + (chunk.startsWith("\n") ? 1 : 0));
      } else { const insertAt = key === "p" ? at + 1 : at; edit(text.slice(0, insertAt) + vim.register + text.slice(insertAt), insertAt + vim.register.length - 1); }
      return true;
    }
    case "u": { const previous = vim.undo.pop(); if (previous !== undefined) { setValue(previous); queueMicrotask(() => { area.value = previous; move(Math.min(at, previous.length)); }); } return true; }
    case "i": vim.mode = "insert"; return true;
    case "a": vim.mode = "insert"; move(Math.min(lineEnd(text, at), at + 1)); return true;
    case "I": vim.mode = "insert"; move(lineStart(text, at)); return true;
    case "A": vim.mode = "insert"; move(lineEnd(text, at)); return true;
    case "o": { const end = lineEnd(text, at); edit(`${text.slice(0, end)}\n${text.slice(end)}`, end + 1); vim.mode = "insert"; return true; }
    case "O": { const start = lineStart(text, at); edit(`${text.slice(0, start)}\n${text.slice(start)}`, start); vim.mode = "insert"; return true; }
    case "Escape": return true;
    case "Enter": return false;
    default: return event.key.length === 1;
  }
}
