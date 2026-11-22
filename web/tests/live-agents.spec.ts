import { expect, test } from "@playwright/test";
import { TOKEN, hostBinary, startHost, type LiveHost } from "./live-support";

/* The fleet board against a real host: pick a folder on the host machine,
 * open a shell there, and use its live terminal from the browser. */

const bin = hostBinary();
let live: LiveHost;

test.describe("live fleet", () => {
  test.skip(!bin, "build the dugix binary (or set DUGIX_BIN) to run against a real host");
  test.beforeAll(async () => { live = await startHost(bin!); });
  test.afterAll(() => live?.stop());

  test("a shell started in a picked host folder runs in a live terminal", async ({ page, isMobile }) => {
    test.skip(isMobile, "one run against the real host is enough");
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(live.base);
    await page.getByLabel("Host token").fill(TOKEN);
    await page.getByRole("button", { name: "Connect", exact: false }).click();
    await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Agents" }).click();
    await expect(page.getByRole("heading", { name: "Fleet" })).toBeVisible();

    await page.getByRole("button", { name: "Shell" }).click();
    const dialog = page.getByRole("dialog", { name: "Open a shell" });
    await dialog.getByRole("button", { name: "Browse" }).click();
    const picker = page.getByRole("dialog", { name: "Folder" });
    await picker.getByLabel("Folder path").fill(live.home);
    await picker.getByRole("button", { name: "Go", exact: true }).click();
    await picker.getByRole("option", { name: "work" }).click();
    await expect(picker.locator(".folder-foot code")).toHaveText(/\/work$/);
    await picker.getByRole("button", { name: "Use this folder" }).click();
    await expect(dialog.getByRole("textbox").first()).toHaveValue(/\/work$/);
    await dialog.getByRole("button", { name: "Open shell" }).click();

    const terminal = page.getByLabel("Agent terminal");
    await expect(terminal).toBeVisible();
    await terminal.click();
    await page.keyboard.type("echo hello-from-browser && pwd");
    await page.keyboard.press("Enter");
    await expect(terminal.locator(".xterm-rows")).toContainText("hello-from-browser", { timeout: 15_000 });
    await expect(terminal.locator(".xterm-rows")).toContainText("/work", { timeout: 15_000 });
    if (process.env.DUGIX_SHOTS) await page.screenshot({ path: `${process.env.DUGIX_SHOTS}/agents-terminal.png` });
    await page.getByRole("button", { name: "Stop" }).click();
    await expect.poll(async () => JSON.stringify(await (await live.api("/v1/console/agents")).json()), { timeout: 15_000 }).toMatch(/exited|"agents":\[\]/);
    expect(errors).toEqual([]);
  });
});
