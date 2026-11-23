import { expect, test } from "@playwright/test";
import { isAmbientStatus } from "../src/status";

test("embeddings progress stays quiet while embeddings errors still surface", () => {
  for (const quiet of [
    "embeddings: probing…",
    "embeddings: OpenRouter · google/gemini-embedding-2 · 3072d · images",
    "embeddings: :https://openrouter.ai/api/v1 · google/gemini-embedding-2 · 3072d · images",
    "embeddings: local · embeddinggemma-2 · 768d · text only · indexing notes.md (4 files remaining)",
    "embeddings: backend changed, will retry",
  ]) expect(isAmbientStatus(quiet), quiet).toBe(true);
  for (const quiet of ["response complete", "model: local:stub-model", "model: openai:gpt-5 — type a message, /model to change", "new chat — send a message to start it", "loading models…  (/model to pick, /help for commands)"]) expect(isAmbientStatus(quiet), quiet).toBe(true);
  for (const loud of ["model fetch failed: 401", "response stopped", "embeddings: unauthorized", "embeddings: not reachable — is `ollama serve` running?", "Copied conversation.", "research started"]) expect(isAmbientStatus(loud), loud).toBe(false);
});

test("host status lines get a tone and tidy text", async () => {
  const { classifyStatus } = await import("../src/status");
  expect(classifyStatus("✓ research ready: batteries")).toEqual({ tone: "success", text: "Research ready: batteries" });
  expect(classifyStatus("!vim needs a terminal · run it outside dugix")).toEqual({ tone: "error", text: "Vim needs a terminal · run it outside dugix" });
  expect(classifyStatus("model fetch failed: 401").tone).toBe("error");
  expect(classifyStatus("could not index notes.pdf: bad xref").tone).toBe("error");
  expect(classifyStatus("loading models…  (/model to pick, /help for commands)").tone).toBe("progress");
  expect(classifyStatus("swarm: starting…").tone).toBe("progress");
  expect(classifyStatus("prompt refreshed · next request rebuilds the cache").tone).toBe("success");
  expect(classifyStatus("Copied the last reply.").tone).toBe("success");
  expect(classifyStatus("nothing to undo — no agent file changes in this session")).toEqual({ tone: "info", text: "Nothing to undo — no agent file changes in this session" });
});
