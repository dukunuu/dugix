import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/* A real `dugix host` for browser tests: throwaway HOME and working
 * directory, local inference pointed at a stub OpenAI-compatible server that
 * replies with the terminal's own panel gallery, and the built web client. */

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const TOKEN = "live-e2e-token";

/** DUGIX_BIN, else the workspace's debug build when one exists. */
export function hostBinary(): string | undefined {
  if (process.env.DUGIX_BIN) return process.env.DUGIX_BIN;
  for (const candidate of [join(repo, "target/debug/dugix"), resolve(repo, "../../target/debug/dugix")]) if (existsSync(candidate)) return candidate;
  return undefined;
}

export function galleryPrograms(): string[] {
  const source = readFileSync(join(repo, "crates/tui/src/interactive/gallery_tests.rs"), "utf8");
  return [...source.matchAll(/r#"(root = Panel[\s\S]*?)"#/g)].map((match) => match[1]);
}

export function galleryReply(): string {
  const panels = galleryPrograms().slice(0, 6).map((program) => `\`\`\`dugix-ui\n${program}\n\`\`\``).join("\n\n");
  return `Here are the panels you asked for.\n\n${panels}\n\nAll set.`;
}

export interface LiveHost { base: string; home: string; work: string; stop: () => void; log: () => string; api: (path: string, init?: RequestInit) => Promise<Response> }

/** `providerLines` are extra `[provider]` entries, e.g. a real key for a real-model run. */
export async function startHost(binary: string, providerLines = ""): Promise<LiveHost> {
  const home = mkdtempSync(join(tmpdir(), "dugix-live-"));
  const work = join(home, "work");
  mkdirSync(work, { recursive: true });
  const stub: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      if (request.url?.endsWith("/models")) { response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify({ object: "list", data: [{ id: "stub-model", object: "model" }] })); return; }
      const payload = body ? JSON.parse(body) as { stream?: boolean } : {};
      if (!payload.stream) { response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify({ id: "x", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Panel gallery" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })); return; }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const text = galleryReply();
      for (let at = 0; at < text.length; at += 400) response.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: text.slice(at, at + 400) }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 900, total_tokens: 1000 } })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((done) => stub.listen(0, "127.0.0.1", () => done()));
  const stubPort = (stub.address() as { port: number }).port;
  const config = process.platform === "darwin" ? join(home, "Library/Application Support/dugix") : join(home, ".config/dugix");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "config.toml"), `[provider]\nhost_token = "${TOKEN}"\n${providerLines}\n[local]\nprovider = "lmstudio"\nendpoint = "http://127.0.0.1:${stubPort}/v1"\nlist_command = ["echo", "stub-model"]\n`);
  const data = process.platform === "darwin" ? config : join(home, ".local/share/dugix");
  const decks = join(data, "spaces/default/files/decks");
  mkdirSync(decks, { recursive: true });
  cpSync(join(repo, "crates/core/tests/fixtures/deck/classic.deck.json"), join(decks, "classic.deck.json"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = `http://127.0.0.1:${port}`;
  const host: ChildProcess = spawn(binary, ["host", "--port", String(port), "--no-sleep-guard"], {
    cwd: work,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"), DUGIX_WEB_DIR: join(repo, "web/dist"), OPENROUTER_API_KEY: "", OPENAI_API_KEY: "", OPENCODE_API_KEY: "", MISTRAL_API_KEY: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  host.stdout?.on("data", (chunk) => { log += chunk; });
  host.stderr?.on("data", (chunk) => { log += chunk; });
  const stop = () => { host.kill(); stub.close(); rmSync(home, { recursive: true, force: true }); };
  for (let tries = 0; tries < 200; tries++) {
    try { if ((await fetch(`${base}/.well-known/dugix`)).ok) return { base, home, work, stop, log: () => log, api: (path, init = {}) => fetch(`${base}${path}`, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...init.headers } }) }; } catch { /* still starting */ }
    await new Promise((done) => setTimeout(done, 100));
  }
  stop();
  throw new Error(`host did not start:\n${log}`);
}
