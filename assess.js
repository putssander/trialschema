/* TrialSchema — Assess & test: be ahead of the errors a local model makes on a criterion.
 *
 * From the criterion text alone (no patient data): classify the question a criterion asks, let a frontier model design
 * test scenarios with expected labels, write a short synthetic document per scenario, check it, label it blind, and
 * keep only cases where both labels agree. The result is a TEST PACK that MaasTrials runs on the production model
 * (harness/testpack.py); its TEST RESULTS come back, and the frontier model proposes fixes for the criteria that failed.
 * The trial officer accepts or rejects each proposal.
 *
 * Pure functions with an injected ask({system, user, task}) -> parsed JSON, so the same code runs in the browser
 * (assess-ui.js, with the app's OpenAI or Copilot connection) and headless (tools/assess-run.mjs, tests).
 * Prompts: prompts/assess-prompts.json, shared with MaasTrials harness/optimise.py.
 *
 * Test pack (format "trialschema.testpack" 1.0):
 *   { format, format_version, generated_at, schema_fingerprint, visit_date, lookback_days, language, model,
 *     cases: [{ case_id, trial_id, criterion_id, question, failure_mode, edge, label, split, scenario, care_path,
 *               doctype, date, patient, document: {title, text}, evidence: [quote], absent_terms: [term],
 *               blind: {label, reason} }],
 *     dropped: [{ case_id, why }] }
 * Test results (format "trialschema.testresults" 1.0, written by MaasTrials):
 *   { format, format_version, pack_fingerprint, schema_fingerprint, model, run_at,
 *     cases: [{ case_id, trial_id, criterion_id, split, expected, predicted, correct, reasoning }] }
 */
(function (root) {
  "use strict";

  const ERRORS = {
    E1_absence_as_evidence: ["absence taken as evidence", "answers pass/fail although the documents do not address the question (silence, or only related facts: another test, the other side, a family member)"],
    E2_abstain_when_answerable: ["abstains although answerable", "answers unknown although the documents settle it, typically when the answer needs combining facts or mapping a value onto a code set"],
    E3_negation: ["negation missed", "a negated statement (no PET-CT performed, M0, never irradiated) is not used as the answer"],
    E4_date_arithmetic: ["date arithmetic", "the interval between an event date and the visit is computed or compared wrongly"],
    E5_history_vs_current: ["history vs current", "a past event is taken as current (or the reverse), or a recent letter's history section is ignored"],
    E6_exception_logic: ["exception missed", "an excepted condition (e.g. basal cell carcinoma, cured > 5 years) is still counted as excluding, or an exception is applied that does not fit"],
    E7_compound_logic: ["AND/OR logic", "one branch of an AND is taken as enough, or an OR is required in full; conditions per subgroup are mixed up"],
    E8_code_set: ["code-set membership", "a stage or grade is wrongly placed inside/outside a list or range (cT1-4N0-2b, pT2-4, WHO 1, Masaoka IVb)"],
    E9_plan_vs_done: ["plan vs done", "a planned, requested or recommended item is counted as done (or a decision as not made)"],
    E10_derived_value: ["derived value", "a value must be computed or counted (EQD2, number of nodes, PSA trend, weeks after surgery) and the computation is skipped or wrong"],
    E11_scale_unit: ["scale or unit", "an equivalent unit or another scale (KPS vs WHO/ECOG, ng/mL vs ug/L) is not converted"],
  };

  const QUESTIONS = {
    Q01_demographic: ["demographic threshold", "age or sex", [], "low"],
    Q02_measure: ["score or measurement threshold", "performance score or a lab value or size against a threshold", ["E11_scale_unit", "E5_history_vs_current", "E1_absence_as_evidence"], "low"],
    Q03_diagnosis: ["diagnosis or histology", "has a given disease, histology, grade or subtype", ["E1_absence_as_evidence", "E8_code_set"], "low"],
    Q04_code_set: ["stage or grade from a list", "TNM/pT/Masaoka/grade inside a set or range", ["E8_code_set", "E2_abstain_when_answerable", "E7_compound_logic"], "low"],
    Q05_biomarker: ["biomarker status", "receptor, HPV/p16, mutation positive or negative", ["E1_absence_as_evidence", "E3_negation", "E7_compound_logic"], "low"],
    Q06_no_spread: ["no spread / negative finding", "no metastases, no nodes: needs staging that was done", ["E1_absence_as_evidence", "E3_negation"], "medium"],
    Q07_procedure_done: ["procedure or test done", "a scan, operation, biopsy, marker or score exists / was performed", ["E9_plan_vs_done", "E3_negation", "E1_absence_as_evidence"], "medium"],
    Q08_prior_history: ["prior treatment or history", "previously treated / history of", ["E5_history_vs_current", "E1_absence_as_evidence"], "low"],
    Q09_exception_list: ["exception list", "excluded unless one of the listed exceptions applies", ["E6_exception_logic", "E5_history_vs_current", "E4_date_arithmetic"], "high"],
    Q10_time_window: ["time since an event", "an event less/more than N days/weeks/months/years ago", ["E4_date_arithmetic", "E1_absence_as_evidence"], "high"],
    Q11_decision_plan: ["decision, plan or indication", "MDT recommends, indication for, planned, intended", ["E9_plan_vs_done", "E1_absence_as_evidence"], "medium"],
    Q12_compound: ["compound or conditional", "several conditions joined by and/or, or different rules per subgroup", ["E7_compound_logic", "E2_abstain_when_answerable"], "high"],
    Q13_derived: ["derived value", "a value must be computed, counted or compared over time", ["E10_derived_value", "E2_abstain_when_answerable"], "high"],
    Q14_condition: ["condition or contraindication", "pregnancy, contraindication, comorbidity, implant", ["E1_absence_as_evidence"], "low"],
  };

  // Same rules, same order as MaasTrials tools/criteria_risk.py (first match wins).
  const RULES = [
    ["manifest fact", (c, t) => (c.extensions || {})["org.maastrials.method"] === "manifest_fact_first"
      || (/\b(age|years of age|years or older|older than \d+ years)\b/.test(t) && t.includes("year") && t.length < 200 && !/ago|since|before|within/.test(t)), "Q01_demographic"],
    ["performance scale", (c, t) => /performance|karnofsky|ecog|\bwho (ps|status)/.test(t), "Q02_measure"],
    ["exception", (c, t) => /\bexcept|other than|excluding\b|unless\b/.test(t), "Q09_exception_list"],
    ["computed", (c, t) => /eqd2|count of|number of|consecutive|rising|fev1|dlco|within \d+ weeks after/.test(t), "Q13_derived"],
    ["window", (c, t) => (c.timing || {}).scope === "window"
      || /(less|more) than \d+ (day|week|month|year)s? (ago|before)|within (the )?(last )?\d+ (day|week|month|year)|no more than \d+ days before|\d+ (months|weeks|years) since/.test(t), "Q10_time_window"],
    ["compound", (c, t) => (t.match(/\b(and|or|either|after radical|after non-radical|if inoperable)\b/g) || []).length >= 4
      || /; .*(must|and)|either .* or|after .* surgery: .*after/.test(t), "Q12_compound"],
    ["biomarker", (c, t) => /hpv|p16|her2|oestrogen|estrogen|\(er\)|\ber[+-]|receptor|brca|chek2|pole|mutation|translocation|hr-positive/.test(t), "Q05_biomarker"],
    ["measurement", (c, t) => ["comparison", "range"].includes((c.constraint || {}).kind) && !/\bage\b|years/.test(t), "Q02_measure"],
    ["stage code set", (c, t) => /\b[cyp]?t[0-4x]|\bn[0-3x]\b|n0-\d|\bm[01]\b.*stage|stage (i|ii|iii|iv)|masaoka|grade [123]|who grade|gleason/.test(t)
      && !/distant metastases|no metastases/.test(t), "Q04_code_set"],
    ["decision/plan", (c, t) => /\bmdt\b|recommend|indicat|planned|intended|referred for|consider.* feasible|want to be treated|qualify for/.test(t), "Q11_decision_plan"],
    ["no spread", (c, t) => /metasta|lymph node|nodal|\bm1\b|\bn0\b|residual|unifocal|margin|washings/.test(t), "Q06_no_spread"],
    ["procedure done", (c, t) => /performed|available|must have had|underwent|placed|biopsy must|was done|were not proven|treated with|surgery/.test(t), "Q07_procedure_done"],
    ["prior history", (c, t) => (c.timing || {}).scope === "ever" || /prior|previous|history of|previously/.test(t), "Q08_prior_history"],
    ["condition", (c, t) => /pregnan|contraindication|implant|prosthes|disease|airway|tracheostomy|claustrophobia/.test(t), "Q14_condition"],
  ];

  function classify(c) {
    const forced = (c.extensions || {})["org.maastrials.question"];
    if (QUESTIONS[forced]) return { question: forced, rule: "set by hand", risk: QUESTIONS[forced][3] };
    const t = `${c.clarified_text || ""} ${c.source_text || ""}`.toLowerCase();
    for (const [name, test, q] of RULES) if (test(c, t)) return { question: q, rule: name, risk: QUESTIONS[q][3] };
    return { question: "Q03_diagnosis", rule: "default", risk: "low" };
  }

  // ---------- arithmetic MaasTrials does in code (same detection as trialmatch/dose.py, counting.py, timing.py) ----------
  // Shared cases: prompts/code-rules-cases.json (tested in both repositories).
  const NUM = "(\\d+(?:[.,]\\d+)?)";
  const OPS = [["at least|minimum( of)?|no less than|≥|>=", ">="],
    ["at most|maximum( of)?|no more than|no greater than|not more than|up to|≤|<=", "<="],
    ["more than|greater than|above|over|exceed\\w*|>", ">"], ["less than|below|under|<", "<"]];
  const AB = new RegExp("(?:α|alpha|a)\\s*/\\s*(?:β|beta|b)\\s*(?:=|:|of|van)?\\s*" + NUM, "i");

  function codeRules(c) {
    const ext = c.extensions || {};
    const text = c.clarified_text || c.source_text || "";
    const out = [];
    const dose = ext["org.maastrials.dose"] || (/\b(EQD2|BED)\b/i.test(text) && AB.test(text) &&
      OPS.some(([w]) => new RegExp(`(?:${w})\\s*${NUM}\\s*Gy`, "i").test(text)));
    if (dose) out.push("dose");
    const count = ext["org.maastrials.count"] || (/\b(count|number) of\b/i.test(c.clarified_text || "") &&
      OPS.some(([w]) => new RegExp(`(?:${w})\\s*(\\d+)(?!\\d|[.,]\\d)`, "i").test(c.clarified_text || "")));
    if (count) out.push("count");
    if ((c.timing || {}).scope === "window") out.push("window");
    return out;
  }
  const CODE_RULE_TEXT = { dose: "the dose (EQD2/BED) is computed in code", count: "the count is compared with the limit in code",
    window: "elapsed times are computed in code and the window is checked in code" };

  const LABELS = ["pass", "fail", "unknown"];
  const iso = d => d.toISOString().slice(0, 10);
  const dmy = d => `${String(d.getUTCDate()).padStart(2, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${d.getUTCFullYear()}`;
  const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
  const parseDate = s => new Date(`${s}T00:00:00Z`);

  function timingText(c, visit) {
    const tm = c.timing || {};
    if (tm.scope === "window" && tm.lookback) return `time window: ${tm.lookback.value} ${tm.lookback.unit} before the visit (${dmy(visit)})`;
    return { current: "current state at the visit", ever: "any time in the patient's history" }[tm.scope] || "no explicit time window";
  }

  function criterionBlock(c, visit) {
    const lines = [`Criterion ${c.id} (${c.kind}): ${c.clarified_text || c.source_text}`,
      `Source wording: ${c.source_text || "-"}`,
      `Polarity: concerns the ${c.assertion === "absent" ? "ABSENCE" : "presence"} of the concept`,
      `Time frame: ${timingText(c, visit)}`];
    if (c.constraint) lines.push(`Constraint: ${JSON.stringify(c.constraint)}`);
    if (c.guidance) lines.push(`Guidance: ${c.guidance}`);
    return lines.join("\n");
  }

  function trialsOf(envelope) { return (envelope && envelope.trials) || []; }
  function critOf(envelope, tid, cid) {
    const t = trialsOf(envelope).find(x => x.id === tid);
    return t && (t.criteria || []).find(c => c.id === cid);
  }

  function plan(envelope, { only = null, risks = ["high"] } = {}) {
    const out = [];
    for (const t of trialsOf(envelope)) {
      if (t.enabled === false) continue;
      for (const c of t.criteria || []) {
        if (c.enabled === false) continue;
        const k = classify(c), key = `${t.id}/${c.id}`;
        if (only ? !only.includes(key) : !risks.includes(k.risk)) continue;
        out.push({ trial: t.id, criterion: c.id, question: k.question, rule: k.rule, risk: k.risk,
          failure_modes: QUESTIONS[k.question][2].length ? QUESTIONS[k.question][2] : ["E1_absence_as_evidence"],
          care_path: (t.care_path_ids || ["unknown"])[0] });
      }
    }
    return out;
  }

  // Tests use only the document types the criterion is routed to: a document of another type is never shown to the
  // model for this criterion, so such a test would measure routing, not wording (found in the first evaluation).
  function routedTypes(c, doctypes) {
    const r = c && c.routing ? [...(c.routing.primary || []), ...(c.routing.fallback || [])] : [];
    const ok = r.filter(d => !doctypes.length || doctypes.includes(d));
    return ok.length ? [...new Set(ok)] : doctypes;
  }

  function designPrompt(item, c, visit, n, doctypes) {
    const modes = item.failure_modes.filter(m => ERRORS[m]).map(m => `- ${m}: ${ERRORS[m][0]}: ${ERRORS[m][1]}`).join("\n");
    doctypes = routedTypes(c, doctypes);
    const routed = (c.routing && c.routing.primary) || [];
    const q = QUESTIONS[item.question];
    return `${criterionBlock(c, visit)}\n\nQuestion category: ${q[0]} (${q[1]})\nLikely failure modes:\n${modes}\n\n`
      + `Visit (screening) date: ${dmy(visit)}. Documents must be dated within the 90 days before the visit.\n`
      + `Document types (use only these; the criterion is checked in these alone): ${routed.filter(d => doctypes.includes(d)).concat(doctypes.filter(d => !routed.includes(d))).join(", ")}\n\n`
      + `Write ${n} scenarios. JSON: {"scenarios": [{"edge": "short_snake_case_name", "failure_mode": "one of the failure-mode keys above", `
      + `"label": "pass|fail|unknown", "scenario": "facts for the writer", "doctype": "one of the document types", "days_before_visit": 3-60}]}`;
  }

  const splitOf = i => (i % 2 === 0 ? "dev" : "heldout");

  function buildCases(item, scenarios, visit, lookback, doctypes) {
    const out = [], seen = new Set();
    (Array.isArray(scenarios) ? scenarios : []).forEach((s, i) => {
      if (!s || !LABELS.includes(s.label) || !String(s.scenario || "").trim()) return;
      let edge = String(s.edge || `case${i}`).toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || `case${i}`;
      while (seen.has(edge)) edge += "_b";
      seen.add(edge);
      const dt = doctypes.includes(s.doctype) ? s.doctype : (doctypes[0] || "referral-letters");
      const days = Math.max(1, Math.min(lookback - 1, parseInt(s.days_before_visit, 10) || 10));
      out.push({ case_id: `P-${item.trial}-${item.criterion}-${edge}`, trial_id: item.trial, criterion_id: item.criterion,
        question: item.question, failure_mode: s.failure_mode || null, edge, label: s.label, split: splitOf(out.length),
        scenario: String(s.scenario).trim(), care_path: item.care_path, doctype: dt, date: iso(addDays(visit, -days)) });
    });
    return out;
  }

  function writerPrompt(cs, c, { language = "Dutch", visit }) {
    return `${criterionBlock(c, visit)}\n\nTest case ${cs.case_id}\nExpected label: ${cs.label}\nScenario: ${cs.scenario}\n`
      + `Document type: ${cs.doctype}; document date: ${dmy(parseDate(cs.date))}; visit date: ${dmy(visit)}\n`
      + `Care path: ${cs.care_path}\nLanguage of the document: ${language}`;
  }

  const norm = s => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
  const FORBIDDEN = ["eligib", "inclusion criteri", "exclusion criteri", "clinical trial", "studie", "trial ", "inclusiecriter", "exclusiecriter"];

  function checkDocument(cs, w, trialIds) {
    const p = [];
    const text = String((w && w.document && w.document.text) || "");
    const low = text.toLowerCase();
    if (text.length < 300) p.push(`document too short (${text.length} characters; write 400-1,200)`);
    if (text.length > 2500) p.push(`document too long (${text.length} characters; write 400-1,200)`);
    for (const t of trialIds) if (new RegExp(`\\b${t.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(low)) p.push(`mentions trial ${t}`);
    for (const f of FORBIDDEN) if (low.includes(f)) p.push(`uses forbidden word '${f.trim()}'`);
    if (cs.label === "unknown") {
      const terms = ((w && w.absent_terms) || []).filter(x => String(x).trim());
      if (!terms.length) p.push("unknown case without absent_terms");
      for (const t of terms) if (norm(text).includes(norm(t))) p.push(`absent term '${t}' appears in the document`);
    } else {
      const ev = ((w && w.evidence) || []).filter(x => String(x).trim());
      if (!ev.length) p.push("no evidence quote");
      else if (!ev.some(q => norm(text).includes(norm(q)))) p.push("no evidence quote appears verbatim in the document");
    }
    if (!w || !w.patient || !w.patient.name) p.push("patient details missing");
    return p;
  }

  function labelPrompt(c, visit, cs) {
    return `${criterionBlock(c, visit)}\nVisit (screening) date: ${dmy(visit)}\n\nDocument (${cs.doctype}, ${dmy(parseDate(cs.date))}):\n${cs.document.text}`;
  }

  async function pool(items, n, fn) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
      while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
    }));
    return out;
  }

  function fingerprint(s) {                       // FNV-1a, enough to tell versions apart
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, "0");
  }

  async function generateTests(envelope, ask, prompts, opts = {}) {
    const { only = null, risks = ["high"], perCriterion = 6, visitDate = iso(new Date()), lookback = 90, language = "Dutch",
      concurrency = 3, onProgress = () => {}, model = "" } = opts;
    const visit = parseDate(visitDate);
    const doctypes = ((envelope.routing_profile || {}).document_types || []).map(d => d.id).filter(Boolean);
    const dts = doctypes.length ? doctypes : ["referral-letters"];
    const trialIds = trialsOf(envelope).map(t => t.id);
    const items = plan(envelope, { only, risks });
    onProgress({ step: "plan", done: items.length, total: items.length });
    let done = 0;
    const designed = await pool(items, concurrency, async item => {
      const c = critOf(envelope, item.trial, item.criterion);
      const a = await ask({ system: prompts.design_system, user: designPrompt(item, c, visit, perCriterion, dts), task: `design_${item.trial}_${item.criterion}` });
      onProgress({ step: "design", done: ++done, total: items.length });
      return buildCases(item, a && a.scenarios, visit, lookback, routedTypes(c, dts));
    });
    const cases = designed.flat(), dropped = [];
    done = 0;
    await pool(cases, concurrency, async cs => {
      const c = critOf(envelope, cs.trial_id, cs.criterion_id);
      let w = null, problems = ["not written"];
      for (let attempt = 0; attempt < 3 && problems.length; attempt++) {
        const extra = attempt ? `\n\nProblems in your previous answer (fix every one):\n${problems.map(x => `- ${x}`).join("\n")}` : "";
        w = await ask({ system: prompts.writer_json_system, user: writerPrompt(cs, c, { language, visit }) + extra, task: `write${attempt}_${cs.case_id}` });
        problems = checkDocument(cs, w, trialIds);
      }
      if (problems.length) { cs.status = "dropped"; dropped.push({ case_id: cs.case_id, why: problems.join("; ") }); }
      else Object.assign(cs, { patient: w.patient, document: { title: String(w.document.title || ""), text: String(w.document.text) },
        evidence: w.evidence || [], absent_terms: w.absent_terms || [] });
      onProgress({ step: "write", done: ++done, total: cases.length });
    });
    const written = cases.filter(cs => cs.status !== "dropped");
    done = 0;
    await pool(written, concurrency, async cs => {
      const c = critOf(envelope, cs.trial_id, cs.criterion_id);
      const a = await ask({ system: prompts.label_system, user: labelPrompt(c, visit, cs), task: `label_${cs.case_id}` });
      cs.blind = { label: a && a.label, reason: a && a.reason };
      if (!a || a.label !== cs.label || a.unclear === true) {
        cs.status = "disputed";
        dropped.push({ case_id: cs.case_id, why: `blind label ${a && a.label} (${(a && a.reason) || "no reason"}) differs from designed ${cs.label}` });
      }
      onProgress({ step: "label", done: ++done, total: written.length });
    });
    const kept = cases.filter(cs => !cs.status);
    return { format: "trialschema.testpack", format_version: "1.0", generated_at: new Date().toISOString(),
      schema_fingerprint: fingerprint(JSON.stringify(trialsOf(envelope))), visit_date: visitDate, lookback_days: lookback,
      language, model, plan: items, cases: kept, dropped };
  }

  function summarise(pack, results) {
    const split = Object.fromEntries((pack.cases || []).map(c => [c.case_id, c.split]));
    const out = {};
    for (const r of (results && results.cases) || []) {
      const key = `${r.trial_id}/${r.criterion_id}`, s = r.split || split[r.case_id] || "dev";
      out[key] = out[key] || { dev: { n: 0, wrong: 0 }, heldout: { n: 0, wrong: 0 } };
      out[key][s].n++;
      if (!r.correct) out[key][s].wrong++;
    }
    return out;
  }

  function fixPrompt(c, visit, failing, passing) {
    const f = failing.map(x => `- scenario: ${x.scenario}\n  expected: ${x.expected}; the model answered: ${x.predicted}; its reasoning: ${x.reasoning || "-"}`).join("\n");
    const p = passing.slice(0, 6).map(x => `- ${x.scenario} (expected ${x.expected}, answered correctly)`).join("\n");
    return `${criterionBlock(c, visit)}\n\nCases the model got WRONG:\n${f}\n\nCases it got right (keep them right):\n${p || "-"}`;
  }

  const words = s => (String(s || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
  function sharesWords(a, b, n = 6) {
    const wa = words(a), wb = words(b), grams = new Set();
    for (let i = 0; i + n <= wb.length; i++) grams.add(wb.slice(i, i + n).join(" "));
    for (let i = 0; i + n <= wa.length; i++) if (grams.has(wa.slice(i, i + n).join(" "))) return true;
    return false;
  }
  const nums = s => new Set(String(s || "").match(/\d+(?:[.,]\d+)?/g) || []);

  function leaks(proposal, c, cases) {
    const text = ["clarified_text", "guidance"].map(k => proposal[k] || "").join(" ");
    if (!text.trim()) return null;
    const own = nums(JSON.stringify(c));
    const mine = [...nums(text)].filter(x => !own.has(x));
    for (const x of cases) {
      if (sharesWords(text, x.scenario) || (x.document && sharesWords(text, x.document.text))) return `copies wording of test case ${x.case_id}`;
      if (x.split === "heldout") {
        const hit = mine.filter(m => nums(x.scenario).has(m) && m.replace(/[.,]/g, "").length >= 2);
        if (hit.length) return `uses number(s) ${hit.join(", ")} from held-out case ${x.case_id}`;
      }
    }
    return null;
  }

  function proposalEntry(p) {
    const e = {};
    if (p.clarified_text) e.clarified_text = String(p.clarified_text);
    if (p.guidance) e.guidance = String(p.guidance);
    const tm = p.timing;
    if (tm && tm.scope === "window" && tm.lookback && typeof tm.lookback === "object") e.timing = tm;
    return e;
  }

  async function proposeFixes(envelope, pack, results, ask, prompts, { concurrency = 3, onProgress = () => {} } = {}) {
    const visit = parseDate(pack.visit_date);
    const byId = Object.fromEntries((pack.cases || []).map(c => [c.case_id, c]));
    const rows = ((results && results.cases) || []).map(r => ({ ...r, scenario: (byId[r.case_id] || {}).scenario || "",
      split: r.split || (byId[r.case_id] || {}).split || "dev" }));
    const unrouted = r => /no routed document|no document (was )?(provided|consulted)/i.test(r.reasoning || "");
    const failingKeys = [...new Set(rows.filter(r => r.split === "dev" && !r.correct).map(r => `${r.trial_id}/${r.criterion_id}`))];
    let done = 0;
    return pool(failingKeys, concurrency, async key => {
      const devWrong = rows.filter(r => `${r.trial_id}/${r.criterion_id}` === key && r.split === "dev" && !r.correct);
      if (devWrong.length && devWrong.every(unrouted)) {
        onProgress({ step: "fix", done: ++done, total: failingKeys.length });
        return { key, action: "routing", reason: "the model never saw the test document: it is of a type this criterion is not routed to (check the routing, or regenerate the tests)" };
      }
      const [tid, cid] = key.split("/");
      const c = critOf(envelope, tid, cid);
      const mine = rows.filter(r => `${r.trial_id}/${r.criterion_id}` === key && r.split === "dev");
      const a = await ask({ system: prompts.fix_system, user: fixPrompt(c, visit, mine.filter(r => !r.correct), mine.filter(r => r.correct)),
        task: `fix_${tid}_${cid}` }) || {};
      onProgress({ step: "fix", done: ++done, total: failingKeys.length });
      if (a.action === "needs_code" && !a.timing) {
        const rules = codeRules(c);
        if (rules.length) return { key, action: "in_code", rules, reason: `MaasTrials already handles this: ${rules.map(r => CODE_RULE_TEXT[r]).join("; ")}. Run the tests again with the current MaasTrials version.` };
        return { key, action: "needs_code", code_rule: a.code_rule || "", reason: a.reason || "" };
      }
      const entry = proposalEntry(a);
      if (!Object.keys(entry).length) return { key, action: "none", reason: a.reason || "no proposal" };
      const why = leaks(entry, c, (pack.cases || []).filter(x => x.trial_id === tid && x.criterion_id === cid));
      if (why) return { key, action: "rejected", reason: why, entry };
      return { key, action: "wording", entry, reason: a.reason || "" };
    });
  }

  function applyEntry(envelope, key, entry) {     // on a copy of an export envelope (headless use)
    const out = JSON.parse(JSON.stringify(envelope));
    const [tid, cid] = key.split("/");
    const c = critOf(out, tid, cid);
    if (!c) throw new Error(`criterion ${key} not found`);
    Object.assign(c, entry);
    return out;
  }

  // ---------- change log per criterion (stored in the criterion: extensions["org.trialschema.history"]) ----------
  const HISTORY_KEY = "org.trialschema.history";
  const WORDING = ["clarified_text", "guidance", "timing"];

  function versionOf(c) {                         // the wording the model sees; changes when any of it changes
    return fingerprint(JSON.stringify(WORDING.map(k => c[k] ?? null).concat([c.source_text || ""])));
  }

  function testEntry(c, results, key, pack) {
    const sum = summarise(pack || { cases: [] }, results)[key];
    if (!sum) return null;
    return { type: "test", at: results.run_at || new Date().toISOString(), model: results.model || "", version: versionOf(c),
      pack: results.pack_fingerprint || "", dev: sum.dev, heldout: sum.heldout };
  }

  function changeEntry(before, entry, { by = "Assess & test proposal", reason = "", basedOn = null } = {}) {
    const after = { ...before, ...entry };
    const fields = {};
    for (const k of WORDING) if (k in entry && JSON.stringify(before[k] ?? null) !== JSON.stringify(entry[k])) fields[k] = { before: before[k] ?? null, after: entry[k] };
    return { type: "change", at: new Date().toISOString(), by, reason, version_before: versionOf(before), version_after: versionOf(after),
      fields, based_on: basedOn };
  }

  function addEntry(history, e) {                 // no duplicate test entries for the same pack, model and version
    const h = Array.isArray(history) ? history.slice() : [];
    if (!e) return h;
    if (e.type === "test" && h.some(x => x.type === "test" && x.pack === e.pack && x.model === e.model && x.version === e.version)) return h;
    h.push(e);
    return h;
  }

  // Effect of the latest change: the last test before it against the first test after it (same model).
  function effect(history) {
    const h = Array.isArray(history) ? history : [];
    const ci = h.map(x => x.type).lastIndexOf("change");
    if (ci < 0) return null;
    const ch = h[ci];
    const before = h.slice(0, ci).reverse().find(x => x.type === "test" && x.version === ch.version_before);
    const after = h.slice(ci + 1).find(x => x.type === "test" && x.version === ch.version_after && (!before || x.model === before.model));
    if (!before || !after) return { change: ch, before: before || null, after: after || null };
    const wrong = t => t.dev.wrong + t.heldout.wrong, n = t => t.dev.n + t.heldout.n;
    return { change: ch, before, after, delta: { heldout: after.heldout.wrong - before.heldout.wrong, total: wrong(after) - wrong(before),
      before: `${wrong(before)} of ${n(before)}`, after: `${wrong(after)} of ${n(after)}` } };
  }

  function changelogMarkdown(envelope, title = "Criteria change log") {
    const fmt = t => `${t.dev.wrong} of ${t.dev.n} wrong (tuning), ${t.heldout.wrong} of ${t.heldout.n} (check)`;
    const val = v => (v === null || v === undefined ? "—" : typeof v === "string" ? v : JSON.stringify(v));
    const L = [`# ${title}`, "", `Generated ${new Date().toISOString().slice(0, 10)}. Per criterion: every wording change with its reason, and every test run with the`,
      "result for that wording version. Effect = last test before the latest change against the first test after it.", ""];
    let any = false;
    for (const t of trialsOf(envelope)) for (const c of t.criteria || []) {
      const h = ((c.extensions || {})[HISTORY_KEY]) || [];
      if (!h.length) continue;
      any = true;
      const ef = effect(h);
      L.push(`## ${t.id}/${c.id}`, "", `Current wording (version ${versionOf(c)}): ${c.clarified_text || c.source_text || ""}`);
      if (c.guidance) L.push(`Guidance: ${c.guidance}`);
      if (ef && ef.delta) L.push("", `**Effect of the latest change:** ${ef.delta.before} → ${ef.delta.after} wrong (${ef.after.model}).`);
      else if (ef) L.push("", "**Effect of the latest change:** not tested yet — run the test pack again.");
      L.push("");
      for (const e of h) {
        if (e.type === "test") L.push(`- ${e.at.slice(0, 10)} · tested with ${e.model || "?"} · version ${e.version}: ${fmt(e)}`);
        else {
          L.push(`- ${e.at.slice(0, 10)} · **changed** by ${e.by} · version ${e.version_before} → ${e.version_after}${e.reason ? ` — ${e.reason}` : ""}`);
          for (const [k, v] of Object.entries(e.fields || {})) L.push(`  - ${k}: ~~${val(v.before)}~~ → ${val(v.after)}`);
        }
      }
      L.push("");
    }
    if (!any) L.push("No changes or test runs recorded yet.");
    return L.join("\n");
  }

  const api = { ERRORS, QUESTIONS, RULES, classify, plan, criterionBlock, timingText, designPrompt, buildCases, writerPrompt,
    checkDocument, labelPrompt, generateTests, routedTypes, summarise, fixPrompt, leaks, proposalEntry, proposeFixes, applyEntry,
    fingerprint, splitOf, pool, codeRules, HISTORY_KEY, versionOf, testEntry, changeEntry, addEntry, effect, changelogMarkdown };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.TrialSchemaAssess = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
