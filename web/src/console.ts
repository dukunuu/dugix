/** Typed shapes for the host's `/v1/console/*` surface (newer hosts only). */

export interface CommandEntry { name: string; desc: string; aliases?: string[] }
export interface CommandCatalog { commands: CommandEntry[]; skills: CommandEntry[] }

export interface TreeSession { id: string; title: string; slug: string | null; kind: string; created_at?: string }
export interface TreeSpace { id: string; name: string; active: boolean; created_at?: string; sessions: TreeSession[] | null }

export interface ConsoleState {
  work_mode: "chat" | "agent";
  workspace_root: string | null;
  reply_style: string;
  reply_styles: string[];
  verbosity: string;
  training: boolean;
  incognito: boolean;
  remote_images: boolean;
  cache_lifetime: string;
  cache_long_openai: boolean;
  queued: string[];
  context_used: number;
  context_limit: number | null;
  skill_armed: string | null;
  keymap?: string;
  /** Harpoon slots 1–9 as session ids, shared with the terminal. */
  harpoon?: (string | null)[];
  motion?: boolean;
  local?: { provider: string; endpoint: string } | null;
  approval?: { tool: string; action: string; summary: string; class: string | null; detail: string | null; allow_session: boolean; connector: boolean } | null;
}

export interface RichModel {
  id: string;
  name: string;
  wire_id?: string;
  backend: string;
  context_length: number | null;
  favorite: boolean;
  images?: boolean;
  efforts?: string[];
  effort?: string | null;
  pricing?: { prompt: number; completion: number } | null;
}

export interface JobSpec {
  kind: "agent" | "research" | string;
  topic: string | null;
  name: string;
  prompt: string;
  root: string;
  mode: string;
  trigger_kind: string;
  interval_minutes: number;
  run_at: string | null;
  stop_command: string | null;
  max_iters: number;
  max_cost_usd: number;
  max_wall_minutes: number;
  notify: string;
}
export interface JobRun { id: string; started_at: string; finished_at: string | null; status: string; iters: number; cost_usd: number; branch: string | null; summary: string }
export interface JobRow { id: string; space_id: string; session_id: string; owned: boolean; enabled: boolean; last_run_at: string | null; spec: JobSpec; runs: JobRun[] }

export interface ConnectorTool { name: string; title: string | null; description: string; words: string; read_only: boolean; policy: string | null }
export interface ConnectorRow { name: string; target: string; remote: boolean; enabled: boolean; status: string; detail: string; tool_count: number; skipped: string[]; server_name: string | null; tools: ConnectorTool[] }

export interface MemoryFact { id: string; text: string; updated_at: string }
export interface MemoryChapter { id: string; title: string; description: string; pinned: boolean; shared_with: unknown; updated_at: string; facts: MemoryFact[] }

export interface HarnessRow { tool: string; action: string; error_kind: string; count: number; last_at: string; last_session_id: string }
export interface Harness { since: string; calls: number; failures: number; rows: HarnessRow[] }

export interface LibraryEntry { kind: string; path: string; title: string; modified: string; count: number; design: string | null }

export interface AgentRow { id: number; name: string; session_id: string; title: string; role: string | null; home: string; manual: boolean; state: string; uptime_secs: number; last_line: string; branch: string | null }

export interface RunResult { command: unknown; frontend: boolean }

export function defaultJobSpec(kind: "agent" | "research", root: string): JobSpec {
  return { kind, topic: kind === "research" ? "" : null, name: "", prompt: "", root, mode: "agent", trigger_kind: kind === "research" ? "interval" : "until_done", interval_minutes: 1440, run_at: null, stop_command: null, max_iters: 5, max_cost_usd: 1, max_wall_minutes: 30, notify: "always" };
}

/** `openrouter:anthropic/claude-sonnet-4` → backend label and short name. */
export function splitModelId(id: string): { backend: string; wire: string } {
  const index = id.indexOf(":");
  return index > 0 ? { backend: id.slice(0, index), wire: id.slice(index + 1) } : { backend: "", wire: id };
}

export function shortModelName(model: { id: string; name?: string } | undefined, fallback = "Choose model"): string {
  if (!model) return fallback;
  const name = model.name && model.name !== model.id ? model.name : splitModelId(model.id).wire;
  return name.replace(/^[^:]+:\s*/, "").split("/").pop() ?? name;
}

export function formatContext(tokens: number | null | undefined): string {
  if (!tokens) return "";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 ? 1 : 0)}M`;
  return `${Math.round(tokens / 1000)}K`;
}

export function relativeTime(value: string | null | undefined): string {
  if (!value) return "";
  const at = Date.parse(value);
  if (Number.isNaN(at)) return value;
  const seconds = Math.round((Date.now() - at) / 1000);
  const units: [number, Intl.RelativeTimeFormatUnit][] = [[60, "second"], [60, "minute"], [24, "hour"], [7, "day"], [4.35, "week"], [12, "month"], [Number.POSITIVE_INFINITY, "year"]];
  let amount = -seconds;
  for (const [step, unit] of units) {
    if (Math.abs(amount) < step) return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(Math.round(amount), unit);
    amount /= step;
  }
  return value;
}
