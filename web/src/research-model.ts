import type { Citation, Gate, PlanQuestion, ResearchEvent, ResearchSnapshot, ResearchStage } from "./types";

/* Pure research projection: no Solid, no DOM, so it unit-tests under Node. */

export type StepState = "pending" | "active" | "done" | "error";
export interface Entry { label: string; state: StepState; detail: string }
export interface Step { id: string; label: string; hint: string; state: StepState; entries: Entry[]; progress?: { done: number; total: number } }

/** The pipeline's stages in order; the host labels each update with one of these names. */
const pipeline: { id: string; label: string; hint: string; match: RegExp }[] = [
  { id: "survey", label: "Survey", hint: "Mapping the landscape", match: /survey/i },
  { id: "plan", label: "Plan", hint: "Drafting a research plan", match: /plan|resolver/i },
  { id: "search", label: "Search", hint: "Reading sources in parallel", match: /search/i },
  { id: "synthesize", label: "Synthesize", hint: "Combining what was found", match: /synth/i },
  { id: "review", label: "Review", hint: "Checking coverage and contradictions", match: /critic/i },
  { id: "verify", label: "Verify", hint: "Checking every citation", match: /verif/i },
  { id: "write", label: "Write", hint: "Writing the report", match: /writ|report/i },
];

/** "done — landscape mapped" → done + "landscape mapped". */
function parseDetail(detail: string): { state: StepState; text: string } {
  const match = detail.match(/^\s*(working|done|error)\s*[—–-]\s*(.*)$/is);
  if (!match) return { state: /^(done|complete)/i.test(detail) ? "done" : "active", text: detail };
  const word = match[1].toLowerCase();
  return { state: word === "done" ? "done" : word === "error" ? "error" : "active", text: match[2] };
}

/** Fold the flat stage list into the fixed pipeline, so progress reads top to bottom. */
export function researchSteps(stages: ResearchStage[], finished: boolean): Step[] {
  const buckets = pipeline.map(() => [] as Entry[]);
  let last = 0;
  for (const stage of stages) {
    if (/^steer/i.test(stage.label)) continue;
    const parsed = parseDetail(stage.detail);
    const index = pipeline.findIndex((step) => step.match.test(stage.label));
    const at = index >= 0 ? index : last;
    last = Math.max(last, at);
    buckets[at].push({ label: stage.label, state: parsed.state, detail: parsed.text });
  }
  const furthest = buckets.reduce((max, entries, index) => entries.length ? index : max, -1);
  return pipeline.map((step, index) => {
    const entries = buckets[index];
    let state: StepState = "pending";
    if (finished && furthest >= 0) state = "done";
    else if (entries.some((entry) => entry.state === "error") && !entries.some((entry) => entry.state === "active")) state = "error";
    else if (entries.length) state = entries.some((entry) => entry.state === "active") || index === furthest ? (entries.every((entry) => entry.state === "done") && index < furthest ? "done" : entries.every((entry) => entry.state === "done") && index === furthest ? "done" : "active") : "done";
    else if (index < furthest) state = "done";
    if (finished && entries.some((entry) => entry.state === "error")) state = "error";
    const totals = entries.map((entry) => entry.label.match(/(\d+)\/(\d+)\s*$/)).filter(Boolean) as RegExpMatchArray[];
    const progress = totals.length ? { done: entries.filter((entry) => entry.state === "done").length, total: Math.max(...totals.map((match) => Number(match[2]))) } : undefined;
    return { id: step.id, label: step.label, hint: step.hint, state, entries, progress };
  });
}

export function mergeResearch(snapshot: ResearchSnapshot | undefined, event: ResearchEvent | undefined, sessionId: string): { topic: string; stages: ResearchStage[]; gate: Gate | null; steers: string[]; report: string | null; citations: Citation[]; running: boolean; questions: string[] } {
  const base = snapshot ?? { session_id: sessionId, topic: "", stages: [], gate: null, steers: [], report: null, citations: [], running: false };
  if (!event) return { ...base, questions: base.gate?.questions ?? [] };
  if ("Stage" in event) {
    const next = [...base.stages]; const value = event.Stage; const index = next.findIndex((stage) => stage.label === value.label);
    if (index >= 0) next[index] = { ...next[index], detail: value.detail }; else next.push(value);
    return { ...base, stages: next, running: true, questions: [] };
  }
  if ("SurveyReady" in event) return { ...base, gate: { session_id: sessionId, phase: { Clarify: { round: event.SurveyReady.round } } }, running: true, questions: event.SurveyReady.questions };
  if ("PlanReady" in event) return { ...base, gate: { session_id: sessionId, phase: { Approve: { rework: event.PlanReady.rework } } }, running: true, questions: event.PlanReady.questions.map((question: PlanQuestion) => question.question) };
  if ("Done" in event) return { ...base, gate: null, report: typeof event.Done === "string" ? event.Done : base.report, running: false, questions: [] };
  return { ...base, questions: base.gate?.questions ?? [] };
}
