import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { Router } from "./router";
import type { DugixStore } from "./state";
import type { Citation, Gate, ResearchSnapshot } from "./types";
import { mergeResearchEvents, researchSteps, type Step } from "./research-model";
import { MarkdownContent } from "./MarkdownContent";
import { IconButton } from "./kit";
import { Icon } from "./ui";

const examples = [
  "Compare the leading vector databases for a small team",
  "What changed in EU AI regulation this year?",
  "How close are solid-state batteries to mass production?",
];

const errorText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

/** Deep research: start a run, follow its stages, answer its questions, read the cited report. */
export function ResearchPage(props: { store: DugixStore; router: Router; sessionId: string | null }) {
  const state = props.store.state;
  const [steer, setSteer] = createSignal("");
  const [topic, setTopic] = createSignal("");
  const [gated, setGated] = createSignal(true);
  const [fresh, setFresh] = createSignal(false);
  const [citations, setCitations] = createSignal<Citation[]>([]);
  const [loaded, setLoaded] = createSignal<{ data: ResearchSnapshot; seq: number }>();
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  let generation = 0;

  const activeSession = createMemo(() => {
    const id = props.sessionId;
    if (!id) return undefined;
    const inSnapshot = state.snapshot?.sessions.find((entry) => entry.id === id);
    if (inSnapshot) return inSnapshot;
    const activeSpace = state.tree.find((entry) => entry.active);
    return activeSpace?.sessions?.find((entry) => entry.id === id);
  });
  const isResearchSession = createMemo(() => {
    const info = activeSession();
    return !info || info.kind === "research";
  });

  const session = createMemo(() =>
    loaded()?.data ?? (props.sessionId ? state.snapshot?.research?.[props.sessionId] : undefined),
  );
  const live = createMemo(() => (props.sessionId ? state.researchBySession[props.sessionId] : undefined));
  const liveEvents = createMemo(() => {
    const entry = live();
    if (!entry) return [];
    const since = loaded()?.seq ?? 0;
    return entry.events.filter((item) => item.seq > since).map((item) => item.update);
  });
  const projection = createMemo(() =>
    mergeResearchEvents(
      isResearchSession() ? session() : undefined,
      isResearchSession() ? liveEvents() : [],
      props.sessionId ?? "",
    ),
  );
  const displayTopic = createMemo(() =>
    projection().topic || (isResearchSession() ? activeSession()?.title ?? "" : ""),
  );
  const report = createMemo(() => projection().report);
  const sources = createMemo(() => (citations().length ? citations() : projection().citations));
  const hasRun = createMemo(() => {
    if (!isResearchSession()) return false;
    return (
      projection().running ||
      projection().stages.length > 0 ||
      Boolean(report()) ||
      Boolean(projection().error) ||
      Boolean(projection().gate)
    );
  });
  const steps = createMemo(() =>
    researchSteps(projection().stages, Boolean(report()) && !projection().running, projection().running),
  );
  const waitingStep = createMemo(() => {
    const gate = projection().gate;
    if (!gate || !projection().running) return undefined;
    return "Approve" in gate.phase ? "plan" : "survey";
  });
  const status = createMemo(() =>
    projection().running
      ? projection().gate
        ? "waiting"
        : "running"
      : projection().error
        ? "error"
        : report()
          ? "done"
          : "stopped",
  );
  const past = createMemo(() => {
    const space = state.tree.find((entry) => entry.active);
    const sessions = space?.sessions ?? state.snapshot?.sessions ?? [];
    return sessions.filter((entry) => entry.kind === "research").slice(0, 8);
  });
  const runningElsewhere = createMemo(() => {
    const active = state.research;
    if (!active || active.sessionId === props.sessionId || "Done" in active.update) return undefined;
    const space = state.tree.find((entry) => entry.active);
    const sessions = space?.sessions ?? state.snapshot?.sessions ?? [];
    const match = sessions.find((entry) => entry.id === active.sessionId);
    return { id: active.sessionId, title: match?.title || "Active research" };
  });

  let refreshCurrent: (() => Promise<void>) | undefined;
  let lastNotifiedSeq = 0;

  createEffect(() => {
    const id = props.sessionId;
    const researchKind = isResearchSession();
    const current = ++generation;
    setLoaded(undefined);
    setCitations([]);
    setError("");
    setFresh(false);
    refreshCurrent = undefined;
    lastNotifiedSeq = live()?.seq ?? 0;
    if (!id || !researchKind) return;

    let pending = false;
    let rerun = false;
    let stopped = false;
    const refresh = async () => {
      if (stopped) return;
      if (pending) {
        rerun = true;
        return;
      }
      pending = true;
      const seqAtStart = live()?.seq ?? 0;
      try {
        const result = await props.store.api.research(id);
        if (current === generation && !stopped) {
          setLoaded({ data: result, seq: seqAtStart });
          if (result.citations.length) setCitations(result.citations);
          setError("");
        }
      } catch (reason) {
        if (current === generation && !stopped) setError(errorText(reason));
      } finally {
        pending = false;
        if (rerun && current === generation && !stopped) {
          rerun = false;
          void refresh();
        }
      }
    };
    refreshCurrent = refresh;
    void refresh();
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      if (loaded() && !projection().running) return;
      void refresh();
    }, 1000);
    onCleanup(() => {
      stopped = true;
      generation++;
      window.clearInterval(timer);
    });
  });

  createEffect(() => {
    const seq = live()?.seq ?? 0;
    if (!props.sessionId || !isResearchSession()) return;
    if (seq > lastNotifiedSeq) {
      lastNotifiedSeq = seq;
      void refreshCurrent?.();
    }
  });

  async function loadSources(id: string, current: number) {
    try {
      const next = (
        await props.store.api.request<{ citations: Citation[] }>(`/v1/research/${encodeURIComponent(id)}/citations`)
      ).citations;
      if (current === generation && id === props.sessionId) setCitations(next);
    } catch {
      if (current === generation && id === props.sessionId) setCitations(session()?.citations ?? []);
    }
  }
  createEffect(() => {
    const id = props.sessionId;
    if (report() && id && isResearchSession()) void loadSources(id, generation);
  });

  async function action(name: string, payload: unknown) {
    if (!props.sessionId) return false;
    const id = props.sessionId;
    const current = generation;
    setBusy(true);
    setError("");
    try {
      await props.store.api.request(`/v1/research/${encodeURIComponent(id)}/${name}`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const seqAfterPost = live()?.seq ?? 0;
      const next = await props.store.api.research(id);
      if (current === generation) {
        setLoaded({ data: next, seq: seqAfterPost });
        if (next.citations.length) setCitations(next.citations);
      }
      await props.store.refresh();
      return true;
    } catch (reason) {
      if (current === generation) setError(errorText(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function start(event?: SubmitEvent) {
    event?.preventDefault();
    const value = topic().trim();
    if (!value) return;
    setBusy(true);
    setError("");
    try {
      const started = await props.store.api.request<{ ok?: boolean; session_id?: string | null }>(
        "/v1/research/start",
        {
          method: "POST",
          body: JSON.stringify({
            space_id: state.snapshot?.active_space_id,
            topic: value,
            gated: gated(),
          }),
        },
      );
      setTopic("");
      setFresh(false);
      await props.store.refresh();
      if (started?.session_id && state.activeSessionId !== started.session_id) {
        await props.store.selectSession(started.session_id);
      } else {
        await refreshCurrent?.();
      }
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  function openPast(sessionId: string) {
    setFresh(false);
    if (sessionId === props.sessionId) {
      void refreshCurrent?.();
      return;
    }
    const spaceId = state.tree.find((space) => space.active)?.id ?? state.snapshot?.active_space_id;
    if (spaceId) void props.store.openSession(spaceId, sessionId);
  }

  async function sendSteer(event: SubmitEvent) {
    event.preventDefault();
    const text = steer().trim();
    if (text && (await action("steer", { text }))) setSteer("");
  }

  async function copyReport() {
    try {
      await navigator.clipboard.writeText(report() ?? "");
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setError("Clipboard unavailable. Export the report instead.");
    }
  }

  function exportReport() {
    const list = sources()
      .map((citation, index) => `${index + 1}. ${citation.title || citation.url} — ${citation.url}`)
      .join("\n");
    const value = `${report() ?? ""}${list ? `\n\n## Sources\n\n${list}\n` : ""}`;
    const slug =
      (displayTopic() || props.sessionId || "report")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 60) || "report";
    const url = URL.createObjectURL(new Blob([value], { type: "text/markdown;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `research-${slug}.md`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <section class="workspace-page research-page">
      <Show when={error()}>
        <p class="error-banner" role="alert">
          {error()}
        </p>
      </Show>
      <Show
        when={hasRun() && !fresh()}
        fallback={
          <div class="research-start">
            <div class="research-hero">
              <span class="research-glyph">
                <Icon name="research" size={24} />
              </span>
              <h1>Deep research</h1>
              <p>Dugix maps the topic, plans an approach, reads sources in parallel, checks every citation, and writes you a report.</p>
            </div>
            <Show when={runningElsewhere()}>
              {(active) => (
                <button type="button" class="research-live-banner" onClick={() => openPast(active().id)}>
                  <span class="spinner" />
                  <span>
                    Research in progress: <strong>{active().title}</strong>
                  </span>
                  <Icon name="chevron" size={14} class="row-caret" />
                </button>
              )}
            </Show>
            <form class="research-ask" onSubmit={(event) => void start(event)}>
              <label class="visually-hidden" for="research-topic">
                Start research
              </label>
              <textarea
                id="research-topic"
                rows="2"
                value={topic()}
                placeholder="What should Dugix research?"
                onInput={(event) => setTopic(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
                    event.preventDefault();
                    void start();
                  }
                }}
              />
              <div class="research-ask-bar">
                <label class="research-option">
                  <input
                    type="checkbox"
                    role="switch"
                    class="switch"
                    checked={gated()}
                    onChange={(event) => setGated(event.currentTarget.checked)}
                  />
                  <span>Let me approve the plan first</span>
                </label>
                <button class="primary" type="submit" disabled={busy() || !topic().trim()}>
                  <Show when={busy()} fallback="Start">
                    Starting…
                  </Show>
                </button>
              </div>
            </form>
            <div class="suggestions research-examples">
              <For each={examples}>
                {(example, index) => (
                  <button type="button" style={{ "animation-delay": `${index() * 40}ms` }} onClick={() => setTopic(example)}>
                    {example}
                  </button>
                )}
              </For>
            </div>
            <Show when={past().length}>
              <div class="research-past">
                <h2 class="section-title">Recent research</h2>
                <For each={past()}>
                  {(entry) => (
                    <button type="button" class="research-past-row" onClick={() => openPast(entry.id)}>
                      <Icon name="research" size={15} />
                      <span>{entry.title || "Untitled research"}</span>
                      <Icon name="chevron" size={14} class="row-caret" />
                    </button>
                  )}
                </For>
              </div>
            </Show>
            <Show when={fresh() && hasRun()}>
              <button type="button" class="link-button research-back" onClick={() => setFresh(false)}>
                Back to {displayTopic() || "the current research"}
              </button>
            </Show>
          </div>
        }
      >
        <header class="research-head">
          <div class="research-title">
            <span class={`research-status ${status()}`} role="status">
              <Show when={status() === "running"}>
                <span class="spinner" />
              </Show>
              {status() === "running"
                ? "Researching"
                : status() === "waiting"
                  ? "Waiting for you"
                  : status() === "error"
                    ? "Failed"
                    : status() === "done"
                      ? "Complete"
                      : "Stopped"}
            </span>
            <h1>{displayTopic() || "Research"}</h1>
          </div>
          <div class="page-actions">
            <Show when={projection().running}>
              <button disabled={busy()} onClick={() => void action("stop", {})}>
                <Icon name="stop" size={12} filled />
                Stop research
              </button>
            </Show>
            <IconButton label="Open the conversation" tip="Open in chat" icon="chat" onClick={() => props.router.go("chat")} />
            <IconButton
              label="New research"
              icon="plus"
              onClick={() => {
                setTopic("");
                setFresh(true);
              }}
            />
          </div>
        </header>

        <Show when={projection().error}>
          {(message) => (
            <p class="error-banner" role="alert">
              Research failed: {message()}
            </p>
          )}
        </Show>

        <Show when={projection().gate}>
          {(gate) => (
            <GatePanel
              gate={gate()}
              questions={projection().questions}
              busy={busy()}
              onAnswer={(text) => action("answer", { text })}
            />
          )}
        </Show>

        <Show when={report()}>
          {(value) => (
            <article class="research-report">
              <div class="report-bar">
                <span class="eyebrow">Report</span>
                <div class="report-tools">
                  <IconButton
                    label={copied() ? "Copied" : "Copy report"}
                    icon={copied() ? "check" : "copy"}
                    onClick={() => void copyReport()}
                  />
                  <button class="report-export" onClick={exportReport}>
                    <Icon name="files" size={14} />
                    Export markdown
                  </button>
                </div>
              </div>
              <div class="report-body">
                <MarkdownContent content={value()} />
              </div>
            </article>
          )}
        </Show>

        <Show when={sources().length}>
          <section class="research-sources" aria-label="Sources">
            <h2 class="section-title">
              Sources <span class="count">{sources().length}</span>
            </h2>
            <div class="source-grid">
              <For each={sources()}>
                {(citation, index) => (
                  <a
                    class="source-card"
                    href={citation.url}
                    target="_blank"
                    rel="noreferrer"
                    style={{ "animation-delay": `${Math.min(index(), 12) * 25}ms` }}
                  >
                    <span class="source-index">{index() + 1}</span>
                    <span class="source-text">
                      <strong>{citation.title || hostOf(citation.url)}</strong>
                      <small>{hostOf(citation.url)}</small>
                    </span>
                    <Icon name="external" size={13} class="source-out" />
                  </a>
                )}
              </For>
            </div>
          </section>
        </Show>

        <Show
          when={projection().running || !report()}
          fallback={
            <details class="research-activity">
              <summary>
                <Icon name="chevron" size={13} class="activity-caret" />
                How Dugix researched this
              </summary>
              <Stepper steps={steps()} />
            </details>
          }
        >
          <section class="research-progress" aria-label="Progress" aria-live="polite">
            <Stepper steps={steps()} waitingStep={waitingStep()} />
          </section>
        </Show>

        <Show when={projection().running}>
          <form class="research-steer" onSubmit={(event) => void sendSteer(event)}>
            <label class="visually-hidden" for="research-steer">
              Steer this research
            </label>
            <Icon name="sparkle" size={15} />
            <input
              id="research-steer"
              value={steer()}
              onInput={(event) => setSteer(event.currentTarget.value)}
              placeholder="Steer it: “also look at…”, “skip vendor blogs”…"
            />
            <button class="primary" disabled={busy() || !steer().trim()}>
              Queue steer
            </button>
          </form>
          <Show when={projection().steers.length}>
            <div class="steer-chips" aria-label="Queued steering">
              <For each={projection().steers}>{(text) => <span class="badge muted">{text}</span>}</For>
            </div>
          </Show>
        </Show>
      </Show>
    </section>
  );
}

function Stepper(props: { steps: Step[]; waitingStep?: string }) {
  return (
    <ol class="stepper">
      <For each={props.steps}>
        {(step) => {
          const isWaiting = () => props.waitingStep === step.id;
          return (
            <li class={`step ${step.state}`} classList={{ waiting: isWaiting() }}>
              <span class="step-dot" aria-hidden="true">
                <Show when={step.state === "done" && !isWaiting()}>
                  <Icon name="check" size={12} />
                </Show>
                <Show when={step.state === "error"}>
                  <Icon name="close" size={11} />
                </Show>
              </span>
              <div class="step-body">
                <div class="step-line">
                  <strong>{step.label}</strong>
                  <Show when={step.progress}>
                    {(progress) => (
                      <span class="step-count">
                        {progress().done}/{progress().total}
                      </span>
                    )}
                  </Show>
                </div>
                <p>{step.entries.at(-1)?.detail || step.hint}</p>
                <Show when={step.progress}>
                  {(progress) => (
                    <div class="meter">
                      <span style={{ width: `${Math.min(100, (progress().done / Math.max(1, progress().total)) * 100)}%` }} />
                    </div>
                  )}
                </Show>
                <Show when={step.entries.length > 1}>
                  <details class="step-more">
                    <summary>{step.entries.length} updates</summary>
                    <ul>
                      <For each={step.entries}>
                        {(entry) => (
                          <li classList={{ [entry.state]: true }}>
                            <span>{entry.label}</span>
                            {entry.detail}
                          </li>
                        )}
                      </For>
                    </ul>
                  </details>
                </Show>
              </div>
            </li>
          );
        }}
      </For>
    </ol>
  );
}

function GatePanel(props: { gate: Gate; questions: string[]; busy: boolean; onAnswer: (text: string) => Promise<boolean> }) {
  const [answer, setAnswer] = createSignal("");
  const phase = createMemo(() => Object.keys(props.gate.phase)[0] ?? "Clarify");
  const plan = createMemo(() => "Approve" in props.gate.phase);
  const rework = createMemo(() => ("Approve" in props.gate.phase ? props.gate.phase.Approve.rework : false));
  const send = async (text: string) => {
    if (await props.onAnswer(text)) setAnswer("");
  };
  return (
    <article class="research-gate" aria-label={plan() ? "Approve the research plan" : "Questions before research"}>
      <div class="gate-head">
        <Icon name={plan() ? "check" : "help"} size={16} />
        <div>
          <h2>{plan() ? (rework() ? "Review the revised plan" : "Review the plan") : "A few questions first"}</h2>
          <p>{plan() ? "Approve it to start searching, or say what to change." : "Your answers shape what Dugix looks for."}</p>
        </div>
      </div>
      <Show when={props.questions.length}>
        <ol class="gate-questions">
          <For each={props.questions}>{(question) => <li>{question}</li>}</For>
        </ol>
      </Show>
      <textarea
        aria-label={`${phase()} response`}
        value={answer()}
        onInput={(event) => setAnswer(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && answer().trim()) void send(answer());
        }}
        placeholder={plan() ? "Optional: what should change?" : "Answer in your own words…"}
      />
      <div class="gate-actions">
        <Show when={!plan()}>
          <button type="button" disabled={props.busy} onClick={() => void send("")}>
            Skip
          </button>
        </Show>
        <Show when={plan()}>
          <button class="primary" disabled={props.busy} onClick={() => void send(answer().trim() || "approve")}>
            {answer().trim() ? "Send changes" : "Approve plan"}
          </button>
        </Show>
        <Show when={!plan()}>
          <button class="primary" disabled={props.busy || !answer().trim()} onClick={() => void send(answer())}>
            Send response
          </button>
        </Show>
      </div>
    </article>
  );
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}
