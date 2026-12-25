import assert from "node:assert/strict";
import test from "node:test";
import { resolveModelFamily } from "./modelIdentity.ts";

test("resolveModelFamily identifies Gemini and its codenames cleanly", () => {
  for (const name of [
    "gemini-2.5-pro",
    "gemma-3-27b",
    "Gemini 4 Neon",
    "Gemini Neon",
    "gemini-4-hydrogen",
    "Gemini Carbon",
    "carbon",
    "Gemini Helium",
    "helium",
    "argon",
    "atria",
  ]) {
    const fam = resolveModelFamily(name);
    assert.equal(fam.id, "gemini", name);
    assert.equal(fam.colorVar, "var(--model-gemini)", name);
  }
  // Token boundary guard: unrelated custom identifiers containing a codename substring stay fallback.
  assert.equal(resolveModelFamily("my-neon-sign").id, "fallback");
  assert.equal(resolveModelFamily("hydrocarbon-model").id, "fallback");
});

test("resolveModelFamily routes grok-build and grok variants to grok instead of cursor", () => {
  for (const name of ["grok-3", "grok-code-fast-1", "grok-build-0.1", "grok_build_0.1"]) {
    assert.equal(resolveModelFamily(name).id, "grok");
  }
  for (const name of ["cursor-small", "composer-1", "auto"]) {
    assert.equal(resolveModelFamily(name).id, "cursor");
  }
});

test("resolveModelFamily prioritizes raw model identity over custom display label and preserves o1/o3/o4 bounds", () => {
  assert.equal(resolveModelFamily("claude-opus-4-6", "My Custom Fast Alias").id, "claude");
  assert.equal(resolveModelFamily("o3-mini").id, "openai");
  assert.equal(resolveModelFamily("o1").id, "openai");
  assert.equal(resolveModelFamily("foo-bar-foo123").id, "fallback");
  assert.equal(resolveModelFamily("kimi-k2.5").id, "kimi");
  assert.equal(resolveModelFamily("deepseek-r1").id, "deepseek");
  assert.equal(resolveModelFamily("qwen3-coder").id, "qwen");
  assert.equal(resolveModelFamily("glm-4.7").id, "glm");
});

test("resolveModelFamily recognizes Claude codenames (fable/mythos) and normalizes codename modifiers", () => {
  for (const name of [
    "fable",
    "mythos",
    "mythos-preview",
    "mythos[1m]",
    "fable[200k]",
    "vertex/mythos@20260401[1m] (thinking)",
    "bedrock:us.mythos-4[200k] (high)",
    "openrouter/fable@20260301 (medium)",
  ]) {
    const fam = resolveModelFamily(name);
    assert.equal(fam.id, "claude", name);
    assert.equal(fam.colorVar, "var(--model-claude)", name);
  }

  for (const name of [
    "neon[1m]",
    "hydrogen[200k]",
    "carbon@20260401",
    "helium (high)",
    "argon (low)",
    "atria (medium)",
    "neon (xhigh)",
    "carbon (thinking)",
    "vertex/neon@20260401[1m] (xhigh)",
    "openrouter:hydrogen[200k]@001 (thinking)",
    "Orchestrator (Carbon) (high)",
    "Worker (Neon-EAP)[1m]",
    "neon-max",
    "neon (max)",
    "hydrogen_max",
  ]) {
    const fam = resolveModelFamily(name);
    assert.equal(fam.id, "gemini", name);
    assert.equal(fam.colorVar, "var(--model-gemini)", name);
  }

  // Token boundaries & provider-scoped auto must not falsely match.
  assert.equal(resolveModelFamily("mythoscore-1").id, "fallback");
  assert.equal(resolveModelFamily("fabled-llm").id, "fallback");
  assert.equal(resolveModelFamily("openrouter/auto").id, "fallback");
});
