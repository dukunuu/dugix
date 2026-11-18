# Browser automation: Jev and Gemini Decision 1

Research checked 2026-11-12. This is a design investigation, not an implemented
feature or a benchmark of either provider. Sources below are first-party docs.

## Finding

The relevant products are **TypeSafe AI's Jev** and Google's **Gemini Decision 1**,
released through the **Gemini Decisions API** on November 11, 2026. The latter is
not Gemini Computer Use. Both are plausible decision modules inside browser
workflows; neither supplies a browser runtime or replaces a general-purpose
planner and text generator. [1][2][3][4]

## Jev

TypeSafe's current model is `jev-1.14.0`, released October 14, 2026. It takes text
and images and answers Choice, Score, Noul (yes/no), and Box questions. It does
not natively accept audio or video. Published pricing is $0.042 per million
input tokens, with output tokens free. Its standard limits are 64k tokens per
request and 32k per question; larger context requires an explicit opt-in header
and the vendor warns that accuracy and latency worsen. [1]

Jev keeps outputs within defined types/candidates rather than generating prose.
That fits selecting an existing DOM element, classifying page state, checking a
postcondition, and routing a workflow. Its own architecture guide recommends
ordinary software control flow with narrow model judgments, not handing the
model unrestricted control. [2]

Images and Box are explicitly **not production-ready** in the current docs.
They require `TypeSafe-Danger-Zone-Images: true`. Box produces normalized image
edges, not a guaranteed usable click target. It always returns a box, even if
the target is absent, so pair localization with a separate presence question.
For a browser MVP, DOM/accessibility references should remain the default. [5][6]

TypeSafe documents failures on arithmetic, dates, indirection, irrelevant context,
choice ordering, and adversarial content. A schema-valid result can still be
wrong. In particular, its docs state that hostile input can steer a judgment;
it must not become the sole authorization mechanism. [7]

Its `confidence` is not simply an independent probability of correctness:
Choice confidence is derived from the top probability and candidate count.
Noul returns its probability without a separate confidence field. Preserve
provider-specific semantics rather than treating all confidence fields as
interchangeable. [8]

## Gemini Decision 1

Google announced the model and endpoint on November 11, 2026. It supports shared
input containing text, images, audio, video, and PDFs, with yes/no (`noul`),
closed-set choice, and rubric score questions. Up to 1,000 independent questions
can share one request; each choice has 2–255 options, within a total 262,144-token
context. It produces no generated text tokens. [3][4][9]

Published paid pricing is $0.10 per million input tokens across supported
modalities. Shared input is billed once per request, plus each question's own
instructions/criteria. There is no context cache across requests. Tokenization
and image accounting differ between providers, so the posted token prices alone
do not establish end-to-end workflow cost. [4][10]

Google reports 150–250 ms end-to-end latency (50–100 ms model compute), with
nearly flat latency across 1–100 questions in the reported conditions up to 16k
input tokens. These are vendor measurements, not measurements from dugix and
not a latency guarantee for every input size or location. [3]

The model card explicitly marks **computer use, function calling, text generation,
and thinking unsupported**. An application can still map a decision such as
`click_candidate_12` to a browser action in its own code. This is not native
computer-use execution or arbitrary argument generation. Google's Decisions API
guide recommends the Interactions API instead when tool calls with arguments,
generated text, or multi-step reasoning are needed. [4][9]

The endpoint is `POST https://generativelanguage.googleapis.com/v1beta/decisions`.
It is a distinct typed-decision protocol, not an ordinary OpenAI-wire chat
completion. Google also documents adversarial-input risks and recommends extra
checks or human review for consequential actions. [4]

## Proposed dugix design (inference/recommendation)

Build browser execution independently of a particular model:

1. A visible, isolated Playwright browser with a dedicated user profile.
2. The session's model plans work and generates free-form text/arguments.
3. Code enumerates stable, observation-scoped DOM/accessibility candidates.
4. An optional, explicitly enabled decision module answers narrow questions:
   which candidate fits, whether a dialog is present, whether a step succeeded,
   or whether to escalate. Start with existing session-model calls as a baseline;
   add Jev/Google only if measured gains justify another provider.
5. Deterministic permission checks and user approval govern execution, regardless
   of a model's confidence. Serialize browser mutations and reject stale refs.
6. Verify results from fresh browser state; stop or escalate on uncertainty.

A small typed interface could accept `state + questions` and return answers,
full distributions, provider/version identity, usage, and cost. Jev and Google
would have separate HTTP adapters. Do not expose these as ordinary chat models
or silently send authenticated browser content to a second provider.

Existing leverage in the repository:

- `crates/core/src/tools.rs`: `ToolExecutor`, `Effect`, and `Approver` seams.
- `crates/core/src/connectors/exec.rs`: existing approval/dispatch patterns.
- `crates/core/src/connectors/results.rs`: image result rendering; currently
  persists images under space files, unsuitable unchanged for ephemeral captures.
- `crates/core/src/provider/openrouter.rs`: tool-result image injection.

Suggested first experiment: compare the session-model baseline with Jev and
Gemini Decision 1 on the same local fixture pages and bounded candidate sets.
Measure completed workflows, wrong-action rate, abstention, calibration, p50/p95
latency, and total cost including planner fallbacks. Include absent targets,
ambiguous labels, stale observations, and prompt-injection fixtures. Browser
fixtures and provider-response replays must be hermetic; live provider evaluation
is a separate opt-in run. No comparative quality claim is established by this
research alone.

## Public benchmarks (follow-up, 2026-11-12)

### Google-published head-to-head

The November 11 launch includes a table comparing Gemini Decision 1, Jev 1.14,
GPT-6 Luna Decisions, and Gemini 3.5 Flash-Lite. This is **Google's evaluation**,
not an independent reproduction. The chart labels most scores Top-1 accuracy,
with exceptions explicitly marked. Selected results: [3][11]

| Metric | Gemini Decision 1 | Jev 1.14 |
| --- | ---: | ---: |
| JevBench, public split | 92.2% | 90.0% |
| Mind2Web Multimodal | 86.2% | 86.8% |
| When2Call | 79.9% | 82.0% |
| Top-1 ECE, seven shared evals (lower is better) | 0.0250 | 0.0494 |
| Total price, seven shared evals | $0.88 | $0.68 |

The same shared-suite price is $4.14 for Gemini 3.5 Flash-Lite. Those are costs
for the reported evaluation suite, **not prices per completed browser task**.
The chart's footnote says refusals, safety blocks, and unaccepted requests count
as incorrect. It does not provide enough protocol detail on its own to reproduce
the reported Mind2Web score as a standard browser-agent leaderboard result.

Multimodal-Mind2Web's public dataset contains per-action screenshots, HTML, target
elements and operations. Static action prediction must not be interpreted as
successful completion of entire live-browser workflows. When2Call tests when to
call tools, ask for missing information, or decline unavailable tool use. [12][13]

### Independent decision evaluations

JevBench by Benchmark Heaven publishes accuracy, calibration, latency and cost,
with public code/data and sealed cases. Its maintainers explicitly warn that
sealed inputs prevent complete independent reruns, latency depends on location
and runtime, and scoring definitions have changed across versions. Pin the
release and task cohort before comparing numbers. There are several unrelated
projects named JevBench; their scores are not interchangeable. [14]

Other public evaluations include Leanmcp's typed-decision framework (which has
public datasets and predictions) and Praveenrajus/jev-bench (human-labelled
classification data including human vote distributions). These are useful
independent checks, but they are not end-to-end browser evaluations. [15][16]

### End-to-end browser evaluation

- **WebArena-Verified:** 812 audited tasks, a 258-task hard subset, deterministic
  evaluators using responses/network traces, and self-hostable browser sites.
  This is a strong reproducible choice for evaluating a dugix browser tool. [17]
- **Online-Mind2Web:** 300 tasks across 136 real websites, public tasks and
  leaderboard. This tests live-site behavior, but sites/tasks change and the
  automatic judge is imperfect; pin task versions and audit outcomes. [18]
- **BrowserGym / AgentLab:** a shared execution/evaluation framework supporting
  WebArena-Verified, VisualWebArena, WorkArena and others. It is a harness, not
  itself a model score. [19]

**Evidence limit:** The sources examined do not establish fewer browser turns or
lower total tokens for a planner-plus-Jev/Gemini-Decision agent at matched task
success. Decision latency/price and per-action accuracy are encouraging, but a
controlled end-to-end comparison must include planner calls, retries, fallback
calls, screenshot/DOM input, failed runs and total cost per successful task.

## Sources

1. TypeSafe, current models: https://docs.typesafe.ai/models
2. TypeSafe, architecture guidance: https://docs.typesafe.ai/concepts/how-to-build-with-system-one
3. Google, launch announcement (2026-11-11): https://blog.google/innovation-and-ai/technology/developers-tools/gemini-decisions-api/
4. Google, Decisions API guide: https://aistudio.google.com/docs/decisions-api
5. TypeSafe, images and experimental status: https://docs.typesafe.ai/images
6. TypeSafe, Box semantics and missing-target caveat: https://docs.typesafe.ai/primitives/box
7. TypeSafe, documented failure modes: https://docs.typesafe.ai/model-jaggedness
8. TypeSafe, confidence semantics: https://docs.typesafe.ai/confidence
9. Google, Gemini Decision 1 model card: https://aistudio.google.com/docs/models/gemini-decision-1
10. Google, decision pricing: https://aistudio.google.com/docs/pricing#gemini-decision
11. Google, launch benchmark table: https://storage.googleapis.com/gweb-uniblog-publish-prod/images/gemini-decision__benchmarks__tab.width-1200.format-webp_3LrengT.webp
12. OSU NLP Group, Multimodal-Mind2Web dataset: https://huggingface.co/datasets/osunlp/Multimodal-Mind2Web
13. NVIDIA, When2Call dataset: https://huggingface.co/datasets/nvidia/When2Call
14. Benchmark Heaven, JevBench code and methodology: https://github.com/fstandhartinger/jevbench
15. Leanmcp, typed-decision evaluation framework: https://github.com/Leanmcp/jevbench
16. Praveenrajus, human-labelled decision evaluation: https://huggingface.co/datasets/Praveenrajus/jev-bench
17. ServiceNow, WebArena-Verified: https://github.com/ServiceNow/webarena-verified
18. OSU NLP Group, Online-Mind2Web: https://github.com/OSU-NLP-Group/Online-Mind2Web
19. ServiceNow, BrowserGym: https://github.com/ServiceNow/BrowserGym
