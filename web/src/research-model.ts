import type { Citation, Gate, PlanQuestion, ResearchEvent, ResearchSnapshot, ResearchStage } from "./types";

/* Pure research projection: no Solid, no DOM, so it unit-tests under Node. */

export type StepState = "pending" | "active" | "done" | "error";
export interface Entry { label: string; state: StepState; detail: string }
export interface Step { id: string; label: string; hint: string; state: StepState; entries: Entry[]; progress?: { done: number; total: number } }

/** The pipeline's stages in order; the host labels each update with one of these names. */
const pipeline: { id: string; label: string; hint: string; match: RegExp }[] = [
  { id: "survey", label: "Survey", hint: "Mapping the landscape", match: /survey/i },
  { id: "plan", label: "Plan", hint: "Drafting a research plan", match: /plan/i },
  { id: "search", label: "Search", hint: "Reading sources in parallel", match: /search/i },
  { id: "synthesize", label: "Synthesize", hint: "Combining what was found", match: /synth/i },
  { id: "review", label: "Review", hint: "Checking coverage and contradictions", match: /critic|resolver/i },
  { id: "verify", label: "Verify", hint: "Checking every citation", match: /verif/i },
  { id: "write", label: "Write", hint: "Writing the report", match: /writ|report/i },
];

/** "done — landscape mapped" → done + "landscape mapped". */
function parseDetail(detail: string): { state: StepState; text: string } {
  const match = detail.match(/^\s*(working|done|error)\s*[—–-]\s*(.*)$/is);
  if (!match) {
    if (/^(done|complete)/i.test(detail)) return { state: "done", text: detail };
    if (/^(error|failed)/i.test(detail)) return { state: "error", text: detail };
    return { state: "active", text: detail };
  }
  const word = match[1].toLowerCase();
  return { state: word === "done" ? "done" : word === "error" ? "error" : "active", text: match[2] };
}

function splitReportError(raw: string | null): { report: string | null; error: string | null } {
  if (raw && /^research failed:\s*/i.test(raw)) {
    const detail = raw.replace(/^research failed:\s*/i, "").trim();
    return { report: null, error: detail || "Research failed." };
  }
  return { report: raw, error: null };
}

/** Fold the flat stage list into the fixed pipeline, so progress reads top to bottom. */
export function researchSteps(stages: ResearchStage[], finished: boolean, running = !finished): Step[] {
  const buckets = pipeline.map(() => [] as Entry[]);
  let last = 0;
  for (const stage of stages) {
    if (/^steer/i.test(stage.label)) continue;
    if (/^sub-agent\s+\d+$/i.test(stage.label)) continue;
    if (/^research$/i.test(stage.label) && /stopped/i.test(stage.detail)) continue;
    const parsed = parseDetail(stage.detail);
    const index = pipeline.findIndex((step) => step.match.test(stage.label));
    const at = index >= 0 ? index : last;
    last = Math.max(last, at);
    buckets[at].push({ label: stage.label, state: parsed.state, detail: parsed.text });
  }
  const furthest = buckets.reduce((max, entries, index) => entries.length ? index : max, -1);
  return pipeline.map((step, index) => {
    const entries = buckets[index];
    const hasActive = entries.some((entry) => entry.state === "active");
    const hasDone = entries.some((entry) => entry.state === "done");
    const hasError = entries.some((entry) => entry.state === "error");
    let state: StepState = "pending";
    if (furthest === -1) {
      if (running && !finished && index === 0) state = "active";
    } else if (finished) {
      state = hasError && !hasDone ? "error" : "done";
    } else if (entries.length) {
      if (hasError && !hasActive && !hasDone) state = "error";
      else if (hasActive) state = running ? "active" : "pending";
      else state = "done";
    } else if (index < furthest) {
      state = "done";
    }

    const totals = new Map<string, number>();
    let numberedDone = 0;
    for (const entry of entries) {
      const match = entry.label.match(/^(?:(.*)\s+)?(\d+)\/(\d+)\s*$/);
      if (!match) continue;
      const batchKey = (match[1] ?? "").trim().toLowerCase();
      const batchTotal = Number(match[3]);
      totals.set(batchKey, Math.max(totals.get(batchKey) ?? 0, batchTotal));
      if (entry.state === "done") numberedDone++;
    }
    const total = [...totals.values()].reduce((sum, count) => sum + count, 0);
    const progress = total > 0 ? { done: Math.min(numberedDone, total), total } : undefined;
    return { id: step.id, label: step.label, hint: step.hint, state, entries, progress };
  });
}

export function mergeResearch(
  snapshot: ResearchSnapshot | undefined,
  event: ResearchEvent | undefined,
  sessionId: string,
): {
  session_id: string;
  topic: string;
  stages: ResearchStage[];
  gate: Gate | null;
  steers: string[];
  report: string | null;
  error: string | null;
  citations: Citation[];
  running: boolean;
  questions: string[];
} {
  const base = snapshot ?? { session_id: sessionId, topic: "", stages: [], gate: null, steers: [], report: null, citations: [], running: false };
  const initial = splitReportError(base.report);
  const initialError = initial.error ?? ("error" in base ? (base as { error?: string | null }).error ?? null : null);
  const resolvedId = base.session_id || sessionId;
  if (!event) {
    return { ...base, session_id: resolvedId, report: initial.report, error: initialError, questions: base.gate?.questions ?? [] };
  }
  if ("Stage" in event) {
    if (/^sub-agent\s+\d+$/i.test(event.Stage.label)) {
      return { ...base, session_id: resolvedId, report: initial.report, error: initialError, questions: base.gate?.questions ?? [] };
    }
    const next = [...base.stages];
    const value = event.Stage;
    const index = next.findIndex((stage) => stage.label === value.label);
    if (index >= 0) next[index] = { ...next[index], detail: value.detail };
    else next.push(value);
    return {
      ...base,
      session_id: resolvedId,
      stages: next,
      report: initial.report,
      error: initialError,
      running: true,
      questions: base.gate?.questions ?? [],
    };
  }
  if ("SurveyReady" in event) {
    return {
      ...base,
      session_id: resolvedId,
      report: initial.report,
      error: initialError,
      gate: { session_id: sessionId, phase: { Clarify: { round: event.SurveyReady.round } }, questions: event.SurveyReady.questions },
      running: true,
      questions: event.SurveyReady.questions,
    };
  }
  if ("PlanReady" in event) {
    const questions = event.PlanReady.questions.map((question: PlanQuestion) => question.question);
    return {
      ...base,
      session_id: resolvedId,
      report: initial.report,
      error: initialError,
      gate: { session_id: sessionId, phase: { Approve: { rework: event.PlanReady.rework } }, questions },
      running: true,
      questions,
    };
  }
  if ("Done" in event) {
    let nextReport = initial.report;
    let nextError = initialError;
    const done = event.Done;
    if (typeof done === "string") {
      ({ report: nextReport, error: nextError } = splitReportError(done));
    } else if (done && typeof done === "object") {
      if ("Ok" in done && typeof done.Ok === "string") {
        nextReport = done.Ok;
        nextError = null;
      } else if ("Err" in done && typeof done.Err === "string") {
        nextReport = null;
        nextError = done.Err;
      }
    }
    return {
      ...base,
      session_id: resolvedId,
      gate: null,
      report: nextReport,
      error: nextError,
      running: false,
      questions: [],
    };
  }
  return { ...base, session_id: resolvedId, report: initial.report, error: initialError, questions: base.gate?.questions ?? [] };
}

export function mergeResearchEvents(
  snapshot: ResearchSnapshot | undefined,
  events: readonly (ResearchEvent | null)[],
  sessionId: string,
) {
  let current = mergeResearch(snapshot, undefined, sessionId);
  for (const event of events) {
    if (event === null) {
      current = { ...current, running: false, gate: null, questions: [] };
    } else {
      current = mergeResearch(current, event, sessionId);
    }
  }
  return current;
}
