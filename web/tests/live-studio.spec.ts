import { expect, test, type Page } from "@playwright/test";
import { TOKEN, hostBinary, startHost, type LiveHost } from "./live-support";

/* /studio against a real host: the host runs `dugix-studio --bridge` and the
 * browser shows the desktop studio's own page in the side panel, editing the
 * same file on disk. */

const bin = hostBinary();
let live: LiveHost;

async function run(page: Page, line: string) {
  const composer = page.getByPlaceholder("Ask Dugix anything…");
  await composer.fill(line);
  await composer.press("Escape"); // close the slash menu so Enter runs the line as typed
  await composer.focus();
  await composer.press("Enter");
}

const slides = async () => ((await (await live.api("/v1/console/studio?path=decks/classic.deck.json")).json()) as { slides: unknown[] }).slides.length;

test.describe("live studio", () => {
  test.skip(!bin, "build the dugix binary (or set DUGIX_BIN) to run against a real host");
  test.beforeAll(async () => { live = await startHost(bin!); });
  test.afterAll(() => live?.stop());

  test("/studio opens the desktop studio beside the chat and edits the file", async ({ page, isMobile }) => {
    test.skip(isMobile, "one run against the real host is enough");
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(live.base);
    await page.getByLabel("Host token").fill(TOKEN);
    await page.getByRole("button", { name: "Connect", exact: false }).click();
    await expect(page.getByPlaceholder("Ask Dugix anything…")).toBeVisible();

    await run(page, "/studio decks/classic.deck.json");
    const panel = page.getByRole("complementary", { name: "Studio" });
    await expect(panel).toBeVisible();
    const studio = page.frameLocator('iframe[title^="Studio"]');
    // The studio's own page: its slide strip, tool pill and canvas.
    await expect(studio.getByRole("toolbar", { name: "Tools" })).toBeVisible({ timeout: 20_000 });
    await expect(studio.getByRole("toolbar", { name: "Tools" })).toBeVisible();
    await expect(studio.locator("#deck-title-label")).not.toHaveText("Untitled");

    // An edit in the browser lands in the file the terminal and the agent read.
    const before = await slides();
    // Below 900px the studio keeps its slide strip in a drawer, as in a narrow window.
    const width = (await page.locator('iframe[title^="Studio"]').boundingBox())!.width;
    if (width < 900) {
      await studio.locator("#toggle-left").click();
      await expect(studio.locator("#strip-pane")).toHaveClass(/open/);
      // Let the drawer finish sliding in before aiming at its buttons.
      await expect.poll(() => studio.locator("#strip-pane").evaluate((pane) => pane.getBoundingClientRect().x)).toBe(0);
    }
    await studio.getByRole("button", { name: "Add a slide" }).click();
    // As in the desktop app, a new slide starts from a layout.
    await studio.locator("#layout-options button").first().click();
    await expect.poll(slides, { timeout: 15_000 }).toBe(before + 1);

    // The chat stays usable beside it; the panel collapses to a rail and closes.
    await expect(page.getByPlaceholder("Ask Dugix anything…")).toBeVisible();
    const frameUrl = await page.locator('iframe[title^="Studio"]').getAttribute("src");
    await panel.getByRole("button", { name: "Collapse studio" }).click();
    await expect(panel.getByRole("button", { name: "Expand studio" })).toBeVisible();
    await panel.getByRole("button", { name: "Expand studio" }).click();
    await panel.getByRole("button", { name: "Close studio" }).click();
    await expect(panel).toHaveCount(0);
    await expect.poll(async () => (await fetch(frameUrl!)).status).toBe(404);
    expect(errors).toEqual([]);
  });

  test("what you look at in the studio rides along with your next message, as in the terminal", async ({ page, isMobile }) => {
    test.skip(isMobile, "one run against the real host is enough");
    await page.goto(live.base);
    await page.getByLabel("Host token").fill(TOKEN);
    await page.getByRole("button", { name: "Connect", exact: false }).click();
    // A model to talk to: the host's local stub, picked from the composer.
    await page.getByRole("button", { name: "Choose model" }).click();
    const picker = page.getByRole("dialog", { name: "Models" });
    await picker.getByLabel("Search models").fill("stub");
    await picker.getByLabel("Search models").press("Enter");
    await expect(page.getByRole("button", { name: "Choose model" })).toContainText("stub-model");
    await run(page, "/studio decks/classic.deck.json");
    const studio = page.frameLocator('iframe[title^="Studio"]');
    await expect(studio.locator("#canvas")).toContainText("A better story", { timeout: 20_000 });
    // Opened from the conversation, so the studio is linked to it.
    await expect(studio.locator("#link-status")).toHaveText(/Linked/);
    await studio.locator("#canvas").getByText("A better story").click();
    await page.waitForTimeout(700); // the studio reports focus after a short pause
    await run(page, "What do you think of this title?");
    const sent = async () => {
      const snapshot = await (await live.api("/v1/snapshot")).json() as { active_session_id: string };
      const messages = (await (await live.api(`/v1/sessions/${snapshot.active_session_id}/messages`)).json() as { messages: { role: string; content: string }[] }).messages;
      return messages.filter((message) => message.role === "user").map((message) => message.content).join("\n---\n");
    };
    await expect.poll(sent, { timeout: 15_000 }).toMatch(/What do you think of this title\?\n\nstudio: viewing slide 1, selected \S+/);
    // Told once per change: the same view adds nothing to the next message.
    await run(page, "And the colours?");
    await expect.poll(sent, { timeout: 15_000 }).toMatch(/And the colours\?$/m);
    expect((await sent()).match(/studio: viewing/g)?.length).toBe(1);
  });

  test("a studio comment sent to Dugix becomes a chat turn and its thread shows the progress", async ({ page, isMobile }) => {
    test.skip(isMobile, "one run against the real host is enough");
    await page.goto(live.base);
    await page.getByLabel("Host token").fill(TOKEN);
    await page.getByRole("button", { name: "Connect", exact: false }).click();
    await page.getByRole("button", { name: "Choose model" }).click();
    const picker = page.getByRole("dialog", { name: "Models" });
    await picker.getByLabel("Search models").fill("stub");
    await picker.getByLabel("Search models").press("Enter");
    await expect(page.getByRole("button", { name: "Choose model" })).toContainText("stub-model");
    await run(page, "/studio decks/classic.deck.json");
    const studio = page.frameLocator('iframe[title^="Studio"]');
    await expect(studio.locator("#canvas")).toContainText("A better story", { timeout: 20_000 });

    await studio.getByRole("button", { name: "Comment", exact: true }).click();
    await studio.locator("#canvas").getByText("A better story").click();
    await studio.getByLabel("Comment text").fill("Make it punchier");
    await studio.getByRole("button", { name: "Send to dugix" }).click();

    const sent = async () => {
      const snapshot = await (await live.api("/v1/snapshot")).json() as { active_session_id: string | null };
      if (!snapshot.active_session_id) return "";
      const messages = (await (await live.api(`/v1/sessions/${snapshot.active_session_id}/messages`)).json() as { messages: { role: string; content: string }[] }).messages;
      return messages.filter((message) => message.role === "user").map((message) => message.content).join("\n---\n");
    };
    await expect.poll(sent, { timeout: 15_000 }).toMatch(/Comment on decks\/classic\.deck\.json · slide 1 \([^)]*\): Make it punchier\nthread \S+/);
    // "working" while the reply streams, then back to linked once it is done.
    await expect(studio.locator("#link-status")).toHaveText(/Linked to dugix/, { timeout: 30_000 });
  });

  test("/studio alone opens the studio library", async ({ page, isMobile }) => {
    test.skip(isMobile, "one run against the real host is enough");
    await page.goto(live.base);
    await page.getByLabel("Host token").fill(TOKEN);
    await page.getByRole("button", { name: "Connect", exact: false }).click();
    await run(page, "/studio");
    const studio = page.frameLocator('iframe[title^="Studio"]');
    await expect(studio.locator("#library")).toBeVisible({ timeout: 20_000 });
    // The library lists files by title; the fixture deck is "A better story".
    await expect(studio.getByText("A better story").first()).toBeVisible();
  });
});
