import { expect, test } from "@playwright/test";
import { TOKEN, hostBinary, startHost, type LiveHost } from "./live-support";

/* A real model, a real host, a real browser: the model writes interactive
 * panels on its own and the browser runs them. Opt in with
 * DUGIX_REAL_OPENROUTER_KEY (never stored in the repository); it spends a
 * few cents of tokens. DUGIX_REAL_MODEL picks the model (a picker search). */

const bin = hostBinary();
const key = process.env.DUGIX_REAL_OPENROUTER_KEY;
let live: LiveHost;

test.describe("real model", () => {
  test.skip(!bin || !key, "set DUGIX_REAL_OPENROUTER_KEY (and build dugix) to run against a real model");
  test.beforeAll(async () => { live = await startHost(bin!, `openrouter_key = ${JSON.stringify(key)}\n`); });
  test.afterAll(() => live?.stop());

  test("panels a real model writes render and respond in the browser", async ({ page, isMobile }) => {
    test.skip(isMobile, "one real-model run is enough");
    test.setTimeout(300_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(live.base);
    await page.getByLabel("Host token").fill(TOKEN);
    await page.getByRole("button", { name: "Connect", exact: false }).click();
    const composer = page.getByPlaceholder("Ask Dugix anything…");
    await expect(composer).toBeVisible();

    // Pick the real model from the composer's model chip.
    await page.getByRole("button", { name: "Choose model" }).click();
    const picker = page.getByRole("dialog", { name: "Models" });
    await expect(picker.getByRole("option").first()).toBeVisible({ timeout: 60_000 });
    await picker.getByLabel("Search models").fill(process.env.DUGIX_REAL_MODEL ?? "claude haiku 4.5");
    await expect(picker.getByRole("option").first()).toBeVisible();
    await picker.getByLabel("Search models").press("Enter");
    await expect(page.getByRole("button", { name: "Choose model" })).not.toHaveText("Choose model");
    const chosen = await page.getByRole("button", { name: "Choose model" }).innerText();
    console.log(`real model: ${chosen}`);

    await composer.fill("/style interactive");
    await composer.press("Enter");
    await composer.fill("Answer right here in the chat with an interactive dugix-ui panel (a fenced dugix-ui block in your reply, not an app and no tools): a tip calculator with a bill amount input, a tip percentage I can adjust, a party-size stepper, and the per-person total. Keep the prose to one sentence.");
    await composer.press("Enter");

    const panel = page.locator(".message.assistant .lp-panel").first();
    await expect(panel).toBeVisible({ timeout: 240_000 });
    await expect(page.locator(".message.assistant:not(.draft-message) .lp-panel").first()).toBeVisible({ timeout: 240_000 });
    const real = page.locator(".message.assistant:not(.draft-message) .lp-panel").first();
    await expect(real.locator(".lp-fallback")).toHaveCount(0);
    await expect(real.locator(".lp-error")).toHaveCount(0);
    console.log(`panel title: ${await real.locator(".lp-head strong").innerText()}`);
    console.log(`panel text before: ${(await real.locator(".lp-body").innerText()).replace(/\s+/g, " ").slice(0, 400)}`);
    if (process.env.DUGIX_SHOTS) await real.screenshot({ path: `${process.env.DUGIX_SHOTS}/real-model-panel.png` });

    // Drive whatever controls the model chose, through the host's session,
    // waiting for each change to land before the next.
    const body = () => real.locator(".lp-body").innerText();
    const changes = async (action: () => Promise<void>) => { const was = await body(); await action(); await expect.poll(body, { timeout: 15_000 }).not.toBe(was); };
    const input = real.locator(".lp-field input:not([type=range]):not([type=checkbox])");
    const increase = real.getByRole("button", { name: /^Increase/ });
    let driven = 0;
    if (await input.count()) { await changes(async () => { await input.first().fill("120"); await input.first().press("Tab"); }); driven++; }
    if (await increase.count()) { await changes(() => increase.first().click()); driven++; }
    expect(driven, "the model's panel had controls to drive").toBeGreaterThan(0);
    const after = await body();
    console.log(`panel text after: ${after.replace(/\s+/g, " ").slice(0, 400)}`);
    await expect(real.locator(".lp-error")).toHaveCount(0);
    if (process.env.DUGIX_SHOTS) await real.screenshot({ path: `${process.env.DUGIX_SHOTS}/real-model-panel-after.png` });

    // The state the browser set is saved on the host: a reload brings it back.
    await page.reload();
    const restored = page.locator(".message.assistant .lp-panel").first();
    await expect(restored).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => restored.locator(".lp-body").innerText(), { timeout: 15_000 }).toBe(after);
    expect(errors).toEqual([]);
  });
});

/* Broader coverage: several panel kinds per model, each in a new chat, with a
 * generic driver that operates whatever controls the model chose.
 * DUGIX_REAL_MODELS is a comma list of picker searches. */
const kinds = [
  ["quiz", "a three-question multiple-choice quiz about the solar system that scores my answers"],
  ["chart", "monthly rainfall for London over six months, with tabs to switch between a bar chart and a line chart"],
  ["table", "a sortable, searchable table of eight programming languages with year and typing discipline, where I can select a row"],
  ["form", "a short signup form with a name input, a plan select, a newsletter toggle, a rating, and a submit button"],
  ["game", "a tiny reaction game: a canvas target I click, a score counter, and a reset button"],
] as const;

test.describe("real model, panel kinds", () => {
  test.skip(!bin || !key, "set DUGIX_REAL_OPENROUTER_KEY (and build dugix) to run against a real model");
  test.beforeAll(async () => { live = await startHost(bin!, `openrouter_key = ${JSON.stringify(key)}\n`); });
  test.afterAll(() => live?.stop());

  for (const model of (process.env.DUGIX_REAL_MODELS ?? "claude sonnet 4.5").split(",").map((value) => value.trim()).filter(Boolean)) {
    test(`${model}: quiz, chart, table, form and game panels render and respond`, async ({ page, isMobile }) => {
      test.skip(isMobile, "desktop only");
      test.setTimeout(900_000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(live.base);
      await page.getByLabel("Host token").fill(TOKEN);
      await page.getByRole("button", { name: "Connect", exact: false }).click();
      const composer = page.getByPlaceholder("Ask Dugix anything…");
      await page.getByRole("button", { name: "Choose model" }).click();
      const picker = page.getByRole("dialog", { name: "Models" });
      await expect(picker.getByRole("option").first()).toBeVisible({ timeout: 60_000 });
      await picker.getByLabel("Search models").fill(model);
      await expect(picker.getByRole("option").first()).toBeVisible();
      await picker.getByLabel("Search models").press("Enter");
      await expect(page.getByRole("button", { name: "Choose model" })).not.toHaveText("Choose model");
      const results: string[] = [];
      const only = process.env.DUGIX_REAL_KINDS?.split(",");
      for (const [kind, ask] of kinds.filter(([name]) => !only || only.includes(name))) {
        await composer.fill("/new"); await composer.press("Enter");
        await expect(page.getByText("What are we working on?")).toBeVisible();
        await composer.fill(`Answer in the chat with an interactive dugix-ui panel (no apps, no tools): ${ask}. One sentence of prose at most.`);
        await composer.press("Enter");
        const panel = page.locator(".message.assistant:not(.draft-message) .lp-panel").first();
        await expect(panel).toBeVisible({ timeout: 240_000 });
        await expect(panel.locator(".lp-error")).toHaveCount(0);
        const title = await panel.locator(".lp-head strong").innerText();
        if (process.env.DUGIX_SHOTS) await panel.screenshot({ path: `${process.env.DUGIX_SHOTS}/real-${model.replace(/\W+/g, "-")}-${kind}.png` });
        // HTML, not text: chart and canvas changes redraw SVG without new words.
        const body = () => panel.locator(".lp-body").innerHTML();
        // Try each control the panel offers until one visibly changes it.
        const tries: { name: string; run: () => Promise<void> }[] = [];
        const add = (name: string, locator: ReturnType<typeof panel.locator>, run: (first: ReturnType<typeof panel.locator>) => Promise<void>) => tries.push({ name, run: async () => { if (await locator.count()) await run(locator.first()); } });
        add("choice", panel.locator(".lp-choice button"), (target) => target.click());
        add("tab", panel.locator(".lp-tab-row button:not(.selected)"), (target) => target.click());
        add("select", panel.locator("select"), async (target) => { const options = await target.locator("option").allInnerTexts(); await target.selectOption(options[options.length - 1]); });
        add("row", panel.locator("tr.clickable"), (target) => target.click());
        add("sort", panel.locator(".lp-sort"), (target) => target.click());
        add("toggle", panel.locator("input[type=checkbox]"), (target) => target.click());
        add("input", panel.locator(".lp-field input:not([type=range]):not([type=checkbox])"), async (target) => { await target.fill("Ada"); await target.press("Tab"); });
        add("rating", panel.locator(".lp-rating button"), (target) => target.click());
        add("stepper", panel.getByRole("button", { name: /^Increase/ }), (target) => target.click());
        add("canvas", panel.locator(".lp-canvas .clickable"), (target) => target.dispatchEvent("click"));
        add("button", panel.locator(".lp-buttons button:not([title*='review'])"), (target) => target.click());
        let changed = "";
        for (const attempt of tries) {
          const was = await body();
          await attempt.run();
          const moved = await expect.poll(body, { timeout: 4_000 }).not.toBe(was).then(() => true, () => false);
          if (moved) { changed = attempt.name; break; }
        }
        await expect(panel.locator(".lp-error")).toHaveCount(0);
        results.push(`${kind}: "${title}" — ${changed || "no visible change"}`);
        expect(changed, `${kind} panel "${title}" did not respond to any control`).not.toBe("");
      }
      console.log(`${model}\n  ${results.join("\n  ")}`);
      expect(errors).toEqual([]);
    });
  }
});
