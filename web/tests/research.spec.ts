import { expect, test } from "@playwright/test";
import { mergeResearch, mergeResearchEvents, researchSteps } from "../src/research-model";
import { openScreen } from "./nav";

function trackIssues(page: import("@playwright/test").Page) {
  const errors: string[] = [];
  const reactivityWarnings: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (msg) => {
    const text = msg.text();
    if (msg.type() === "error") errors.push(text);
    if (/cleanups created outside a `createRoot`|computations created outside a `createRoot`/i.test(text)) {
      reactivityWarnings.push(text);
    }
  });
  return { errors, reactivityWarnings };
}

test("research projection keeps stage updates and parked gates on reconnect", () => {
  const snapshot = {
    session_id: "s1",
    topic: "climate",
    stages: [{ label: "survey", detail: "done" }],
    gate: { session_id: "s1", phase: { Clarify: { round: 2 } }, questions: ["Which region?"] },
    steers: [],
    report: null,
    citations: [],
    running: true,
  };
  const view = mergeResearch(snapshot, undefined, "s1");
  expect(view.questions).toEqual(["Which region?"]);
  const next = mergeResearch(view, { Stage: { label: "search", detail: "3 sources" } }, "s1");
  expect(next.stages.map((stage) => stage.label)).toEqual(["survey", "search"]);
  expect(next.stages[1].detail).toBe("3 sources");

  // Parallel stage updates must not clear parked Clarify questions.
  const parallel = mergeResearch(view, { Stage: { label: "web survey", detail: "working — mapping" } }, "s1");
  expect(parallel.questions).toEqual(["Which region?"]);

  // Synthetic sub-agent token rows must not pollute stage buckets.
  const sub = mergeResearch(view, { Stage: { label: "sub-agent 1", detail: "sub-agent 1: thinking" } }, "s1");
  expect(sub.stages).toHaveLength(1);
});

test("mergeResearch handles Rust Result Done envelopes and persisted failures", () => {
  const base = {
    session_id: "s1",
    topic: "batteries",
    stages: [{ label: "writer", detail: "working — drafting" }],
    gate: { session_id: "s1", phase: { Approve: { rework: false } }, questions: ["Q1"] },
    steers: [],
    report: null,
    citations: [],
    running: true,
  };
  const ok = mergeResearch(base, { Done: { Ok: "# Final Report\n\nBody" } }, "s1");
  expect(ok.report).toBe("# Final Report\n\nBody");
  expect(ok.error).toBeNull();
  expect(ok.running).toBe(false);
  expect(ok.gate).toBeNull();

  const err = mergeResearch(base, { Done: { Err: "rate limited by upstream" } }, "s1");
  expect(err.report).toBeNull();
  expect(err.error).toBe("rate limited by upstream");
  expect(err.running).toBe(false);
  expect(err.gate).toBeNull();

  const persistedFail = mergeResearch(
    { ...base, running: false, gate: null, report: "research failed: upstream timeout" },
    undefined,
    "s1",
  );
  expect(persistedFail.report).toBeNull();
  expect(persistedFail.error).toBe("upstream timeout");

  const foldedOk = mergeResearchEvents(
    { session_id: "s1", topic: "batteries", stages: [], gate: null, steers: [], report: null, citations: [], running: true },
    [
      { SurveyReady: { questions: ["Which chemistry?"], round: 1 } },
      { Stage: { label: "searcher web survey 1/1", detail: "working — scanning" } },
      { PlanReady: { questions: [{ question: "Compare LFP vs SSB", why: "cost", angles: [], sources: [] }], rework: false } },
      { Done: { Ok: "# Report\n\nComplete." } },
      null,
    ],
    "s1",
  );
  expect(foldedOk.report).toBe("# Report\n\nComplete.");
  expect(foldedOk.running).toBe(false);
  expect(foldedOk.gate).toBeNull();
  expect(foldedOk.error).toBeNull();

  // Parallel Stage right after SurveyReady preserves Clarify gate questions.
  const foldedGate = mergeResearchEvents(
    undefined,
    [
      { SurveyReady: { questions: ["Which chemistry?"], round: 1 } },
      { Stage: { label: "searcher web survey 1/1", detail: "working — scanning" } },
    ],
    "s1",
  );
  expect(foldedGate.questions).toEqual(["Which chemistry?"]);
  expect(foldedGate.running).toBe(true);

  const foldedErr = mergeResearchEvents(
    { ...base, gate: null },
    [{ Done: { Err: "provider offline" } }, null],
    "s1",
  );
  expect(foldedErr.error).toBe("provider offline");
  expect(foldedErr.report).toBeNull();
  expect(foldedErr.running).toBe(false);
});

test("host stages fold into the pipeline stepper with search progress", () => {
  const steps = researchSteps(
    [
      { label: "web survey", detail: "done — landscape mapped for planning" },
      { label: "planner", detail: "done — 3 questions" },
      { label: "searcher 1 1/3", detail: "done — 4 sources" },
      { label: "searcher 1 2/3", detail: "working — reading docs" },
      { label: "steer #1", detail: "skip vendor blogs" },
    ],
    false,
  );
  const by = Object.fromEntries(steps.map((step) => [step.id, step]));
  expect(by.survey.state).toBe("done");
  expect(by.plan.state).toBe("done");
  expect(by.search.state).toBe("active");
  expect(by.search.progress).toEqual({ done: 1, total: 3 });
  expect(by.search.entries.at(-1)?.detail).toBe("reading docs");
  expect(by.write.state).toBe("pending");
  expect(researchSteps([{ label: "verifier", detail: "error — timeout" }], false).find((step) => step.id === "verify")?.state).toBe("error");
  expect(researchSteps([{ label: "writer", detail: "done — report" }], true).every((step) => step.state === "done")).toBe(true);

  // Summary rows must not overcount completed items, and mixed error+done search round shows accurate done count.
  const realistic = researchSteps(
    [
      { label: "searcher web survey 1/1", detail: "done — surveyed" },
      { label: "web survey", detail: "done — landscape mapped" },
      { label: "searcher round 1 1/3", detail: "done — a" },
      { label: "searcher round 1 2/3", detail: "done — b" },
      { label: "searcher round 1 3/3", detail: "error — timeout" },
      { label: "search round 1", detail: "done — 3/3 agents complete" },
      { label: "resolver", detail: "done — reconciled" },
      { label: "verifier", detail: "error — bad response" },
    ],
    true,
    false,
  );
  const byReal = Object.fromEntries(realistic.map((step) => [step.id, step]));
  expect(byReal.survey.progress).toEqual({ done: 1, total: 1 });
  expect(byReal.search.progress).toEqual({ done: 2, total: 3 });
  expect(byReal.search.state).toBe("done");
  expect(byReal.review.state).toBe("done");
  expect(byReal.verify.state).toBe("error");

  // A stopped run leaves no active spinner step.
  const stopped = researchSteps(
    [
      { label: "web survey", detail: "working — mapping" },
      { label: "research", detail: "stopped by user" },
    ],
    false,
    false,
  );
  expect(stopped.some((step) => step.state === "active")).toBe(false);
});

test("research activity starts a project and exposes the steering controls", async ({ page, isMobile }) => {
  let started = false;
  let running = false;
  const session = { id: "research-1", title: "Research", model: "test", kind: "research", web_mode: false, created_at: "now" };
  await page.route("**/.well-known/dugix", (route) =>
    route.fulfill({ json: { host_id: "research", product: "dugix", version: "test", api: "/v1", authentication: "bearer" } }),
  );
  await page.route("**/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/v1/snapshot") {
      return route.fulfill({
        json: {
          active_session_id: started ? session.id : null,
          active_space_id: "space",
          active_space_name: "Default",
          sessions: started ? [session] : [],
          models: [],
          settings: {},
          tasks: running ? [{ id: 1, session_id: session.id, session_title: session.title, status: "streaming", buffer_chars: 0, buffer: "" }] : [],
          research: {},
        },
      });
    }
    if (url.pathname === "/v1/events") return route.fulfill({ contentType: "text/event-stream", body: ": heartbeat\n\n" });
    if (url.pathname === "/v1/research/start") {
      started = true;
      running = true;
      return route.fulfill({ json: { ok: true, session_id: session.id } });
    }
    if (url.pathname === `/v1/research/${session.id}`) {
      return route.fulfill({ json: { session_id: session.id, topic: "browser reconnects", stages: [], gate: null, steers: [], report: null, citations: [], running: true } });
    }
    if (url.pathname === "/v1/spaces") return route.fulfill({ json: { spaces: [{ id: "space", name: "Default" }] } });
    if (url.pathname === "/v1/command") return route.fulfill({ json: { ok: true } });
    return route.fulfill({ status: 404, json: { error: { message: "not mocked" } } });
  });
  await page.goto("/");
  await page.getByLabel("Host token").fill("test-token");
  await page.getByRole("button", { name: "Connect", exact: false }).click();
  await openScreen(page, "Research", isMobile);
  await page.getByLabel("Start research").fill("browser reconnects");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  expect(started).toBe(true);
  await expect(page.getByLabel("Steer this research")).toBeVisible();
});

test("normal chat does not hijack Research page; recent research, gate transition and live SSE Done work", async ({ page, isMobile }) => {
  const issues = trackIssues(page);
  let activeSessionId: string | null = "chat-1";
  const sessions = [
    { id: "chat-1", title: "Normal coding chat", slug: "chat", model: "test", kind: "chat", created_at: "now" },
    { id: "res-old", title: "Solid-state battery timelines", slug: "batteries", model: "test", kind: "research", created_at: "earlier" },
    { id: "res-live", title: "Rust async runtimes", slug: "rust", model: "test", kind: "research", created_at: "now" },
  ];
  const researchViews: Record<string, Record<string, unknown>> = {
    "chat-1": {
      session_id: "chat-1",
      topic: "",
      stages: [],
      gate: null,
      steers: [],
      report: "This is just an ordinary chat reply, never a research report.",
      citations: [],
      running: false,
    },
    "res-old": {
      session_id: "res-old",
      topic: "",
      stages: [
        { label: "searcher web survey 1/1", detail: "done — surveyed" },
        { label: "web survey", detail: "done — landscape mapped" },
        { label: "writer", detail: "done — final report ready" },
      ],
      gate: null,
      steers: [],
      report: "# Battery Report\n\n```ts\nconst cells = 42;\n```\n\nClaim verified.",
      citations: [{ report_file: "docs/batteries.doc.json", url: "https://example.com/cells", title: "Battery Study" }],
      running: false,
    },
    "res-live": {
      session_id: "res-live",
      topic: "Rust async runtimes",
      stages: [{ label: "web survey", detail: "working — mapping ecosystem" }],
      gate: null,
      steers: [],
      report: null,
      citations: [],
      running: true,
    },
  };

  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input).endsWith("/v1/events")) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
              Object.assign(window, {
                emitDugix: (event: unknown) =>
                  controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)),
              });
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return original(input, init);
    };
  });

  let resLiveFetches = 0;
  let holdLiveRefresh = false;
  let releaseLiveRefresh: (() => void) | undefined;

  await page.route("**/.well-known/dugix", (route) =>
    route.fulfill({ json: { host_id: "res-bugs", product: "dugix", version: "test", api: "/v1", authentication: "bearer" } }),
  );
  await page.route("**/v1/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (path === "/v1/snapshot") {
      return route.fulfill({
        json: {
          active_session_id: activeSessionId,
          active_space_id: "space",
          active_space_name: "Default",
          sessions,
          models: [],
          settings: { model: "test" },
          tasks: [],
          research: {},
        },
      });
    }
    if (path === "/v1/spaces") return route.fulfill({ json: { spaces: [{ id: "space", name: "Default" }] } });
    if (path.endsWith("/messages")) return route.fulfill({ json: { messages: [] } });
    if (path === "/v1/command") {
      const body = req.postDataJSON() as Record<string, { id?: string }>;
      if (body && typeof body === "object" && "ResolveSession" in body && body.ResolveSession.id) {
        activeSessionId = body.ResolveSession.id;
      }
      return route.fulfill({ json: { ok: true } });
    }
    if (path === "/v1/research/res-old/citations") {
      return route.fulfill({ json: { citations: researchViews["res-old"].citations } });
    }
    if (path === "/v1/research/res-live/citations") {
      return route.fulfill({ json: { citations: researchViews["res-live"].citations } });
    }
    if (path === "/v1/research/res-live/answer") {
      researchViews["res-live"].gate = null;
      return route.fulfill({ json: researchViews["res-live"] });
    }
    if (path.startsWith("/v1/research/")) {
      const id = path.split("/")[3];
      if (id === "res-live") {
        resLiveFetches++;
        if (holdLiveRefresh && resLiveFetches > 1) {
          await new Promise<void>((resolve) => {
            const prev = releaseLiveRefresh;
            releaseLiveRefresh = () => {
              prev?.();
              resolve();
            };
          });
        }
      }
      return route.fulfill({ json: researchViews[id] ?? researchViews["chat-1"] });
    }
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto("/");
  await page.getByLabel("Host token").fill("test-token");
  await page.getByRole("button", { name: "Connect", exact: false }).click();

  const main = page.getByRole("main");

  // Normal active chat with an assistant reply must NOT hijack the Research start screen.
  await openScreen(page, "Research", isMobile);
  await expect(main.getByRole("heading", { name: "Deep research" })).toBeVisible();
  await expect(page.getByText("ordinary chat reply")).toHaveCount(0);

  // Clicking a past research item uses its real session title & renders code copy bar.
  await main.getByRole("button", { name: "Solid-state battery timelines", exact: true }).click();
  await expect(main.getByRole("heading", { name: "Solid-state battery timelines" })).toBeVisible();
  await expect(page.locator(".report-body .code-copy")).toBeVisible();
  await expect(main.getByRole("link", { name: /Battery Study/ })).toBeVisible();

  // Clicking "New research" and then clicking the SAME recent session reopens it cleanly.
  await main.getByRole("button", { name: "New research" }).click();
  await expect(main.getByRole("heading", { name: "Deep research" })).toBeVisible();
  await expect(main.getByRole("button", { name: "Back to Solid-state battery timelines" })).toBeVisible();
  await main.getByRole("button", { name: "Solid-state battery timelines", exact: true }).click();
  await expect(main.getByRole("heading", { name: "Solid-state battery timelines" })).toBeVisible();

  // Open a live research session and wait for its initial GET /v1/research/res-live to settle.
  await main.getByRole("button", { name: "New research" }).click();
  await main.getByRole("button", { name: "Rust async runtimes", exact: true }).click();
  await expect(main.getByRole("heading", { name: "Rust async runtimes" })).toBeVisible();
  await expect(page.getByText("mapping ecosystem")).toBeVisible();

  // Hold follow-up GET refreshes so steps 1 & 2 strictly prove real-time SSE folding on top of loaded().
  holdLiveRefresh = true;

  // 1) SurveyReady + parallel Stage tick preserves survey questions.
  await page.evaluate(() => {
    const emit = (window as unknown as { emitDugix: (ev: unknown) => void }).emitDugix;
    emit({ type: "research", payload: ["res-live", "space", "Default", { SurveyReady: { questions: ["Compare tokio vs smol?"], round: 1 } }] });
    emit({ type: "research", payload: ["res-live", "space", "Default", { Stage: { label: "searcher web survey 1/1", detail: "working — scanning crates" } }] });
  });
  await expect(page.getByText("Compare tokio vs smol?")).toBeVisible();
  await expect(page.getByLabel("Clarify response")).toBeVisible();
  await expect(page.getByText("scanning crates")).toBeVisible();

  // 2) PlanReady updates GatePanel reactively from Clarify -> Approve.
  await page.evaluate(() => {
    const emit = (window as unknown as { emitDugix: (ev: unknown) => void }).emitDugix;
    emit({ type: "research", payload: ["res-live", "space", "Default", { PlanReady: { questions: [{ question: "Benchmark latency under load", why: "p99", angles: [], sources: [] }], rework: false } }] });
  });
  await expect(page.getByText("Benchmark latency under load")).toBeVisible();
  await expect(page.getByLabel("Approve response")).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve plan" })).toBeVisible();

  holdLiveRefresh = false;
  releaseLiveRefresh?.();
  releaseLiveRefresh = undefined;

  // 3) Rust Result::Ok Done envelope arrives via SSE and renders report immediately.
  researchViews["res-live"] = {
    session_id: "res-live",
    topic: "Rust async runtimes",
    stages: [{ label: "writer", detail: "done — final report ready" }],
    gate: null,
    steers: [],
    report: "# Async Runtime Report\n\nTokio leads on ecosystem.",
    citations: [],
    running: false,
  };
  await page.evaluate(() => {
    const emit = (window as unknown as { emitDugix: (ev: unknown) => void }).emitDugix;
    emit({ type: "research", payload: ["res-live", "space", "Default", { Done: { Ok: "# Async Runtime Report\n\nTokio leads on ecosystem." } }] });
  });
  await expect(page.getByText("Tokio leads on ecosystem.")).toBeVisible();
  await expect(page.getByText("Complete")).toBeVisible();

  // 4) Rust Result::Err Done envelope renders error banner and Failed status cleanly.
  researchViews["res-live"] = {
    session_id: "res-live",
    topic: "Rust async runtimes",
    stages: [{ label: "verifier", detail: "error — timeout" }],
    gate: null,
    steers: [],
    report: "research failed: upstream timed out",
    citations: [],
    running: false,
  };
  await page.evaluate(() => {
    const emit = (window as unknown as { emitDugix: (ev: unknown) => void }).emitDugix;
    emit({ type: "research", payload: ["res-live", "space", "Default", { Done: { Err: "upstream timed out" } }] });
  });
  await expect(page.getByText("Research failed: upstream timed out")).toBeVisible();
  await expect(page.getByText("Failed", { exact: true })).toBeVisible();

  expect(issues.errors).toEqual([]);
  expect(issues.reactivityWarnings).toEqual([]);
});
