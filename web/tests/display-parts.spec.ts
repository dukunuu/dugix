import { expect, test } from "@playwright/test";

test("displays OpenUI panel between Markdown chunks, preserves code and fallback, and escapes panel text", async ({ page, isMobile }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const messages = [
    {
      role: "user",
      content: "Summarize the rollout and keep the raw examples.",
      model: null,
      reasoning: null,
      tokens: null,
      secs: null,
      cost: null,
      phrase: null,
      persona: null,
      created_at: null,
    },
    {
      role: "assistant",
      content: [
        "RAW_SHOULD_NOT_APPEAR",
        "",
        "```dugix-ui",
        'root = Panel("Hidden Raw DSL", [Text("unused")])',
        "```",
      ].join("\n"),
      display_parts: [
        {
          type: "markdown",
          text: [
            "Here is the **leading prose** before the panel.",
            "",
            "```ts",
            "const leadingCode = 42;",
            "```",
          ].join("\n"),
        },
        {
          type: "panel",
          title: "<b>Summary</b>",
          nodes: [
            {
              type: "hero",
              title: "Release overview",
              subtitle: null,
              badge: "LIVE",
            },
            {
              type: "text",
              text: '<img src=x onerror="window.__xss=1">Status note',
              tone: null,
            },
            {
              type: "row",
              items: [
                {
                  type: "number",
                  label: "Requests",
                  value: "1,240",
                  delta: null,
                  tone: "accent",
                },
                {
                  type: "stack",
                  items: [
                    {
                      type: "callout",
                      tone: "tip",
                      title: null,
                      text: '<script>window.__xss=2</script>Keep monitoring latency.',
                    },
                  ],
                },
              ],
            },
            {
              type: "stats",
              items: [
                { label: "Uptime", value: "99.98%", delta: "+0.02%", tone: "success" },
                { label: "Errors", value: "0", delta: null, tone: null },
              ],
            },
            {
              type: "grid",
              items: [
                {
                  type: "cards",
                  items: [
                    {
                      title: "API Gateway",
                      text: '<svg onload="window.__xss=3">Healthy across regions',
                      badge: null,
                      tone: "success",
                    },
                    {
                      title: "Worker Pool",
                      text: "Queue depth nominal",
                      badge: "<i>UI</i>",
                      tone: "warning",
                    },
                  ],
                },
              ],
            },
            {
              type: "table",
              columns: ["Region", "Status", "Latency", "Throughput", "Queue", "Owner"],
              rows: [
                ["us-east-1", "healthy", "18 ms", "620 req/s", "0", "platform-core"],
                ["eu-central-1", "<script>window.__xss=4</script>", "24 ms", "410 req/s", "1", "edge-ops"],
              ],
            },
          ],
        },
        {
          type: "markdown",
          text: [
            "And here is the **trailing prose** after the panel.",
            "",
            "```js",
            "const trailingCode = 'ok';",
            "```",
            "",
            "Sources:",
            "- [Status notes](https://example.invalid/status)",
          ].join("\n"),
        },
      ],
      model: "gpt-test",
      reasoning: null,
      tokens: 320,
      secs: 1.2,
      cost: 0.0012,
      phrase: null,
      persona: "Dugix",
      created_at: null,
    },
    {
      role: "assistant",
      content: [
        "Legacy host response with `inlineCode` and a block:",
        "",
        "```python",
        "print('legacy ok')",
        "```",
      ].join("\n"),
      model: "gpt-legacy",
      reasoning: null,
      tokens: null,
      secs: null,
      cost: null,
      phrase: null,
      persona: null,
      created_at: null,
    },
    {
      role: "assistant",
      content: "Null projection fallback still renders `nullFallbackCode`.",
      display_parts: null,
      model: "gpt-null",
      reasoning: null,
      tokens: null,
      secs: null,
      cost: null,
      phrase: null,
      persona: null,
      created_at: null,
    },
  ];

  await page.route("**/.well-known/dugix", (route) =>
    route.fulfill({ json: { host_id: "panels-test", product: "dugix", version: "test", api: "/v1", authentication: "bearer" } }),
  );
  await page.route("**/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/v1/events") {
      await route.fulfill({ contentType: "text/event-stream", body: ": heartbeat\r\n\r\n" });
    } else if (path === "/v1/snapshot") {
      await route.fulfill({
        json: {
          active_session_id: "panels",
          active_space_id: "space",
          active_space_name: "default",
          sessions: [{ id: "panels", title: "Panel parity test", slug: null, model: "gpt-test", kind: "chat", created_at: "2026-11-21T00:00:00Z" }],
          models: [],
          settings: {},
          tasks: [],
        },
      });
    } else if (path === "/v1/spaces") {
      await route.fulfill({ json: { spaces: [{ id: "space", name: "default" }] } });
    } else if (path === "/v1/sessions/panels/messages") {
      await route.fulfill({ json: { messages } });
    } else {
      await route.fulfill({ json: { ok: true } });
    }
  });

  await page.goto("/");
  await page.getByLabel("Host token").fill("test-token");
  await page.getByRole("button", { name: "Connect", exact: false }).click();

  await expect(page.getByRole("heading", { name: "Panel parity test" })).toBeVisible();

  const assistantMessages = page.locator("article.message.assistant");
  await expect(assistantMessages).toHaveCount(3);

  const panelMessage = assistantMessages.nth(0);
  const displayParts = panelMessage.locator(".display-parts");
  await expect(displayParts).toBeVisible();

  // Raw content fallback is not rendered when display_parts is present.
  await expect(panelMessage).not.toContainText("RAW_SHOULD_NOT_APPEAR");
  await expect(panelMessage).not.toContainText("Hidden Raw DSL");

  // Panel renders strictly between leading and trailing Markdown chunks in DOM order.
  const childClasses = await displayParts.evaluate((node) =>
    Array.from(node.children).map((child) => child.className),
  );
  expect(childClasses).toEqual(["markdown", "dugix-panel", "markdown", "sources"]);

  await expect(panelMessage.locator(".display-parts > .markdown").nth(0)).toContainText("leading prose");
  await expect(panelMessage.locator(".display-parts > .markdown").nth(0).locator("pre code")).toContainText("const leadingCode = 42;");
  await expect(panelMessage.locator(".display-parts > .markdown").nth(1)).toContainText("trailing prose");
  await expect(panelMessage.locator(".display-parts > .markdown").nth(1).locator("pre code")).toContainText("const trailingCode = 'ok';");
  await expect(panelMessage.locator(".display-parts > .sources a")).toHaveText("Status notes");

  // Real section headings, card list semantics, and accessible table semantics.
  const panel = panelMessage.locator(".dugix-panel");
  await expect(panel.getByRole("heading", { level: 3, name: "<b>Summary</b>" })).toBeVisible();
  await expect(panel.getByRole("heading", { level: 4, name: "Release overview" })).toBeVisible();
  await expect(panel.getByRole("heading", { level: 4, name: "API Gateway" })).toBeVisible();
  await expect(panel.getByRole("heading", { level: 4, name: "Worker Pool" })).toBeVisible();

  const cardList = panel.locator("ul.dugix-cards[role='list']");
  await expect(cardList).toBeVisible();
  await expect(cardList.locator("li.dugix-card")).toHaveCount(2);

  await expect(panel.locator(".dugix-number")).toContainText("1,240");
  await expect(panel.locator(".dugix-stats")).toContainText("99.98%");
  await expect(panel.locator(".dugix-callout[role='note']")).toContainText("Keep monitoring latency.");

  const table = panel.getByRole("table");
  await expect(table).toBeVisible();
  await expect(table.locator("thead th[scope='col']")).toHaveCount(6);
  await expect(table.locator("tbody tr")).toHaveCount(2);

  // Null optional fields do not render literal "null".
  await expect(panel).not.toContainText(/\bnull\b/);

  // Panel text is escaped and cannot become HTML or run scripts.
  await expect(panel).toContainText('<b>Summary</b>');
  await expect(panel).toContainText('<img src=x onerror="window.__xss=1">Status note');
  await expect(panel).toContainText('<script>window.__xss=2</script>Keep monitoring latency.');
  await expect(panel).toContainText('<svg onload="window.__xss=3">Healthy across regions');
  await expect(panel).toContainText('<i>UI</i>');
  await expect(panel).toContainText('<script>window.__xss=4</script>');

  const injectedCounts = await panel.evaluate((element) => ({
    img: element.querySelectorAll("img").length,
    script: element.querySelectorAll("script").length,
    svg: element.querySelectorAll("svg").length,
    b: element.querySelectorAll("b").length,
    i: element.querySelectorAll("i").length,
  }));
  expect(injectedCounts).toEqual({ img: 0, script: 0, svg: 0, b: 0, i: 0 });
  expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();

  // Older host without display_parts uses existing content fallback and renders code as code.
  const legacyMessage = assistantMessages.nth(1);
  await expect(legacyMessage.locator(".dugix-panel")).toHaveCount(0);
  await expect(legacyMessage.locator("code").filter({ hasText: "inlineCode" })).toBeVisible();
  await expect(legacyMessage.locator("pre code")).toContainText("print('legacy ok')");

  // Null display_parts also falls back cleanly to content.
  const nullMessage = assistantMessages.nth(2);
  await expect(nullMessage.locator(".dugix-panel")).toHaveCount(0);
  await expect(nullMessage.locator("code").filter({ hasText: "nullFallbackCode" })).toBeVisible();

  // Narrow-screen table scroll is confined without expanding the page viewport.
  const tableScroll = panel.locator(".dugix-table-scroll");
  const scrollInfo = await tableScroll.evaluate((element) => ({
    overflowX: getComputedStyle(element).overflowX,
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(["auto", "scroll"]).toContain(scrollInfo.overflowX);
  if (isMobile) {
    expect(scrollInfo.scrollWidth).toBeGreaterThan(scrollInfo.clientWidth);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});
