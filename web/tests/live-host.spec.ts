import { expect, test } from "@playwright/test";
import { openScreen } from "./nav";
import { TOKEN, hostBinary, startHost, type LiveHost } from "./live-support";

/* End to end against a real `dugix host` (no mocked API). Runs whenever a
 * built binary exists (or DUGIX_BIN names one). */

const bin = hostBinary();
let live: LiveHost | undefined;
let base = "";

test.describe("live host", () => {
  test.skip(!bin, "build the dugix binary (or set DUGIX_BIN) to run against a real host");
  test.describe.configure({ mode: "serial" });
  test.beforeAll(async () => { live = await startHost(bin!); base = live.base; });
  test.afterAll(() => live?.stop());

  test("a real reply's panels, model picker, slash commands, harpoon and studio all work on the real host", async ({ page, isMobile }) => {
    test.skip(isMobile, "one run against the real host is enough");
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(base);
    await page.getByLabel("Host token").fill(TOKEN);
    await page.getByRole("button", { name: "Connect", exact: false }).click();

    // The local model comes from the host's real catalog; pick it from the composer.
    await page.getByRole("button", { name: "Choose model" }).click();
    const picker = page.getByRole("dialog", { name: "Models" });
    await picker.getByLabel("Search models").fill("stub");
    await expect(picker.getByRole("option")).toHaveCount(1);
    await picker.getByLabel("Search models").press("Enter");
    await expect(page.getByRole("button", { name: "Choose model" })).toContainText("stub-model");

    // A real turn: the host streams from the stub, stores the reply, and runs its panels.
    const composer = page.getByPlaceholder("Ask Dugix anything…");
    await composer.fill("Show me the panel gallery");
    await composer.press("Enter");
    await expect(page.getByText("All set.")).toBeVisible({ timeout: 20000 });
    const trip = page.getByRole("region", { name: "Trip planner" });
    await expect(trip).toBeVisible();
    for (const title of ["Rust vs Go for a CLI", "Sign up", "Team dashboard", "Release overview"]) await expect(page.getByRole("region", { name: title })).toBeVisible();
    await expect(trip.locator("output").first()).toHaveText("5");
    if (process.env.DUGIX_SHOTS) {
      for (const title of ["Rust vs Go for a CLI", "Trip planner", "Sign up", "Team dashboard", "Release overview"]) await page.getByRole("region", { name: title }).screenshot({ path: `${process.env.DUGIX_SHOTS}/live-${title.replace(/\W+/g, "-")}.png` });
    }
    await trip.getByRole("button", { name: "Increase Days" }).click();
    await expect(trip.locator("output").first()).toHaveText("6");
    await trip.getByLabel("Hiking (3 days)").check();
    await expect(trip.getByText(/Planned days/)).toBeVisible();
    const team = page.getByRole("region", { name: "Team dashboard" });
    await team.getByRole("tab", { name: "Trend" }).click();
    await expect(team.locator(".lp-chart svg")).toBeVisible();

    // State is saved under the terminal's panel key: a reload restores it.
    await page.reload();
    await expect(page.getByRole("region", { name: "Trip planner" }).locator("output").first()).toHaveText("6", { timeout: 15000 });

    // A send action puts the panel's reply in the composer for review.
    await page.getByRole("region", { name: "Trip planner" }).getByRole("button", { name: "Save plan" }).click();
    await expect(composer).toHaveValue(/Plan 6 days/);
    await composer.fill("");

    // Pin it through the terminal's own /pin-panel, then find it under Library → Apps.
    await composer.fill("/pin-panel tripper");
    await composer.press("Enter");
    await openScreen(page, "Library");
    await page.getByRole("tab", { name: "Apps" }).click();
    // Like the terminal, /pin-panel pins the newest panel on screen.
    await expect(page.getByRole("button", { name: "Unpin tripper" })).toBeVisible();
    await page.getByRole("button", { name: /tripper$/ }).first().click();
    await expect(page.locator(".pinned-panels .lp-panel")).toBeVisible();

    // Vim keys, harpoon pins and the terminal's command parser, on the real host.
    await openScreen(page, "Chat");
    await composer.fill("/harpoon pin 3");
    await composer.press("Enter");
    await expect.poll(async () => (await (await fetch(`${base}/v1/console/state`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()).harpoon[2]).not.toBeNull();
    await composer.fill("/vim off");
    await composer.press("Enter");
    await expect.poll(async () => (await (await fetch(`${base}/v1/console/state`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()).keymap).toBe("standard");
    // With vim keys off, Esc no longer switches the composer to normal mode.
    await composer.press("Escape");
    await expect(page.getByText("NORMAL", { exact: true })).toHaveCount(0);

    // "Open in studio" runs the desktop studio itself beside the page, on the real deck.
    await openScreen(page, "Library");
    await page.getByRole("tab", { name: "Documents" }).click();
    await page.getByRole("button", { name: "Open in studio" }).click();
    const studio = page.frameLocator('iframe[title^="Studio"]');
    await expect(studio.locator("#canvas")).toContainText("A better story", { timeout: 20000 });
    await page.getByRole("button", { name: "Close studio" }).click();
    expect(errors).toEqual([]);
  });
});
