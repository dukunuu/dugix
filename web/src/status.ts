/**
 * Lines the terminal shows in its status bar that would only be noise as popups:
 * the embeddings backend coming up and per-file indexing (one per file), and
 * confirmations the page already shows. Errors ("unauthorized", "model fetch failed")
 * still come through.
 */
export function isAmbientStatus(text: string) {
  if (/^embeddings:/i.test(text)) return /probing…|· (images|text only)\b|indexing |will retry/i.test(text);
  // Status-line chatter the browser already shows elsewhere: the model chip, the new
  // chat's greeting, the finished reply, the model list loading in the picker.
  return /^(response complete|model: \S|new chat — send a message|loading models…)/i.test(text.trim());
}

export type StatusTone = "error" | "success" | "progress" | "info";

const errorWords = /\b(fail(ed|ure)?|error|could ?n[o']t|cannot|can't|unavailable|unauthori[sz]ed|forbidden|denied|not reachable|not found|invalid|limit reached|timed out|refused|missing)\b/i;
const successWords = /(^✓|\b(done|ready|saved|created|copied|pinned|unpinned|removed|deleted|refreshed|finished|restored|added|connected|exported|enabled|disabled|switched|set)\b)/i;
const progressWords = /(…|\.\.\.)\s*$|\b(starting|loading|indexing|connecting|scoping|probing)\b/i;

/**
 * How a host status reads in a popup: its tone, and the text tidied for display.
 * The host writes terse terminal lines ("✓ research ready: x", "!cmd needs a terminal"),
 * so leading markers become the icon and the first letter is capitalised.
 */
export function classifyStatus(raw: string): { tone: StatusTone; text: string } {
  const trimmed = raw.trim();
  const marker = trimmed.match(/^([✓!✗×])\s*/);
  let text = marker ? trimmed.slice(marker[0].length) : trimmed;
  text = text.charAt(0).toUpperCase() + text.slice(1);
  let tone: StatusTone = "info";
  if (marker?.[1] === "!" || marker?.[1] === "✗" || marker?.[1] === "×" || errorWords.test(text)) tone = "error";
  else if (progressWords.test(text)) tone = "progress";
  else if (marker?.[1] === "✓" || successWords.test(text)) tone = "success";
  return { tone, text };
}
