import { expect, test } from "@playwright/test";
import { activity, commentTurn, focusFrom, focusLine, sameFocus, spacePath } from "../src/studio-link";

test("studio focus becomes the terminal's context line", () => {
  const deck = focusFrom({ type: "Focus", path: "/home/me/.dugix/spaces/default/files/decks/launch.deck.json", slide: "s2", blocks: ["b3"] })!;
  expect(focusLine(deck, 2)).toBe("studio: viewing slide 2, selected b3");
  expect(focusLine({ ...deck, selected: [] }, 1)).toBe("studio: viewing slide 1, selected nothing");
  const doc = focusFrom({ type: "DocFocus", path: "/x/files/docs/plan.doc.json", block: "b2", selection: "docs canvas" })!;
  expect(focusLine(doc)).toBe('studio: viewing b2, selected "docs canvas"');
  expect(focusLine({ ...doc, where: "" })).toBe("");
  expect(focusLine(focusFrom({ type: "SheetFocus", path: "/x/files/sheets/q3.sheet.json", tab: "Sheet1", range: "B4" })!)).toBe("studio: viewing Sheet1!B4");
  expect(sameFocus(deck, { ...deck })).toBe(true);
  expect(sameFocus(deck, { ...deck, selected: ["b4"] })).toBe(false);
  expect(focusFrom({ type: "Hello", path: "/x" })).toBeNull();
});

test("a comment asked of Dugix becomes a chat turn with activity on its thread", () => {
  expect(spacePath("/Users/me/Library/Application Support/dugix/spaces/default/files/decks/launch.deck.json")).toBe("decks/launch.deck.json");
  const turn = commentTurn({ type: "Comment", path: "/x/files/decks/launch.deck.json", thread_id: "t1", slide: "s2", block: "b3", text: "Tighten this" }, 2)!;
  expect(turn).toEqual({ thread: "t1", path: "/x/files/decks/launch.deck.json", text: "Comment on decks/launch.deck.json · slide 2 (b3): Tighten this\nthread t1" });
  expect(commentTurn({ type: "DocComment", path: "/x/files/docs/plan.doc.json", thread_id: "t2", block: "b1", quote: "first\nline", text: "Clearer?" })!.text).toBe('Comment on docs/plan.doc.json · b1 "first line": Clearer?\nthread t2');
  expect(commentTurn({ type: "SheetComment", path: "/x/files/sheets/q3.sheet.json", thread: "t3", tab: "Sheet1", range: "B4", quote: "120", text: "Why?" })!.text).toBe('Comment on sheets/q3.sheet.json · Sheet1!B4 "120": Why?\nthread t3');
  expect(commentTurn({ type: "Focus", path: "/x" })).toBeNull();
  expect(activity("/x/d.deck.json", "t1", "done", "answered in chat")).toEqual({ type: "Activity", path: "/x/d.deck.json", thread_id: "t1", state: "done", detail: "answered in chat" });
});
