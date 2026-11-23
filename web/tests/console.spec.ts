import { expect, test, type Page, type Route } from "@playwright/test";
import { openScreen } from "./nav";

type Call = { method: string; path: string; body: unknown };

/** A host with the `/v1/console/*` surface, so the newer screens light up. */
async function mockHost(page: Page) {
  const calls: Call[] = [];
  let active = "default";
  let model = "openrouter:anthropic/claude-sonnet-4";
  const favorites = new Set<string>(["openrouter:anthropic/claude-sonnet-4"]);
  const spaces = [{ id: "default", name: "default" }, { id: "work", name: "work" }];
  const sessions: Record<string, { id: string; title: string; slug: null; kind: string; created_at: string }[]> = {
    default: [{ id: "chat", title: "Planning notes", slug: null, kind: "chat", created_at: new Date().toISOString() }],
    work: [{ id: "w1", title: "Quarterly report", slug: null, kind: "research", created_at: new Date().toISOString() }],
  };
  let approval: unknown = null;
  let keymap = "standard";
  let motion = true;
  let count = 0;
  const panelView = (extra: Record<string, unknown> = {}) => ({ title: "Counter", nodes: [{ type: "text", i: 0, text: `Count: ${count}`, tone: "normal" }, { type: "buttons", i: 1, items: [{ label: "Add", primary: true, sends: false, answers: false }, { label: "Ask Dugix", primary: false, sends: true, answers: false }] }, { type: "chart", i: 2, kind: "bar", labels: ["a", "b"], series: [{ name: "Sales", tone: "accent", values: [3, 5] }] }], timers: false, animating: false, keys: false, data: false, needs_load: false, data_hint: null, pending_url: null, static: false, error: "", accent: "accent2", revision: count, ...extra });
  const models = () => [
    { id: "openrouter:anthropic/claude-sonnet-4", name: "Anthropic: Claude Sonnet 4", backend: "OpenRouter", context_length: 200000, favorite: favorites.has("openrouter:anthropic/claude-sonnet-4"), images: true, efforts: ["low", "high"], effort: null, pricing: { prompt: 3, completion: 15 } },
    { id: "openai:gpt-5", name: "GPT-5", backend: "OpenAI", context_length: 400000, favorite: favorites.has("openai:gpt-5"), images: true, efforts: ["minimal", "low", "medium", "high"], effort: "high", pricing: null },
    { id: "mistral:mistral-large", name: "Mistral Large", backend: "Mistral", context_length: 128000, favorite: favorites.has("mistral:mistral-large"), images: false, efforts: [], effort: null, pricing: null },
  ];
  await page.route("**/.well-known/dugix", (route) => route.fulfill({ json: { host_id: "console", product: "dugix", version: "test", api: "/v1", authentication: "bearer" } }));
  await page.route("**/v1/**", (route: Route) => handle(route).catch((error) => { console.log(`MOCKERROR ${error}`); return route.fulfill({ status: 500, json: { error: { message: String(error) } } }); }));
  const handle = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const body = request.method() === "GET" ? null : request.postDataJSON?.() ?? null;
    calls.push({ method: request.method(), path, body });
    if (process.env.DUGIX_TRACE) console.log(`REQ ${request.method()} ${path}`);
    const json = (value: unknown) => route.fulfill({ json: value });
    if (path === "/v1/events") return route.fulfill({ contentType: "text/event-stream", body: ": heartbeat\n\n" });
    if (path === "/v1/snapshot") return json({ active_session_id: active === "default" ? "chat" : "w1", active_space_id: active, active_space_name: active, sessions: sessions[active], models: models().map(({ id, name, context_length, favorite }) => ({ id, name, context_length, favorite })), settings: { model, incognito: false }, tasks: approval ? [{ id: 3, session_id: "chat", session_title: "Planning notes", status: "tool", buffer_chars: 0 }] : [], queued: [] });
    if (path === "/v1/console/tree") return json({ active_space_id: active, spaces: spaces.map((space) => ({ ...space, active: space.id === active, sessions: sessions[space.id] ?? [] })) });
    if (path === "/v1/console/state") return json({ work_mode: "chat", workspace_root: "/tmp/project", reply_style: "auto", reply_styles: ["interactive", "auto", "rich", "plain"], verbosity: "normal", training: false, incognito: false, remote_images: true, cache_lifetime: "extended", cache_long_openai: false, queued: [], context_used: 30000, context_limit: 200000, skill_armed: null, local: null, approval, keymap, motion });
    if (path === "/v1/console/models") return json({ current: model, models: models() });
    if (path === "/v1/console/favorite") { const id = (body as { id: string }).id; if (favorites.has(id)) favorites.delete(id); else favorites.add(id); return json({ favorite: favorites.has(id) }); }
    if (path === "/v1/console/reasoning") return json({ effort: (body as { effort: string | null }).effort });
    if (path === "/v1/console/commands") return json({ commands: [{ name: "usage", desc: "token/cache/cost analytics by backend and model", aliases: [] }, { name: "jobs", desc: "agent and research jobs", aliases: [] }, { name: "new", desc: "start new chat", aliases: [] }], skills: [{ name: "pdf", desc: "work with PDFs" }] });
    if (path === "/v1/console/run") { const line = (body as { line: string }).line; if (line.startsWith("/vim")) return json({ command: { SetKeymap: { mode: line.slice(5).trim() } }, frontend: true }); return json(line.startsWith("/usage") ? { command: "OpenUsage", frontend: true } : { command: "NewSession", frontend: false }); }
    if (path === "/v1/console/jobs") return json({ root: "/tmp/project", jobs: [{ id: "j1", space_id: "default", session_id: "", owned: true, enabled: true, last_run_at: null, spec: { kind: "agent", topic: null, name: "Nightly deps", prompt: "Bump dependencies", root: "/tmp/project", mode: "agent", trigger_kind: "interval", interval_minutes: 1440, run_at: null, stop_command: null, max_iters: 5, max_cost_usd: 1, max_wall_minutes: 30, notify: "always" }, runs: [] }] });
    if (path === "/v1/usage") return json({ range: url.searchParams.get("range"), totals: { requests: 12, prompt_tokens: 120000, completion_tokens: 8000, cache_read_tokens: 60000, cache_creation_tokens: 0, rated_prompt_tokens: 120000, rated_cache_read_tokens: 60000, cost: 0.42 }, by_backend: [{ backend: "OpenRouter", requests: 12, prompt_tokens: 120000, completion_tokens: 8000, cache_read_tokens: 60000, cost: 0.42 }], by_model: [{ model: "anthropic/claude-sonnet-4", requests: 12, prompt_tokens: 120000, completion_tokens: 8000, cache_read_tokens: 60000, cost: 0.42 }], recent: [] });
    if (path === "/v1/spaces" && request.method() === "POST") { const name = url.searchParams.get("name") ?? ""; spaces.push({ id: name, name }); sessions[name] = []; return json({ ok: true }); }
    if (path === "/v1/command") {
      const command = body as Record<string, { name?: string; id?: string }>;
      if (command.SwitchSpace) active = spaces.find((space) => space.name === command.SwitchSpace.name)?.id ?? active;
      if (command.SetModel) model = command.SetModel.id!;
      if ((command as { Approve?: unknown }).Approve) approval = null;
      return json({ ok: true });
    }
    if (path === "/v1/console/panel") {
      const op = (body as { op: string; item?: number }).op;
      if (op === "close") return json({ closed: true });
      if (op === "pin") return json({ pinned: { id: "p", name: "counter" } });
      if (op === "button" && (body as { item: number }).item === 0) count += 1;
      if (op === "button" && (body as { item: number }).item === 1) return json(panelView({ message: "Tell me more about the count", answer: false }));
      return json(panelView());
    }
    if (path === "/v1/console/pref") { const pref = body as { key: string; value: string }; if (pref.key === "keymap") keymap = pref.value === "on" || pref.value === "vim" ? "vim" : "standard"; else motion = pref.value === "on"; return json(pref); }
    if (path === "/v1/console/pinned") return json({ pinned: [] });
    if (path === "/v1/console/library") return json({ entries: [{ kind: "deck", path: "decks/launch.deck.json", title: "Launch review", modified: new Date().toISOString(), count: 2, design: null }] });
    if (path === "/v1/console/studio") return json({ kind: "deck", path: "decks/launch.deck.json", title: "Launch review", slides: [{ id: "s1", name: "Intro" }, { id: "s2", name: "Plan" }], formats: ["pdf", "pptx"] });
    if (path === "/v1/console/studio/slide") return json({ data_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=" });
    if (path === "/v1/console/studio/export") return json({ file_name: "launch.pdf", warnings: [], data: "JVBERi0=" });
    if (path.endsWith("/messages")) return json({ messages: [{ role: "user", content: "hello", model: null, reasoning: null, tokens: null, secs: null, cost: null, phrase: null, persona: null, created_at: null }, { role: "assistant", content: "Here is a counter:\n\n```dugix-ui\nroot = Panel(\"Counter\", [])\n```\n\nHi! How can I help?", model: "claude-sonnet-4", reasoning: null, tokens: 12, secs: 1.2, cost: 0.0004, phrase: null, persona: null, created_at: null }] });
    if (path === "/v1/settings") return json({ verbosity: "normal", reply_style: "auto", show_stats: true, usage_range: "week", search_provider: "auto", blocked_domains: [], cache_lifetime: "extended", cache_long_openai: "off", remote_images: "on" });
    if (path === "/v1/login") return json({ pending: false, user_code: null, verification_url: "", message: "", configured: ["openrouter"] });
    return route.fulfill({ status: 404, json: { error: { message: `unmocked ${path}` } } });
  };
  page.on("pageerror", (error) => console.log(`PAGEERROR ${error.message}`));
  if (process.env.DUGIX_TRACE) page.on("console", (message) => console.log(`CONSOLE ${message.type()} ${message.text()}`));
  const theme = process.env.DUGIX_THEME;
  if (theme) await page.addInitScript((value) => localStorage.setItem("dugix.theme", value), theme);
  await page.goto("/");
  await page.getByLabel("Host token").fill("token");
  await page.getByRole("button", { name: "Connect", exact: false }).click();
  await expect(page.getByRole("heading", { name: "Planning notes" })).toBeVisible();
  return { calls, setApproval: (value: unknown) => { approval = value; } };
}

const shots = process.env.DUGIX_SHOTS;
async function shot(page: Page, name: string, isMobile: boolean) {
  if (shots) { await page.waitForTimeout(450); await page.screenshot({ path: `${shots}/${isMobile ? "mobile" : "desktop"}-${name}.png` }); }
}

test("composer model chip switches, stars and filters models", async ({ page, isMobile }) => {
  const host = await mockHost(page);
  await expect(page.getByRole("button", { name: "Choose model" })).toContainText("Claude Sonnet 4");
  await page.getByRole("button", { name: "Choose model" }).click();
  const picker = page.getByRole("dialog", { name: "Models" });
  await expect(picker.getByText("Favorites")).toBeVisible();
  await shot(page, "model-picker", isMobile);
  await picker.getByLabel("Search models").fill("gpt");
  await expect(picker.getByRole("option")).toHaveCount(1);
  await picker.getByLabel("Search models").press("Enter");
  await expect(picker).toHaveCount(0);
  expect(host.calls.find((call) => call.path === "/v1/command" && (call.body as { SetModel?: unknown }).SetModel)?.body).toEqual({ SetModel: { id: "openai:gpt-5" } });
  await expect(page.getByRole("button", { name: "Choose model" })).toContainText("GPT-5");
  await page.getByRole("button", { name: "Choose model" }).click();
  await page.getByRole("button", { name: "Favorite Mistral Large" }).click();
  expect(host.calls.some((call) => call.path === "/v1/console/favorite" && (call.body as { id: string }).id === "mistral:mistral-large")).toBe(true);
});

test("slash menu completes commands and routes popups to screens", async ({ page, isMobile }) => {
  const host = await mockHost(page);
  const composer = page.getByPlaceholder("Ask Dugix anything…");
  await composer.fill("/us");
  await expect(page.getByRole("listbox", { name: "Commands" }).getByRole("option")).toHaveCount(1);
  await shot(page, "slash-menu", isMobile);
  await composer.press("Tab");
  await expect(composer).toHaveValue("/usage ");
  await composer.press("Enter");
  expect(host.calls.find((call) => call.path === "/v1/console/run")?.body).toEqual({ line: "/usage" });
  await expect(page.getByRole("heading", { name: "Usage", level: 1 })).toBeVisible();
  await expect(page.getByRole("cell", { name: "$0.4200" })).toBeVisible();
  await shot(page, "usage", isMobile);
});

test("spaces are folders with inline create and their own screen", async ({ page, isMobile }) => {
  await mockHost(page);
  await shot(page, "chat", isMobile);
  if (isMobile) await page.getByRole("button", { name: "Open sidebar" }).click();
  const tree = page.getByRole("navigation", { name: "Spaces and conversations" });
  await expect(tree.getByRole("button", { name: "Quarterly report" })).toHaveCount(0);
  await tree.getByRole("button", { name: "Expand work" }).click();
  await expect(tree.getByRole("button", { name: "Quarterly report" })).toBeVisible();
  await page.getByRole("button", { name: "Create space" }).click();
  await page.getByLabel("New space name").fill("ideas");
  await page.getByLabel("New space name").press("Enter");
  await expect(page.getByRole("heading", { name: "ideas", level: 1 })).toBeVisible();
  await expect(page.getByText("Active", { exact: true })).toBeVisible();
  await shot(page, "space", isMobile);
});

test("command palette jumps across spaces; settings is a dedicated page", async ({ page, isMobile }) => {
  await mockHost(page);
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog", { name: "Search everything" }).getByLabel("Search everything").fill("quarterly");
  await shot(page, "palette", isMobile);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Quarterly report" })).toBeVisible();
  await openScreen(page, "Settings", isMobile);
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect(page.getByLabel("Reply layout")).toHaveValue("auto");
  await page.getByLabel("Answer length").selectOption("concise");
  await expect(page.getByRole("region", { name: "Unsaved settings" })).toBeVisible();
  await shot(page, "settings", isMobile);
});

test("tool approvals and jobs are answerable from the browser", async ({ page, isMobile }) => {
  const host = await mockHost(page);
  host.setApproval({ tool: "write_file", action: "write", summary: "Write src/main.rs", class: null, detail: "fn main() {}", allow_session: true, connector: false });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByRole("button", { name: "Conversation actions" }).click();
  await page.getByRole("menuitem", { name: "Compact context" }).click();
  await expect(page.getByRole("alertdialog", { name: "Tool approval" })).toBeVisible({ timeout: 8000 });
  await shot(page, "approval", isMobile);
  await page.getByRole("button", { name: /Allow for session/ }).click();
  expect(host.calls.find((call) => call.path === "/v1/command" && (call.body as { Approve?: unknown }).Approve)?.body).toEqual({ Approve: { decision: "AllowForSession" } });
  await openScreen(page, "Automations", isMobile);
  await expect(page.getByText("Nightly deps")).toBeVisible();
  await page.getByRole("button", { name: "Run Nightly deps now" }).click();
  expect(host.calls.some((call) => call.path === "/v1/command" && JSON.stringify(call.body) === JSON.stringify({ RunJobNow: { id: "j1" } }))).toBe(true);
  await shot(page, "jobs", isMobile);
});

test("interactive panels run in chat, and their send buttons fill the composer for review", async ({ page, isMobile }) => {
  const host = await mockHost(page);
  const panel = page.getByRole("region", { name: "Counter" });
  await expect(panel.getByText("Count: 0")).toBeVisible();
  await expect(page.getByText("Hi! How can I help?")).toBeVisible();
  await panel.getByRole("button", { name: "Add" }).click();
  await expect(panel.getByText("Count: 1")).toBeVisible();
  const open = host.calls.find((call) => call.path === "/v1/console/panel" && (call.body as { op: string }).op === "open")?.body as Record<string, unknown>;
  expect(open).toMatchObject({ program: 'root = Panel("Counter", [])\n', session_id: "chat", occurrence: 0 });
  await panel.getByRole("button", { name: "Ask Dugix" }).click();
  await expect(page.getByPlaceholder("Ask Dugix anything…")).toHaveValue("Tell me more about the count");
  await shot(page, "live-panel", isMobile);
});

test("without the studio app, a library deck opens as a read-only preview with slides, export and comments", async ({ page, isMobile }) => {
  const host = await mockHost(page);
  await openScreen(page, "Library", isMobile);
  await page.getByRole("tab", { name: "Documents" }).click();
  await page.getByRole("button", { name: "Open in studio" }).click();
  // This mock host has no `dugix-studio` to run, so the panel offers the preview.
  const panel = page.getByRole("complementary", { name: "Studio" });
  await expect(panel.getByText("Studio couldn't open")).toBeVisible();
  await panel.getByRole("button", { name: "Open a read-only preview" }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("img", { name: "Slide 1: Intro" })).toBeVisible();
  await page.getByRole("button", { name: "Next slide" }).click();
  await expect(page.getByRole("img", { name: "Slide 2: Plan" })).toBeVisible();
  await page.getByLabel("Comment for the conversation").fill("Tighten the plan");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  expect(host.calls.find((call) => call.path === "/v1/command" && (call.body as { Send?: unknown }).Send)?.body).toEqual({ Send: { text: "Studio comment on slide 2 (“Plan”) of decks/launch.deck.json: Tighten the plan" } });
  const download = page.waitForEvent("download");
  await page.getByLabel("Export format").selectOption("pdf");
  expect((await download).suggestedFilename()).toBe("launch.pdf");
  await shot(page, "studio", isMobile);
});

test("vim keys and motion follow the shared terminal settings", async ({ page }) => {
  const host = await mockHost(page);
  const composer = page.getByPlaceholder("Ask Dugix anything…");
  await composer.fill("/vim on");
  await composer.press("Enter");
  await expect.poll(() => host.calls.some((call) => call.path === "/v1/console/pref")).toBe(true);
  // Insert mode types as usual, so only normal mode shows a chip.
  await expect(page.getByText("NORMAL", { exact: true })).toHaveCount(0);
  await composer.fill("hello world");
  await composer.press("Escape");
  await expect(page.getByText("NORMAL", { exact: true })).toBeVisible();
  await composer.press("0");
  await composer.press("d");
  await composer.press("d");
  await expect(composer).toHaveValue("");
  await composer.press("u");
  await expect(composer).toHaveValue("hello world");
  await composer.press("A");
  await composer.type("!");
  await expect(composer).toHaveValue("hello world!");
});

test("/studio opens the studio beside the chat; it collapses, resizes and closes", async ({ page, isMobile }) => {
  await mockHost(page);
  let closed = false;
  await page.route("**/v1/console/run", (route) => route.fulfill({ json: { command: { OpenStudio: { deck: "decks/launch.deck.json" } }, frontend: true } }));
  let opened: unknown;
  await page.route("**/v1/studio/open", (route) => { opened = route.request().postDataJSON(); return route.fulfill({ json: { id: "s1", url: "/studio/s1/" } }); });
  await page.route("**/studio/s1/**", (route) => {
    if (route.request().url().endsWith("/close")) { closed = true; return route.fulfill({ status: 204 }); }
    return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>studio</title><h1>Studio page</h1>" });
  });
  const composer = page.getByPlaceholder("Ask Dugix anything…");
  await composer.fill("/studio decks/launch.deck.json");
  await composer.press("Escape");
  await composer.press("Enter");
  const panel = page.getByRole("complementary", { name: "Studio" });
  await expect(panel).toBeVisible();
  await expect(panel.getByText("launch", { exact: true })).toBeVisible();
  expect(opened).toEqual({ path: "decks/launch.deck.json" });
  await expect(page.frameLocator('iframe[title="Studio — launch"]').getByRole("heading", { name: "Studio page" })).toBeVisible();
  await shot(page, "studio-panel", isMobile);
  if (!isMobile) {
    const separator = panel.getByRole("separator", { name: "Resize studio" });
    const before = Number(await separator.getAttribute("aria-valuenow"));
    await separator.focus();
    await page.keyboard.press("ArrowLeft");
    await expect(separator).toHaveAttribute("aria-valuenow", String(before + 40));
    await expect(composer).toBeVisible();
  }
  await panel.getByRole("button", { name: "Collapse studio" }).click();
  await panel.getByRole("button", { name: "Expand studio" }).click();
  await panel.getByRole("button", { name: "Close studio" }).click();
  await expect(panel).toHaveCount(0);
  await expect.poll(() => closed).toBe(true);
});

test("the conversation follows a growing reply until the reader scrolls up", async ({ page }) => {
  await mockHost(page);
  const scroller = page.locator(".message-scroll");
  const gap = () => scroller.evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
  // Panels and images grow a reply after its text arrives.
  const grow = (px: number) => page.locator(".message-column").evaluate((column, height) => { const block = document.createElement("div"); block.style.height = `${height}px`; column.append(block); }, px);
  await grow(1600);
  await expect.poll(gap).toBe(0);
  await grow(800);
  await expect.poll(gap).toBe(0);
  const box = (await scroller.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 120);
  await page.mouse.wheel(0, -500);
  await expect.poll(gap).toBeGreaterThan(300);
  const held = await gap();
  await grow(400);
  await page.waitForTimeout(300);
  expect(await gap()).toBe(held + 400);
});
