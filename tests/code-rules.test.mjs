// assess.js codeRules: the arithmetic MaasTrials does in code, detected the same way in both repositories.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import { test } from "node:test";

const ctx = { globalThis: {} }; ctx.globalThis = ctx;
vm.runInNewContext(readFileSync(new URL("../assess.js", import.meta.url), "utf8"), ctx);
const A = ctx.TrialSchemaAssess;
const { cases } = JSON.parse(readFileSync(new URL("../prompts/code-rules-cases.json", import.meta.url), "utf8"));

test("code rules match the shared cases", () => {
  for (const c of cases) assert.deepEqual([...A.codeRules(c)], c.rules, c.clarified_text);
});

test("needs_code on a criterion MaasTrials already computes becomes in_code", async () => {
  const env = { trials: [{ id: "T", criteria: [{ id: "C", kind: "inclusion", clarified_text: cases[0].clarified_text }] }] };
  const pack = { visit_date: "2026-11-16", cases: [{ case_id: "x", trial_id: "T", criterion_id: "C", split: "dev", scenario: "s" }] };
  const results = { cases: [{ case_id: "x", trial_id: "T", criterion_id: "C", split: "dev", correct: false, expected: "pass", predicted: "fail", reasoning: "r" }] };
  const out = await A.proposeFixes(env, pack, results, async () => ({ action: "needs_code", code_rule: "EQD2" }), { fix_system: "s" });
  assert.equal(out[0].action, "in_code");
  assert.deepEqual([...out[0].rules], ["dose"]);
});
