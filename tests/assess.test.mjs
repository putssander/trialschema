// Assess & test (assess.js): classification parity with MaasTrials, case design and split, document checks,
// the full generate pipeline with a scripted model, results summary, fix proposals with the leak guard.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ctx = { console };
vm.createContext(ctx);
vm.runInContext(readFileSync(new URL("../assess.js", import.meta.url), "utf8"), ctx);
const A = ctx.TrialSchemaAssess;
const plain = v => JSON.parse(JSON.stringify(v));
const prompts = JSON.parse(readFileSync(new URL("../prompts/assess-prompts.json", import.meta.url), "utf8"));
for (const k of ["design_system", "writer_json_system", "label_system", "fix_system"]) assert.ok(prompts[k].length > 200, k);

const env = { routing_profile: { document_types: [{ id: "referral-letters" }, { id: "treatment-history" }] }, trials: [
  { id: "RISING", care_path_ids: ["glioma"], criteria: [
    { id: "INC-04", kind: "inclusion", assertion: "present", source_text: "EQD2 >= 47 Gy", clarified_text: "The prior treatment must have included radiotherapy with an EQD2 (alpha/beta = 2) of at least 47 Gy.", routing: { primary: ["treatment-history"] } },
    { id: "INC-05", kind: "inclusion", source_text: "18+", clarified_text: "Participant must be 18 years or older." },
    { id: "EXC-04", kind: "exclusion", source_text: "<3 wk", clarified_text: "Participant is excluded if the last re-resection was less than 3 weeks ago.", timing: { scope: "window", lookback: { value: 3, unit: "weeks", code: "wk" } } }] },
  { id: "CONRAD", care_path_ids: ["breast_cancer"], criteria: [
    { id: "EXC-02", kind: "exclusion", source_text: "x", clarified_text: "Participant is excluded if they have a prior history of other malignancies, except for basal cell carcinoma." }] }] };

// classification: same categories as MaasTrials tools/criteria_risk.py on these criteria
assert.equal(A.classify(env.trials[0].criteria[0]).question, "Q13_derived");
assert.equal(A.classify(env.trials[0].criteria[1]).question, "Q01_demographic");
assert.equal(A.classify(env.trials[0].criteria[2]).question, "Q10_time_window");
assert.equal(A.classify(env.trials[1].criteria[0]).question, "Q09_exception_list");
assert.deepEqual(plain(A.plan(env, { risks: ["high"] }).map(i => `${i.trial}/${i.criterion}`)), ["RISING/INC-04", "RISING/EXC-04", "CONRAD/EXC-02"]);

// case design: labels validated, dev/held-out alternate per criterion, dates inside the window
const item = A.plan(env, { only: ["RISING/INC-04"] })[0];
const cases = A.buildCases(item, [{ edge: "A b", label: "pass", scenario: "45 Gy / 15 x 3 Gy" }, { edge: "a_b", label: "fail", scenario: "x", doctype: "zz", days_before_visit: 999 },
  { label: "maybe", scenario: "y" }], new Date("2026-11-16T00:00:00Z"), 90, ["referral-letters", "treatment-history"]);
assert.deepEqual(plain(cases.map(c => [c.case_id, c.split])), [["P-RISING-INC-04-a_b", "dev"], ["P-RISING-INC-04-a_b_b", "heldout"]]);
assert.equal(cases[1].date, "2026-08-19");
assert.equal(cases[1].doctype, "referral-letters");

// document checks
const doc = t => ({ patient: { name: "J. Jansen" }, document: { title: "Brief", text: t }, evidence: ["45 Gy in 15 fracties"], absent_terms: [] });
const long = "Radiotherapie afdeling. ".repeat(20);
assert.deepEqual(plain(A.checkDocument({ label: "pass" }, doc(long + "Eerder 45 Gy in 15 fracties van 3 Gy."), ["RISING"])), []);
assert.match(A.checkDocument({ label: "pass" }, doc(long + "RISING studie"), ["RISING"]).join(";"), /mentions trial RISING/);
assert.match(A.checkDocument({ label: "unknown" }, { ...doc(long + "PSMA aangevraagd"), absent_terms: ["psma"] }, []).join(";"), /absent term/);

// full pipeline with a scripted model: one case is disputed by the blind label, one fails the checks every time
const scripted = async ({ task }) => {
  if (task.startsWith("design_")) return { scenarios: [
    { edge: "hypo_pass", label: "pass", scenario: "45 Gy in 15 fractions of 3 Gy in 2024", doctype: "treatment-history", days_before_visit: 10 },
    { edge: "hypo_fail", label: "fail", scenario: "34 Gy in 10 fractions of 3.4 Gy", doctype: "treatment-history", days_before_visit: 12 },
    { edge: "bad_doc", label: "pass", scenario: "x", doctype: "treatment-history" }] };
  if (task.startsWith("write")) return task.includes("bad_doc") ? { patient: { name: "X" }, document: { text: "te kort" }, evidence: ["x"] }
    : { patient: { name: "J. Jansen", sex: "M", birth_date: "1960-01-01", patient_number: "123" }, document: { title: "Overzicht", text: long + "Behandeling: 45 Gy in 15 fracties." }, evidence: ["45 Gy in 15 fracties"] };
  if (task.startsWith("label_")) return task.includes("hypo_fail") ? { label: "pass", reason: "disagrees" } : { label: "pass", reason: "ok" };
  return null;
};
const pack = await A.generateTests(env, scripted, prompts, { only: ["RISING/INC-04"], perCriterion: 3, visitDate: "2026-11-16" });
assert.equal(pack.format, "trialschema.testpack");
assert.deepEqual(plain(pack.cases.map(c => c.edge)), ["hypo_pass"]);
assert.deepEqual(plain(pack.dropped.map(d => d.case_id).sort()), ["P-RISING-INC-04-bad_doc", "P-RISING-INC-04-hypo_fail"]);
assert.match(pack.dropped.find(d => d.case_id.endsWith("bad_doc")).why, /too short/);

// results summary and fix proposals (with the leak guard)
const results = { cases: [
  { case_id: "P-RISING-INC-04-hypo_pass", trial_id: "RISING", criterion_id: "INC-04", split: "dev", expected: "pass", predicted: "fail", correct: false, reasoning: "45 below 47" },
  { case_id: "P-RISING-INC-04-x2", trial_id: "RISING", criterion_id: "INC-04", split: "heldout", expected: "fail", predicted: "fail", correct: true }] };
assert.deepEqual(plain(A.summarise(pack, results)), { "RISING/INC-04": { dev: { n: 1, wrong: 1 }, heldout: { n: 1, wrong: 0 } } });
const fixes = await A.proposeFixes(env, pack, results, async () => ({ action: "wording", guidance: "Compute EQD2 = D x (d + 2) / 4; 50 Gy in 25 x 2 Gy gives 50 Gy.", reason: "use EQD2" }), prompts);
assert.equal(fixes[0].action, "wording");
assert.equal(A.applyEntry(env, "RISING/INC-04", fixes[0].entry).trials[0].criteria[0].guidance.startsWith("Compute EQD2"), true);
assert.equal(env.trials[0].criteria[0].guidance, undefined);                         // input untouched
const leaky = await A.proposeFixes(env, pack, results, async () => ({ action: "wording", guidance: "behandeling 45 gy in 15 fractions of 3 gy in 2024 counts" }), prompts);
assert.equal(leaky[0].action, "rejected");
const code = await A.proposeFixes(env, pack, results, async () => ({ action: "needs_code", code_rule: "compute EQD2 in code" }), prompts);
assert.equal(code[0].action, "in_code");                                              // MaasTrials computes EQD2 in code
const noRule = JSON.parse(JSON.stringify(env)); noRule.trials[0].criteria[0].clarified_text = "Prior radiotherapy dose high enough.";
assert.equal((await A.proposeFixes(noRule, pack, results, async () => ({ action: "needs_code", code_rule: "x" }), prompts))[0].action, "needs_code");
// change log per criterion: versions, test entries without duplicates, effect of the latest change, markdown
const c0 = { id: "INC-04", source_text: "EQD2 >= 47 Gy", clarified_text: "EQD2 of at least 47 Gy." };
const v0 = A.versionOf(c0);
assert.equal(A.versionOf({ ...c0 }), v0);
assert.notEqual(A.versionOf({ ...c0, guidance: "Compute EQD2." }), v0);
const res0 = { model: "gemma4-12b", run_at: "2026-12-02T20:00:00Z", pack_fingerprint: "p1", cases: [
  { case_id: "a", trial_id: "RISING", criterion_id: "INC-04", split: "dev", correct: false },
  { case_id: "b", trial_id: "RISING", criterion_id: "INC-04", split: "heldout", correct: false },
  { case_id: "c", trial_id: "RISING", criterion_id: "INC-04", split: "heldout", correct: true }] };
let h = A.addEntry([], A.testEntry(c0, res0, "RISING/INC-04", { cases: [] }));
h = A.addEntry(h, A.testEntry(c0, res0, "RISING/INC-04", { cases: [] }));          // same pack, model, version: once
assert.equal(h.length, 1);
assert.deepEqual(plain(h[0].heldout), { n: 2, wrong: 1 });
const ch = A.changeEntry(c0, { guidance: "Compute EQD2 = D x (d + 2) / 4." }, { reason: "use EQD2", basedOn: { model: "gemma4-12b" } });
assert.equal(ch.version_before, v0);
assert.deepEqual(Object.keys(ch.fields), ["guidance"]);
h = A.addEntry(h, ch);
assert.equal(A.effect(h).delta, undefined);                                          // changed, not retested yet
const c1 = { ...c0, guidance: "Compute EQD2 = D x (d + 2) / 4." };
const res1 = { ...res0, run_at: "2026-12-03T20:00:00Z", pack_fingerprint: "p1", cases: res0.cases.map(x => ({ ...x, correct: true })) };
h = A.addEntry(h, A.testEntry(c1, res1, "RISING/INC-04", { cases: [] }));
const ef = A.effect(h);
assert.deepEqual(plain(ef.delta), { heldout: -1, total: -2, before: "2 of 3", after: "0 of 3" });
const md = A.changelogMarkdown({ trials: [{ id: "RISING", criteria: [{ ...c1, extensions: { [A.HISTORY_KEY]: h } }] }] });
assert.match(md, /## RISING\/INC-04/);
assert.match(md, /Effect of the latest change:\*\* 2 of 3 → 0 of 3 wrong/);
assert.match(md, /guidance: ~~—~~ → Compute EQD2/);
// tests use routed document types only; failures without a routed document are routing, not wording
assert.deepEqual(plain(A.routedTypes({ routing: { primary: ["treatment-history"], fallback: [] } }, ["referral-letters", "treatment-history"])), ["treatment-history"]);
assert.deepEqual(plain(A.routedTypes({ routing: { primary: [] } }, ["referral-letters"])), ["referral-letters"]);
const unr = await A.proposeFixes(env, pack, { cases: [{ case_id: "x", trial_id: "RISING", criterion_id: "INC-04", split: "dev", correct: false,
  reasoning: "No routed document provided relevant information." }] }, async () => { throw new Error("must not ask"); }, prompts);
assert.equal(unr[0].action, "routing");
console.log("assess tests passed");
