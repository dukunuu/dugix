import { expect, test, type Page } from "@playwright/test";
import { openScreen } from "./nav";

const shots = process.env.DUGIX_SHOTS;
async function shot(page: Page, name: string, isMobile: boolean) {
  if (shots) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${shots}/${isMobile ? "mobile" : "desktop"}-${name}.png` });
  }
}

function trackIssues(page: Page) {
  const errors: string[] = [];
  const reactivityWarnings: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "warning" && message.text().includes("computations created outside")) {
      reactivityWarnings.push(message.text());
    }
  });
  return { errors, reactivityWarnings };
}

test("light & dark theme parity on DisplayPanel and theme-color meta sync", async ({ page, isMobile }) => {
  const issues = trackIssues(page);

  await page.route("**/.well-known/dugix", (route) =>
    route.fulfill({ json: { host_id: "theme-test", product: "dugix", version: "test", api: "/v1", authentication: "bearer" } }),
  );
  await page.route("**/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/v1/events") return route.fulfill({ contentType: "text/event-stream", body: ": heartbeat\n\n" });
    if (path === "/v1/snapshot") {
      return route.fulfill({
        json: {
          active_session_id: "s1",
          active_space_id: "default",
          active_space_name: "default",
          sessions: [{ id: "s1", title: "Theme parity", slug: null, model: "test", kind: "chat", created_at: "2026-11-22T00:00:00Z" }],
          models: [],
          settings: {},
          tasks: [],
        },
      });
    }
    if (path === "/v1/spaces") return route.fulfill({ json: { spaces: [{ id: "default", name: "default" }] } });
    if (path === "/v1/sessions/s1/messages") {
      return route.fulfill({
        json: {
          messages: [
            {
              role: "assistant",
              content: "",
              display_parts: [
                {
                  type: "panel",
                  title: "Cluster Health",
                  nodes: [
                    { type: "stats", items: [{ label: "Latency", value: "14 ms", delta: "-2 ms", tone: "success" }] },
                    { type: "callout", tone: "tip", title: "All clear", text: "Light and dark tokens both apply cleanly." },
                  ],
                },
              ],
              model: "test",
              reasoning: null,
              tokens: 40,
              secs: 0.4,
              cost: 0.0001,
              phrase: null,
              persona: "Dugix",
              created_at: null,
            },
          ],
        },
      });
    }
    return route.fulfill({ json: { ok: true } });
  });

  await page.addInitScript(() => localStorage.setItem("dugix.theme", "dark"));
  await page.goto("/");
  await shot(page, "connect-dark", isMobile);
  await page.getByLabel("Host token").fill("token");
  await page.getByRole("button", { name: "Connect", exact: false }).click();

  const panel = page.locator(".dugix-panel");
  await expect(panel).toBeVisible();
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#1a1a1c");
  const darkBg = await panel.evaluate((el) => getComputedStyle(el).backgroundColor);
  const darkStatBg = await page.locator(".dugix-stat").evaluate((el) => getComputedStyle(el).backgroundColor);
  await shot(page, "panel-dark", isMobile);

  await page.getByPlaceholder("Ask Dugix anything…").fill("/theme light");
  await page.getByPlaceholder("Ask Dugix anything…").press("Escape");
  await page.getByPlaceholder("Ask Dugix anything…").press("Enter");

  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#ffffff");
  const lightBg = await panel.evaluate((el) => getComputedStyle(el).backgroundColor);
  const lightStatBg = await page.locator(".dugix-stat").evaluate((el) => getComputedStyle(el).backgroundColor);

  expect(lightBg).not.toBe(darkBg);
  expect(lightStatBg).not.toBe(darkStatBg);
  await shot(page, "panel-light", isMobile);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(issues.errors).toEqual([]);
  expect(issues.reactivityWarnings).toEqual([]);
});

test("disconnect and reconnect isolates store state cleanly", async ({ page, isMobile }) => {
  const issues = trackIssues(page);
  let hostPhase: "A" | "B" = "A";
  await page.route("**/.well-known/dugix", (route) =>
    route.fulfill({ json: { host_id: `host-${hostPhase}`, product: "dugix", version: "test", api: "/v1", authentication: "bearer" } }),
  );
  await page.route("**/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/v1/events") return route.fulfill({ contentType: "text/event-stream", body: ": heartbeat\n\n" });
    if (path === "/v1/snapshot") {
      return route.fulfill({
        json: {
          active_session_id: hostPhase === "A" ? "sess-a" : "sess-b",
          active_space_id: "default",
          active_space_name: "default",
          sessions: [{ id: hostPhase === "A" ? "sess-a" : "sess-b", title: hostPhase === "A" ? "Chat A" : "Chat B", model: "test", kind: "chat" }],
          models: [],
          settings: {},
          tasks: [],
        },
      });
    }
    if (path === "/v1/spaces") return route.fulfill({ json: { spaces: [{ id: "default", name: "default" }] } });
    if (path === "/v1/sessions/sess-a/messages") return route.fulfill({ json: { messages: [{ role: "assistant", content: "MESSAGE_FROM_HOST_A" }] } });
    if (path === "/v1/sessions/sess-b/messages") return route.fulfill({ json: { messages: [{ role: "assistant", content: "MESSAGE_FROM_HOST_B" }] } });
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto("/");
  await page.getByLabel("Host token").fill("tok-a");
  await page.getByRole("button", { name: "Connect", exact: false }).click();
  await expect(page.getByText("MESSAGE_FROM_HOST_A")).toBeVisible();

  hostPhase = "B";
  if (isMobile) await page.getByRole("button", { name: "Open sidebar" }).click();
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("menuitem", { name: "Disconnect" }).click();
  await expect(page.getByLabel("Host token")).toBeVisible();
  await page.getByLabel("Host token").fill("tok-b");
  await page.getByRole("button", { name: "Connect", exact: false }).click();

  await expect(page.getByText("MESSAGE_FROM_HOST_B")).toBeVisible();
  await expect(page.getByText("MESSAGE_FROM_HOST_A")).toHaveCount(0);
  expect(issues.errors).toEqual([]);
  expect(issues.reactivityWarnings).toEqual([]);
});

test("settings navigation guard protects unsaved settings even alongside DocumentEditor", async ({ page, isMobile }) => {
  const issues = trackIssues(page);
  await page.route("**/.well-known/dugix", (route) =>
    route.fulfill({ json: { host_id: "guard", product: "dugix", version: "test", api: "/v1", authentication: "bearer" } }),
  );
  await page.route("**/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/v1/events") return route.fulfill({ contentType: "text/event-stream", body: ": heartbeat\n\n" });
    if (path === "/v1/snapshot") {
      return route.fulfill({
        json: { active_session_id: "c1", active_space_id: "default", active_space_name: "default", sessions: [{ id: "c1", title: "Guard chat", model: "test", kind: "chat" }], models: [], settings: {}, tasks: [] },
      });
    }
    if (path === "/v1/spaces") return route.fulfill({ json: { spaces: [{ id: "default", name: "default" }] } });
    if (path === "/v1/sessions/c1/messages") return route.fulfill({ json: { messages: [] } });
    if (path === "/v1/settings") return route.fulfill({ json: { verbosity: "normal", show_stats: true, blocked_domains: [] } });
    if (path === "/v1/settings/document") return route.fulfill({ json: { content: "Base prompt", hash: "h1" } });
    if (path === "/v1/login") return route.fulfill({ json: { pending: false, user_code: null, verification_url: "", message: "", configured: [] } });
    if (path === "/v1/sync/state") return route.fulfill({ json: { device_id: "d1", device_name: "Local", peers: [] } });
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto("/");
  await page.getByLabel("Host token").fill("token");
  await page.getByRole("button", { name: "Connect", exact: false }).click();
  await openScreen(page, "Settings", isMobile);
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Answer length")).toBeVisible();
  await expect(dialog.getByLabel("Base system prompt editor")).toHaveValue("Base prompt");

  await dialog.getByLabel("Answer length").selectOption("concise");
  let confirmMessage = "";
  page.once("dialog", async (confirm) => {
    confirmMessage = confirm.message();
    await confirm.dismiss();
  });
  await page.getByRole("button", { name: "Close settings" }).click();
  expect(confirmMessage).toContain("settings");
  await expect(dialog).toBeVisible();
  expect(issues.errors).toEqual([]);
  expect(issues.reactivityWarnings).toEqual([]);
});

test("AgentsPage keeps Changes tab open across background polling", async ({ page, isMobile }) => {
  const issues = trackIssues(page);
  await page.route("**/.well-known/dugix", (route) =>
    route.fulfill({ json: { host_id: "fleet", product: "dugix", version: "test", api: "/v1", authentication: "bearer" } }),
  );
  await page.route("**/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/v1/events") return route.fulfill({ contentType: "text/event-stream", body: ": heartbeat\n\n" });
    if (path === "/v1/snapshot") return route.fulfill({ json: { active_session_id: null, active_space_id: "default", active_space_name: "default", sessions: [], models: [], settings: {}, tasks: [] } });
    if (path === "/v1/console/tree") return route.fulfill({ json: { spaces: [{ id: "default", name: "default", active: true, sessions: [] }], recent: [] } });
    if (path === "/v1/console/state") return route.fulfill({ json: { work_mode: "chat", workspace_root: "/tmp", reply_style: "auto", reply_styles: ["auto"], verbosity: "normal", training: false, incognito: false, remote_images: true, cache_lifetime: "default", cache_long_openai: false, queued: [], context_used: 0, context_limit: 100000, skill_armed: null, motion: true } });
    if (path === "/v1/console/models") return route.fulfill({ json: { models: [] } });
    if (path === "/v1/console/commands") return route.fulfill({ json: { commands: [], skills: [] } });
    if (path === "/v1/console/agents") {
      return route.fulfill({
        json: {
          kinds: ["claude"],
          default_cwd: "/tmp/repo",
          agents: [{ id: 1, name: "claude-1", session_id: "s1", title: "Fix bug", role: "implementer", home: "/tmp/repo", manual: false, state: "working", uptime_secs: 42, last_line: "editing...", branch: "fleet/fix" }],
        },
      });
    }
    if (path === "/v1/console/agents/diff") return route.fulfill({ json: { diff: "diff --git a/app.ts b/app.ts\n+const ok = true;" } });
    if (path === "/v1/console/agents/screen") return route.fulfill({ json: { unchanged: true, revision: "1", alive: true } });
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto("/");
  await page.getByLabel("Host token").fill("token");
  await page.getByRole("button", { name: "Connect", exact: false }).click();
  await openScreen(page, "Agents", isMobile);
  await expect(page.getByRole("heading", { name: "Agents", level: 1 })).toBeVisible();
  await page.getByRole("tab", { name: "Changes" }).click();
  await expect(page.getByText("+const ok = true;")).toBeVisible();
  await shot(page, "agents-changes", isMobile);

  await page.waitForTimeout(1800);
  await expect(page.getByRole("tab", { name: "Changes" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("+const ok = true;")).toBeVisible();
  expect(issues.errors).toEqual([]);
  expect(issues.reactivityWarnings).toEqual([]);
});

test("chat renders mode divider, copies code blocks, caches streamed images, and scrolls to bottom", async ({ page, context, isMobile }) => {
  const issues = trackIssues(page);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  let mediaFetches = 0;
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input).endsWith("/v1/events")) return new Response(new ReadableStream({
        start(controller) {
          Object.assign(window, { emitDugix: (event: unknown) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)) });
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
      return original(input, init);
    };
  });
  await page.route("**/.well-known/dugix", (route) =>
    route.fulfill({ json: { host_id: "chat-fixes", product: "dugix", version: "test", api: "/v1", authentication: "bearer" } }),
  );
  const longFiller = Array.from({ length: 30 }, (_, i) => `Paragraph line ${i + 1} with enough content to push the scroll container well past the fold.`).join("\n\n");
  await page.route("**/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/v1/snapshot") {
      return route.fulfill({
        json: {
          active_session_id: "c1",
          active_space_id: "space",
          active_space_name: "default",
          sessions: [{ id: "c1", title: "Long chat", model: "test", kind: "chat" }],
          models: [],
          settings: {},
          tasks: [{ id: 9, session_id: "c1", status: "streaming" }],
        },
      });
    }
    if (path === "/v1/spaces") return route.fulfill({ json: { spaces: [{ id: "space", name: "default" }] } });
    if (path === "/v1/sessions/c1/messages") {
      return route.fulfill({
        json: {
          messages: [
            { role: "mode", content: JSON.stringify({ mode: "agent", workspace: "/repo/app", text: "SUPER_SECRET_AGENT_PROMPT" }), model: null, reasoning: null, tokens: null, secs: null, cost: null, phrase: null, persona: null, created_at: null },
            { role: "assistant", content: `\`\`\`ts\nconst answer = 42;\n\`\`\`\n\n${longFiller}`, model: "test", reasoning: null, tokens: 10, secs: 0.2, cost: null, phrase: null, persona: "Dugix", created_at: null },
          ],
        },
      });
    }
    if (path === "/v1/media/blob") {
      mediaFetches++;
      return route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4uoAAAAASUVORK5CYII=", "base64") });
    }
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto("/");
  await page.getByLabel("Host token").fill("token");
  await page.getByRole("button", { name: "Connect", exact: false }).click();

  await expect(page.getByText("Agent mode · /repo/app")).toBeVisible();
  await expect(page.getByText("SUPER_SECRET_AGENT_PROMPT")).toHaveCount(0);

  await expect(page.locator("pre code")).toContainText("const answer = 42;");
  await page.getByRole("button", { name: "Copy code" }).click();
  await expect(page.locator(".code-copy")).toHaveText("Copied");
  expect((await page.evaluate(() => navigator.clipboard.readText())).trim()).toBe("const answer = 42;");

  const emit = (event: unknown) => page.evaluate((value) => (window as unknown as { emitDugix: (event: unknown) => void }).emitDugix(value), event);
  await emit({ type: "stream", payload: [9, { Token: "![chart](chart.png)\n\n" }] });
  await expect(page.getByRole("img", { name: "chart" })).toHaveAttribute("src", /^blob:/);
  await emit({ type: "stream", payload: [9, { Token: "Streaming token one. " }] });
  await emit({ type: "stream", payload: [9, { Token: "Streaming token two." }] });
  await expect(page.locator(".draft-message")).toContainText("Streaming token two.");
  expect(mediaFetches).toBe(1);

  await page.locator(".message-scroll").evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
  const scrollBtn = page.getByRole("button", { name: "Scroll to bottom" });
  await expect(scrollBtn).toBeVisible();
  await shot(page, "scroll-bottom", isMobile);
  await scrollBtn.click();
  await expect(scrollBtn).toHaveCount(0);
  expect(issues.errors).toEqual([]);
  expect(issues.reactivityWarnings).toEqual([]);
});

test("ModelPicker handles empty search safely, FolderPicker closes on Escape, and /motion off updates html", async ({ page }) => {
  const issues = trackIssues(page);
  let motion = true;
  await page.route("**/.well-known/dugix", (route) =>
    route.fulfill({ json: { host_id: "pickers", product: "dugix", version: "test", api: "/v1", authentication: "bearer" } }),
  );
  await page.route("**/v1/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/v1/events") return route.fulfill({ contentType: "text/event-stream", body: ": heartbeat\n\n" });
    if (path === "/v1/snapshot") return route.fulfill({ json: { active_session_id: "c1", active_space_id: "default", active_space_name: "default", sessions: [{ id: "c1", title: "Pickers", model: "openai:gpt-5", kind: "chat" }], models: [], settings: { model: "openai:gpt-5" }, tasks: [] } });
    if (path === "/v1/console/tree") return route.fulfill({ json: { spaces: [{ id: "default", name: "default", active: true, sessions: [{ id: "c1", title: "Pickers", slug: null, kind: "chat" }] }], recent: [] } });
    if (path === "/v1/console/state") return route.fulfill({ json: { work_mode: "chat", workspace_root: "/tmp", reply_style: "auto", reply_styles: ["auto"], verbosity: "normal", training: false, incognito: false, remote_images: true, cache_lifetime: "default", cache_long_openai: false, queued: [], context_used: 0, context_limit: 100000, skill_armed: null, motion } });
    if (path === "/v1/console/models") return route.fulfill({ json: { current: "openai:gpt-5", models: [{ id: "openai:gpt-5", name: "GPT-5", backend: "OpenAI", context_length: 200000, favorite: false }] } });
    if (path === "/v1/console/commands") return route.fulfill({ json: { commands: [{ name: "motion", desc: "toggle motion" }], skills: [] } });
    if (path === "/v1/console/dirs") return route.fulfill({ json: { path: "/tmp", parent: "/", home: "/tmp", git: false, entries: [], truncated: false } });
    if (path === "/v1/console/run") return route.fulfill({ json: { command: { SetMotion: { mode: "off" } }, frontend: true } });
    if (path === "/v1/console/pref") { motion = false; return route.fulfill({ json: { key: "motion", value: "off" } }); }
    if (path === "/v1/sessions/c1/messages") return route.fulfill({ json: { messages: [] } });
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto("/");
  await page.getByLabel("Host token").fill("token");
  await page.getByRole("button", { name: "Connect", exact: false }).click();

  await page.getByRole("button", { name: "Choose model" }).click();
  const picker = page.getByRole("dialog", { name: "Models" });
  await picker.getByLabel("Search models").fill("zzzz-no-match");
  await picker.getByLabel("Search models").press("ArrowDown");
  await picker.getByLabel("Search models").press("ArrowUp");
  await picker.getByLabel("Search models").press("Enter");
  await picker.getByLabel("Search models").press("Escape");
  await expect(picker).toHaveCount(0);

  await page.getByRole("button", { name: "Add to conversation" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Agent mode" }).click();
  const folderDialog = page.getByRole("dialog", { name: "Agent mode works in this folder" });
  await expect(folderDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(folderDialog).toHaveCount(0);

  const composer = page.getByPlaceholder("Ask Dugix anything…");
  await composer.fill("/motion off");
  await composer.press("Escape");
  await composer.press("Enter");
  await expect(page.locator("html")).toHaveClass(/no-motion/);
  await expect(page.locator(".app-shell")).toHaveClass(/no-motion/);
  expect(issues.errors).toEqual([]);
  expect(issues.reactivityWarnings).toEqual([]);
});

test("sent user messages render immediately before AI responds in existing and new chats", async ({ page, isMobile }) => {
  const issues = trackIssues(page);
  let activeSession: string | null = "c1";
  let sessions: { id: string; title: string; model: string; kind: string }[] = [
    { id: "c1", title: "Existing chat", model: "test", kind: "chat" },
  ];
  const transcripts: Record<string, { role: string; content: string }[]> = {
    c1: [
      { role: "user", content: "Earlier prompt" },
      { role: "assistant", content: "Earlier answer" },
    ],
  };
  let tasks: { id: number; session_id: string; status: string; buffer?: string }[] = [];
  let releaseNewSend!: () => void;
  const newSendGate = new Promise<void>((resolve) => { releaseNewSend = resolve; });

  await page.route("**/.well-known/dugix", (route) =>
    route.fulfill({ json: { host_id: "optimistic-send", product: "dugix", version: "test", api: "/v1", authentication: "bearer" } }),
  );
  await page.route("**/v1/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/v1/events") return route.fulfill({ contentType: "text/event-stream", body: ": heartbeat\n\n" });
    if (path === "/v1/snapshot") {
      return route.fulfill({
        json: { active_session_id: activeSession, active_space_id: "default", active_space_name: "default", sessions, models: [], settings: { model: "test" }, tasks },
      });
    }
    if (path === "/v1/spaces") return route.fulfill({ json: { spaces: [{ id: "default", name: "default" }] } });
    if (path.endsWith("/messages")) {
      const id = path.split("/")[3];
      return route.fulfill({ json: { messages: transcripts[id] ?? [] } });
    }
    if (path === "/v1/command") {
      const body = req.postDataJSON() as unknown;
      if (body && typeof body === "object" && "Send" in body) {
        const text = String((body as { Send?: { text?: unknown } }).Send?.text ?? "");
        if (activeSession === "c1") {
          transcripts.c1 = [...transcripts.c1, { role: "user", content: text }];
          tasks = [{ id: 101, session_id: "c1", status: "streaming", buffer: "" }];
          return route.fulfill({ json: { ok: true } });
        }
        await newSendGate;
        activeSession = "c2";
        sessions = [{ id: "c2", title: text, model: "test", kind: "chat" }, ...sessions];
        transcripts.c2 = [{ role: "user", content: `[now: 2026-11-22]\n${text}` }];
        tasks = [{ id: 102, session_id: "c2", status: "streaming", buffer: "" }];
        return route.fulfill({ json: { ok: true } });
      }
      if (body === "NewSession") {
        activeSession = null;
        tasks = [];
        return route.fulfill({ json: { ok: true } });
      }
    }
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto("/");
  await page.getByLabel("Host token").fill("token");
  await page.getByRole("button", { name: "Connect", exact: false }).click();
  await expect(page.getByText("Earlier answer")).toBeVisible();

  const composer = page.getByPlaceholder("Ask Dugix anything…");
  await composer.fill("Follow-up before AI replies");
  await composer.press("Enter");
  await expect(page.getByText("Follow-up before AI replies")).toBeVisible();
  await expect(page.getByText("Follow-up before AI replies")).toHaveCount(1);
  await expect(page.locator(".draft-message")).toContainText("Thinking");

  if (isMobile) await page.getByRole("button", { name: "Open sidebar" }).click();
  await page.getByRole("button", { name: "New chat" }).click();
  await expect(page.getByText("What are we working on?")).toBeVisible();
  await composer.fill("First message in brand new chat");
  await composer.press("Enter");

  // Visible immediately even while /v1/command is still in flight.
  await expect(page.getByText("First message in brand new chat")).toBeVisible();
  await expect(page.locator(".draft-message")).toContainText("Thinking");

  releaseNewSend();
  await expect(page.getByRole("heading", { name: "First message in brand new chat" })).toBeVisible();
  await expect(page.locator(".message.user").filter({ hasText: "First message in brand new chat" })).toHaveCount(1);
  expect(issues.errors).toEqual([]);
  expect(issues.reactivityWarnings).toEqual([]);
});
