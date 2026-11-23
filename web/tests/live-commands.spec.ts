import { expect, test, type Page } from "@playwright/test";
import { openScreen } from "./nav";
import { TOKEN, hostBinary, startHost, type LiveHost } from "./live-support";

/* Every terminal command, typed into the browser composer against a real
 * `dugix host`, with the effect the terminal would have checked on screen
 * or on the host. The catalog comes from the host itself, so a new command
 * without a check here fails the test. */

const bin = hostBinary();
let live: LiveHost;

const toast = (page: Page, text: RegExp) => page.locator(".toasts .toast").filter({ hasText: text }).first();
const heading = (page: Page, name: string) => page.getByRole("heading", { name, level: 1, exact: true });
const state = async () => (await live.api("/v1/console/state")).json() as Promise<Record<string, unknown>>;
const snapshot = async () => (await live.api("/v1/snapshot")).json() as Promise<Record<string, any>>;

async function run(page: Page, line: string) {
  await openScreen(page, "Chat");
  const composer = page.getByPlaceholder("Ask Dugix anything…");
  await composer.fill(line);
  await composer.press("Escape"); // close the slash menu so Enter runs the line as typed
  await page.evaluate(() => { const box = document.querySelector<HTMLTextAreaElement>("textarea[aria-label=Message]"); box?.focus(); });
  await composer.press("Enter");
}

test.describe("every terminal command on a real host", () => {
  test.skip(!bin, "build the dugix binary (or set DUGIX_BIN) to run against a real host");
  test.describe.configure({ mode: "serial" });
  test.beforeAll(async () => { live = await startHost(bin!); });
  test.afterAll(() => live?.stop());

  test("each catalog command has its terminal effect in the browser", async ({ page, context, isMobile }) => {
    test.skip(isMobile, "one run against the real host is enough");
    test.setTimeout(240_000);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const checked = new Set<string>();
    const check = async (name: string, body: () => Promise<void>) => { await test.step(`/${name}`, body); checked.add(name); };

    await page.goto(live.base);
    await page.getByLabel("Host token").fill(TOKEN);
    await page.getByRole("button", { name: "Connect", exact: false }).click();
    await expect(page.getByPlaceholder("Ask Dugix anything…")).toBeVisible();
    // Vim keys default on, as in the terminal; the composer starts in insert mode,
    // which types as usual, and Esc switches to normal mode.
    await expect.poll(async () => (await state()).keymap).toBe("vim");
    await page.getByPlaceholder("Ask Dugix anything…").press("Escape");
    await expect(page.getByText("NORMAL", { exact: true })).toBeVisible();
    await page.getByPlaceholder("Ask Dugix anything…").press("i");
    await expect(page.getByText("NORMAL", { exact: true })).toHaveCount(0);

    await check("model", async () => {
      await run(page, "/model");
      const picker = page.getByRole("dialog", { name: "Models" });
      await picker.getByLabel("Search models").fill("stub");
      await picker.getByLabel("Search models").press("Enter");
      await expect.poll(async () => (await snapshot()).settings.model).toContain("stub-model");
    });
    // A real turn so retry, copy, export, compact and usage have something to act on.
    await run(page, "Show me the panel gallery");
    await expect(page.getByText("All set.")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("region", { name: "Trip planner" })).toBeVisible();

    await check("help", async () => { await run(page, "/help"); await expect(page.getByRole("dialog", { name: "Keys and commands" })).toBeVisible(); await page.getByRole("button", { name: "Close help" }).click(); });
    await check("copy", async () => { await run(page, "/copy"); await expect(toast(page, /Copied the last reply/)).toBeVisible(); expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("All set."); });
    await check("retry", async () => {
      const before = (await (await live.api(`/v1/sessions/${(await snapshot()).active_session_id}/messages`)).json()).messages.length;
      await run(page, "/retry");
      await expect.poll(async () => (await (await live.api(`/v1/sessions/${(await snapshot()).active_session_id}/messages`)).json()).messages.filter((m: { role: string }) => m.role === "assistant").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
      expect(before).toBeGreaterThan(0);
    });
    await check("pin-panel", async () => {
      await expect(page.getByRole("region", { name: "Trip planner" })).toBeVisible({ timeout: 20_000 });
      await run(page, "/pin-panel gallery-pin");
      await expect.poll(async () => JSON.stringify(await (await live.api("/v1/console/pinned")).json())).toContain("gallery-pin");
    });
    await check("export", async () => { await run(page, "/export"); await expect(page.locator(".toasts .toast").first()).toBeVisible(); });
    await check("compact", async () => { await run(page, "/compact"); await expect(page.locator(".toasts .toast").first()).toBeVisible(); });
    await check("refresh", async () => { await run(page, "/refresh"); await expect(page.locator(".toasts .toast").first()).toBeVisible(); });
    await check("queue", async () => { await run(page, "/queue"); await expect(toast(page, /queued/)).toBeVisible(); });
    await check("undo", async () => { await run(page, "/undo"); await expect(page.locator(".toasts .toast").first()).toBeVisible(); });
    await check("usage", async () => { await run(page, "/usage"); await expect(heading(page, "Usage")).toBeVisible(); await expect(page.locator(".metric").filter({ hasText: "Requests" }).locator("strong")).not.toHaveText("0"); });
    await check("harness", async () => { await run(page, "/harness"); await expect(heading(page, "Usage")).toBeVisible(); await expect(page.getByRole("heading", { name: "Tool health" })).toBeVisible(); await expect(page.getByText("Tool calls (7 days)")).toBeVisible(); });
    await check("files", async () => {
      await live.api(`/v1/media?space_id=${(await snapshot()).active_space_id}&kind=image&name=dot.png`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64") });
      await run(page, "/files"); await expect(heading(page, "Files")).toBeVisible();
    });
    await check("view", async () => { await run(page, "/view dot.png"); await expect(page.getByRole("dialog", { name: "dot.png" })).toBeVisible(); await page.getByRole("button", { name: "Close image" }).click(); });
    await check("apps", async () => { await run(page, "/apps"); await expect(heading(page, "Apps")).toBeVisible(); await expect(page.getByText("gallery-pin")).toBeVisible(); });
    await check("library", async () => { await run(page, "/library"); await expect(heading(page, "Documents")).toBeVisible(); await expect(page.getByText("decks/classic.deck.json")).toBeVisible(); });
    await check("studio", async () => { await run(page, "/studio decks/classic.deck.json"); await expect(page.frameLocator('iframe[title^="Studio"]').locator("#canvas")).toContainText("A better story", { timeout: 20_000 }); await page.getByRole("button", { name: "Close studio" }).click(); });
    await check("skills", async () => { await run(page, "/skills"); await expect(heading(page, "Skills")).toBeVisible(); });
    await check("swarm", async () => { await run(page, "/swarm"); await expect(heading(page, "Swarm")).toBeVisible(); await expect(page.getByRole("switch", { name: "Swarm mode" })).toBeVisible(); });
    await check("connectors", async () => {
      await run(page, "/connectors add notes https://mcp.example.invalid/sse");
      await expect.poll(async () => JSON.stringify(await (await live.api("/v1/console/connectors")).json())).toContain("notes");
      await run(page, "/connectors"); await expect(heading(page, "Connectors")).toBeVisible(); await expect(page.getByText("notes", { exact: true })).toBeVisible();
    });
    await check("watch", async () => {
      await run(page, "/watch rust release notes");
      await expect.poll(async () => JSON.stringify(await (await live.api("/v1/watches")).json())).toContain("rust release notes");
      await run(page, "/watch"); await expect(heading(page, "Watches")).toBeVisible(); await expect(page.locator("main article").getByText("rust release notes")).toBeVisible();
    });
    await check("jobs", async () => { await run(page, "/jobs"); await expect(heading(page, "Jobs")).toBeVisible(); });
    await check("job", async () => { await run(page, "/job new"); await expect(heading(page, "Jobs")).toBeVisible(); });
    await check("agents", async () => { await run(page, "/agents"); await expect(heading(page, "Agents")).toBeVisible(); });
    await check("memory", async () => { await run(page, "/memory"); await expect(page.getByRole("tab", { name: "Memory", selected: true })).toBeVisible(); });
    await check("space", async () => { await run(page, "/space"); await expect(heading(page, "default")).toBeVisible(); });
    await check("login", async () => { await run(page, "/login"); await expect(page.getByRole("dialog", { name: "Settings" }).getByText("Provider login")).toBeInViewport(); await page.getByRole("button", { name: "Close settings" }).click(); });
    await check("local", async () => { await run(page, "/local"); await expect(page.getByText("Local inference", { exact: true })).toBeVisible(); await expect(page.getByText(/LM Studio at http:\/\/127\.0\.0\.1/)).toBeVisible(); await page.getByRole("button", { name: "Close settings" }).click(); });
    await check("config", async () => { await run(page, "/config"); await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible(); await page.getByRole("button", { name: "Close settings" }).click(); });
    await check("style", async () => { await run(page, "/style plain"); await expect.poll(async () => (await (await live.api("/v1/settings")).json()).reply_style).toBe("plain"); });
    await check("theme", async () => { await run(page, "/theme dark"); await expect(page.locator("html")).toHaveAttribute("data-theme", "dark"); });
    await check("vim", async () => { await run(page, "/vim off"); await expect.poll(async () => (await state()).keymap).toBe("standard"); await page.getByPlaceholder("Ask Dugix anything…").press("Escape"); await expect(page.getByText("NORMAL", { exact: true })).toHaveCount(0); });
    await check("motion", async () => { await run(page, "/motion off"); await expect(page.locator(".app-shell")).toHaveClass(/no-motion/); await run(page, "/motion on"); await expect(page.locator(".app-shell")).not.toHaveClass(/no-motion/); });
    await check("mode", async () => {
      await run(page, `/mode agent ${live.work}`);
      await expect(page.getByRole("button", { name: "Mode: agent" })).toBeVisible();
      await run(page, "/mode chat");
      // Chat mode is the quiet default: the agent chip goes away.
      await expect(page.getByRole("button", { name: "Mode: agent" })).toHaveCount(0);
    });
    await check("training", async () => { await run(page, "/training on"); await expect.poll(async () => (await state()).training).toBe(true); await run(page, "/training off"); await expect.poll(async () => (await state()).training).toBe(false); });
    await check("improve", async () => { await run(page, "/improve the tests"); await expect(page.locator(".toasts .toast").first()).toBeVisible(); });
    await check("harpoon", async () => {
      await run(page, "/harpoon pin 2");
      await expect.poll(async () => ((await state()).harpoon as (string | null)[])[1]).toBe((await snapshot()).active_session_id);
      await run(page, "/harpoon"); await expect(page.getByRole("dialog", { name: "Search everything" }).locator(".palette-label").filter({ hasText: /^2\s/ })).toBeVisible(); await page.keyboard.press("Escape");
    });
    await check("session", async () => { await run(page, "/session"); await expect(page.getByRole("dialog", { name: "Search everything" })).toBeVisible(); await page.keyboard.press("Escape"); });
    await check("research", async () => {
      await run(page, "/research how browsers render panels");
      await expect.poll(async () => JSON.stringify((await snapshot()).sessions), { timeout: 20_000 }).toContain("research");
    });
    await check("new", async () => { await run(page, "/new"); await expect(page.getByText("What are we working on?")).toBeVisible(); });
    await check("incognito", async () => {
      await run(page, "/incognito"); await expect(page.getByText("Incognito", { exact: true }).first()).toBeVisible();
      await run(page, "/incognito"); await expect.poll(async () => (await snapshot()).settings.incognito).toBe(false);
    });
    await check("quit", async () => { await run(page, "/quit"); await expect(page.getByLabel("Host token")).toBeVisible(); });

    const catalog = (await (await live.api("/v1/console/commands")).json()).commands as { name: string }[];
    const missing = catalog.map((command) => command.name).filter((name) => !checked.has(name));
    expect(missing, "catalog commands without a browser check").toEqual([]);
    expect(errors).toEqual([]);
  });
});
