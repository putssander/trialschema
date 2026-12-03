/* TrialSchema — Assess & test, as a four-step wizard (uses assess.js and the app's OpenAI or Copilot connection).
 *
 *   1 Choose criteria   the high-risk ones are selected; the full list only on request
 *   2 Generate tests    the model designs scenarios, writes, checks and blind-labels them; download the test pack
 *   3 Results           run the pack in MaasTrials, load the results: errors per criterion
 *   4 Fixes             proposals for the criteria that failed; accept or reject each
 * One step on screen at a time, one main action per step; later steps open when their input exists.
 * Only criterion text and synthetic cases are sent to the model; nothing here touches patient data.
 */
(function () {
  "use strict";
  const A = window.TrialSchemaAssess;
  if (!A) return;
  const S = { step: 1, pack: null, results: null, proposals: [], prompts: null, busy: false, selected: null, showAll: false, progress: "" };
  const esc = s => String(s ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const RISK_CLS = { high: "bg-rose-50 text-rose-700 border-rose-200", medium: "bg-amber-50 text-amber-700 border-amber-200", low: "bg-emerald-50 text-emerald-700 border-emerald-200" };
  const LANG = { nl: "Dutch", en: "English", de: "German", fr: "French" }[(navigator.language || "nl").slice(0, 2)] || "Dutch";
  const STEPS = [["Choose criteria", "Which criteria get tests"], ["Generate tests", "Synthetic cases, checked twice"],
    ["Results", "How the local model did"], ["Fixes", "Accept or reject"]];
  const BTN = "rounded-lg px-3 py-1.5 text-sm font-semibold";
  const PRIMARY = `${BTN} text-white brand-export-btn disabled:opacity-50`;
  const SECONDARY = `${BTN} border border-slate-300 text-slate-700 hover:border-slate-500 disabled:opacity-50`;

  function download(name, obj) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 1)], { type: "application/json" }));
    const a = document.createElement("a"); a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url);
  }
  async function prompts() {
    if (!S.prompts) S.prompts = await (await fetch("prompts/assess-prompts.json")).json();
    return S.prompts;
  }
  const connected = () => (typeof hasLLMCredentials === "function" ? hasLLMCredentials() : !!state.apiKey);
  async function ask({ system, user }) {
    try { return await callLLMJson({ system, user }); } catch (e) { S.lastError = e.message; return null; }
  }
  const envelope = () => buildExportEnvelope();
  const exported = key => { const [tid, cid] = key.split("/"); return ((envelope().trials || []).find(t => t.id === tid)?.criteria || []).find(c => c.id === cid); };
  function internal(key) {
    const [tid, cid] = key.split("/");
    const trial = (state.results || []).find(t => t.trial_id === tid);
    return { trial, c: trial && (trial.criteria || []).find(x => x.criterion_id === cid) };
  }
  const historyOf = c => ((c && c.foreign_extensions) || {})[A.HISTORY_KEY] || [];
  function pushHistory(c, entry) {
    c.foreign_extensions = { ...(c.foreign_extensions || {}), [A.HISTORY_KEY]: A.addEntry(historyOf(c), entry) };
  }
  function recordTests() {                        // results loaded: one test entry per criterion, for its current wording
    if (!S.pack || !S.results || S.recordedFor === S.results) return;
    for (const key of Object.keys(A.summarise(S.pack, S.results))) {
      const ex = exported(key), { c } = internal(key);
      if (ex && c) pushHistory(c, A.testEntry(ex, S.results, key, S.pack));
    }
    S.recordedFor = S.results;
  }
  function downloadChangelog() {
    const md = A.changelogMarkdown(envelope());
    const url = URL.createObjectURL(new Blob([md], { type: "text/markdown" }));
    const a = document.createElement("a"); a.href = url; a.download = `criteria_changelog_${new Date().toISOString().slice(0, 10)}.md`; a.click(); URL.revokeObjectURL(url);
  }
  function historyHtml(key) {
    const ex = exported(key);
    const h = (ex && (ex.extensions || {})[A.HISTORY_KEY]) || [];
    if (!h.length) return "";
    const ef = A.effect(h);
    const rows = h.slice().reverse().map(e => e.type === "test"
      ? `<li>${esc(e.at.slice(0, 10))} · tested (${esc(e.model)}): ${e.dev.wrong + e.heldout.wrong} of ${e.dev.n + e.heldout.n} wrong · v${esc(e.version)}</li>`
      : `<li>${esc(e.at.slice(0, 10))} · <b>changed</b> (${esc(Object.keys(e.fields || {}).join(", ") || "wording")}) · v${esc(e.version_before)} → v${esc(e.version_after)}</li>`).join("");
    const eff = ef && ef.delta ? `<span class="${ef.delta.total < 0 ? "text-emerald-700" : ef.delta.total > 0 ? "text-rose-700" : ""}">effect of the last change: ${esc(ef.delta.before)} → ${esc(ef.delta.after)} wrong</span>`
      : ef ? "last change not tested yet" : "";
    return `<details class="mt-2 text-xs text-slate-600"><summary class="cursor-pointer">History (${h.length})${eff ? ` · ${eff}` : ""}</summary><ul class="mt-1 ml-4 list-disc">${rows}</ul></details>`;
  }
  const reachable = n => n === 1 || n === 2 || (n === 3 && !!S.pack) || (n === 4 && !!(S.pack && S.results));

  function criteriaRows() {
    const rows = [];
    for (const t of envelope().trials || []) for (const c of t.criteria || []) {
      if (c.enabled === false) continue;
      rows.push({ key: `${t.id}/${c.id}`, c, ...A.classify(c) });
    }
    const order = { high: 0, medium: 1, low: 2 };
    rows.sort((x, y) => order[x.risk] - order[y.risk]);
    if (!S.selected) S.selected = new Set(rows.filter(r => r.risk === "high").map(r => r.key));
    return rows;
  }

  // ---------- frame ----------
  function modal() {
    let m = document.getElementById("assessModal");
    if (m) return m;
    m = document.createElement("div");
    m.id = "assessModal";
    m.className = "fixed inset-0 z-50 hidden bg-slate-900/40 overflow-y-auto";
    m.innerHTML = `<div class="max-w-3xl mx-auto my-10 bg-white rounded-2xl shadow-xl border border-slate-200">
      <div class="flex items-center gap-3 px-5 pt-5"><h2 class="text-base font-bold text-slate-900 flex-1">Assess &amp; test</h2>
        <button data-a="close" class="text-slate-400 hover:text-slate-700 text-xl leading-none" aria-label="Close">×</button></div>
      <ol id="assessStepper" class="flex gap-1 px-5 pt-4"></ol>
      <div id="assessBody" class="px-5 py-5 text-sm min-h-[240px]"></div>
      <div class="flex items-center gap-2 px-5 py-4 border-t border-slate-100">
        <button data-a="back" class="${SECONDARY}">Back</button><span id="assessHint" class="text-xs text-slate-500 flex-1 text-center"></span>
        <button data-a="next" class="${PRIMARY}">Next</button></div></div>`;
    document.body.appendChild(m);
    m.addEventListener("click", onClick);
    m.addEventListener("change", onChange);
    return m;
  }

  function render() {
    const m = modal();
    m.querySelector("#assessStepper").innerHTML = STEPS.map(([name], i) => {
      const n = i + 1, cur = n === S.step, done = n < S.step && reachable(n + 1), ok = reachable(n);
      return `<li class="flex-1"><button data-a="goto" data-n="${n}" ${ok ? "" : "disabled"} class="w-full text-left rounded-lg px-2 py-1.5 border
        ${cur ? "border-slate-900 bg-slate-900 text-white" : ok ? "border-slate-200 hover:border-slate-400" : "border-slate-100 text-slate-300"}">
        <span class="text-[11px] font-semibold">${done ? "✓" : n}</span> <span class="text-xs font-semibold">${esc(name)}</span></button></li>`;
    }).join("");
    m.querySelector("#assessBody").innerHTML = [step1, step2, step3, step4][S.step - 1]();
    m.querySelector('[data-a="back"]').disabled = S.step === 1 || S.busy;
    const next = m.querySelector('[data-a="next"]');
    next.textContent = S.step === 4 ? "Done" : "Next";
    next.disabled = S.busy || (S.step < 4 && !reachable(S.step + 1));
    m.querySelector("#assessHint").textContent = S.busy ? "working…"
      : S.step === 2 && !S.pack ? "generate tests first (or load a pack in step 3)" : S.step === 3 && !S.results ? "load the results to continue" : "";
  }

  // ---------- steps ----------
  function step1() {
    const rows = criteriaRows();
    const n = { high: 0, medium: 0, low: 0 };
    rows.forEach(r => n[r.risk]++);
    const shown = S.showAll ? rows : rows.filter(r => S.selected.has(r.key));
    return `<p class="text-slate-700">Some kinds of criteria are hard for a small local model: time windows, exception lists,
      stage lists per subgroup, values it has to calculate. The <b>${S.selected.size}</b> criteria selected below get tests.</p>
      <p class="text-xs text-slate-500 mt-1">${rows.length} criteria: ${n.high} high risk · ${n.medium} medium · ${n.low} low.</p>
      <div class="mt-3 max-h-72 overflow-y-auto border border-slate-200 rounded-lg"><table class="w-full text-xs">
      ${shown.map(r => `<tr class="border-b border-slate-100"><td class="px-2 py-1"><input type="checkbox" data-key="${esc(r.key)}" ${S.selected.has(r.key) ? "checked" : ""}></td>
        <td class="px-2 py-1 font-mono whitespace-nowrap">${esc(r.key)}</td>
        <td class="px-2 py-1"><span class="inline-block border rounded-full px-2 ${RISK_CLS[r.risk]}">${esc(A.QUESTIONS[r.question][0])}</span></td>
        <td class="px-2 py-1 text-slate-600">${esc((r.c.clarified_text || r.c.source_text || "").slice(0, 110))}</td></tr>`).join("")
        || `<tr><td class="px-2 py-3 text-slate-500">Nothing selected.</td></tr>`}</table></div>
      <button data-a="toggleAll" class="mt-2 text-xs underline text-slate-600">${S.showAll ? "Show only the selected criteria" : `Show all ${rows.length} criteria`}</button>`;
  }

  function step2() {
    if (S.pack) {
      return `<p class="text-slate-700"><b>${S.pack.cases.length}</b> test cases for ${S.pack.plan.length} criteria are ready.</p>
        <p class="text-xs text-slate-500 mt-1">${S.pack.dropped.length} were dropped because they failed the checks or the second, blind label disagreed.</p>
        <div class="mt-4 flex gap-2"><button data-a="downloadPack" class="${PRIMARY}">Download test pack</button>
          <button data-a="regenerate" class="${SECONDARY}">Generate again</button></div>
        <p class="text-xs text-slate-500 mt-3">Next: run the pack in MaasTrials.</p>`;
    }
    const warn = connected() ? "" : `<p class="mt-3 text-xs text-rose-700">Connect OpenAI or Microsoft 365 Copilot in the header first (use <b>Test</b> to check it).</p>`;
    return `<p class="text-slate-700">The model writes short, invented patient documents that test the ${S.selected.size} selected criteria,
      checks each one and labels it a second time without seeing the intended answer. Only cases where both agree are kept.</p>
      <div class="mt-4 flex flex-wrap items-center gap-3">
        <label class="text-xs text-slate-600">Cases per criterion <input id="assessN" type="number" min="2" max="12" value="${S.n || 6}" class="w-14 border border-slate-300 rounded px-1 py-0.5 ml-1"></label>
        <label class="text-xs text-slate-600">Language <select id="assessLang" class="border border-slate-300 rounded px-1 py-0.5 ml-1">${["Dutch", "English", "German", "French"].map(l => `<option ${l === (S.lang || LANG) ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        <button data-a="generate" class="${PRIMARY} ml-auto" ${S.busy || !S.selected.size ? "disabled" : ""}>Generate tests</button></div>
      ${S.progress ? `<p class="mt-3 text-xs text-slate-600">${esc(S.progress)}</p>` : ""}${warn}`;
  }

  function step3() {
    const cmd = "python3 harness/testpack.py --pack testpack.json --schema trialschema.json --endpoint … --model …";
    let body = `<p class="text-slate-700">Run the test pack in MaasTrials on the local model, then load the results file here.</p>
      <code class="block mt-2 text-[11px] bg-slate-50 border border-slate-200 rounded px-2 py-1">${esc(cmd)}</code>
      <div class="mt-4 flex gap-2"><label class="${PRIMARY} cursor-pointer">Load results<input id="assessResults" type="file" accept=".json" class="hidden"></label>
        ${S.pack ? "" : `<label class="${SECONDARY} cursor-pointer">Load a test pack<input id="assessPackIn" type="file" accept=".json" class="hidden"></label>`}</div>`;
    if (S.results && S.pack) {
      const sum = A.summarise(S.pack, S.results), keys = Object.keys(sum).sort();
      const bad = keys.filter(k => sum[k].dev.wrong + sum[k].heldout.wrong);
      body += `<p class="mt-4 text-slate-700">${bad.length ? `<b>${bad.length}</b> of ${keys.length} criteria had errors.` : `No errors on ${keys.length} criteria.`}
        <span class="text-xs text-slate-500">(${esc(S.results.model || "?")})</span></p>
        <table class="mt-2 w-full text-xs border border-slate-200 rounded-lg"><tr class="text-slate-500"><th class="text-left px-2 py-1">criterion</th><th class="px-2 py-1">wrong (tuning cases)</th><th class="px-2 py-1">wrong (check cases)</th></tr>
        ${keys.map(k => `<tr class="border-t border-slate-100"><td class="px-2 py-1 font-mono">${esc(k)}</td>
          <td class="px-2 py-1 text-center ${sum[k].dev.wrong ? "text-rose-700 font-semibold" : ""}">${sum[k].dev.wrong} of ${sum[k].dev.n}</td>
          <td class="px-2 py-1 text-center ${sum[k].heldout.wrong ? "text-rose-700 font-semibold" : ""}">${sum[k].heldout.wrong} of ${sum[k].heldout.n}</td></tr>`).join("")}</table>
        <p class="text-[11px] text-slate-500 mt-1">Fixes are made from the tuning cases; the check cases show whether a fix really helps.
          Results are recorded in each criterion's history. <button data-a="changelog" class="underline">Download the change log</button></p>`;
    }
    return body;
  }

  function step4() {
    if (!S.proposals.length) {
      return `<p class="text-slate-700">The model now proposes a better wording for each criterion that failed. For calculations
        (dates, doses, counts) it says when a rule in MaasTrials is needed instead.</p>
        <div class="mt-4"><button data-a="propose" class="${PRIMARY}" ${S.busy ? "disabled" : ""}>Propose fixes</button></div>
        ${S.progress ? `<p class="mt-3 text-xs text-slate-600">${esc(S.progress)}</p>` : ""}`;
    }
    const env = envelope();
    const open = S.proposals.filter(p => p.action === "wording" && !p.decision).length;
    return `<p class="text-slate-700">${open ? `<b>${open}</b> proposal${open === 1 ? "" : "s"} to decide on.` : "All proposals decided."}
      Accepted wording goes into the criterion; test again after exporting.</p><div class="mt-3 space-y-3">${S.proposals.map((p, i) => {
      const [tid, cid] = p.key.split("/");
      const c = (env.trials.find(t => t.id === tid)?.criteria || []).find(x => x.id === cid) || {};
      const head = `<div class="flex items-center gap-2"><span class="font-mono text-xs">${esc(p.key)}</span>`;
      if (p.action === "needs_code") return `<div class="border border-violet-200 rounded-lg p-3">${head}<span class="text-xs text-violet-700">needs a rule in MaasTrials</span></div><p class="text-xs mt-1">${esc(p.code_rule)}</p></div>`;
      if (p.action === "in_code") return `<div class="border border-sky-200 rounded-lg p-3">${head}<span class="text-xs text-sky-700">computed in MaasTrials</span></div><p class="text-xs mt-1">${esc(p.reason)}</p></div>`;
      if (p.action === "routing") return `<div class="border border-amber-200 rounded-lg p-3">${head}<span class="text-xs text-amber-700">routing, not wording</span></div><p class="text-xs mt-1">${esc(p.reason)}</p></div>`;
      if (p.action !== "wording") return `<div class="border border-slate-200 rounded-lg p-3 text-xs text-slate-500">${head}<span>${esc(p.action === "rejected" ? `not usable: ${p.reason}` : p.reason)}</span></div></div>`;
      const diff = Object.entries(p.entry).map(([k, v]) => `<div class="mt-2 text-xs"><span class="text-slate-500">${esc(k.replace("_", " "))}</span>
        ${c[k] ? `<div class="line-through text-slate-400">${esc(typeof c[k] === "string" ? c[k] : JSON.stringify(c[k]))}</div>` : ""}
        <div class="text-emerald-800">${esc(typeof v === "string" ? v : JSON.stringify(v))}</div></div>`).join("");
      const act = p.decision ? `<span class="text-xs ${p.decision === "accepted" ? "text-emerald-700" : "text-slate-500"}">${p.decision}</span>`
        : `<button data-a="accept" data-i="${i}" class="rounded px-2 py-0.5 text-xs text-white bg-emerald-600">Accept</button><button data-a="reject" data-i="${i}" class="rounded px-2 py-0.5 text-xs border border-slate-300">Reject</button>`;
      return `<div class="border border-slate-200 rounded-lg p-3">${head}<span class="ml-auto flex gap-1">${act}</span></div>
        <p class="text-xs text-slate-500 mt-1">${esc(p.reason)}</p>${diff}${historyHtml(p.key)}</div>`;
    }).join("")}</div>
      <button data-a="changelog" class="mt-4 text-xs underline text-slate-600">Download the change log (all criteria)</button>`;
  }

  // ---------- actions ----------
  async function generate() {
    if (S.busy) return;
    if (!connected()) { render(); return; }
    S.busy = true; S.progress = "starting…"; render();
    try {
      S.pack = await A.generateTests(envelope(), ask, await prompts(), {
        only: [...S.selected], perCriterion: S.n || 6, visitDate: new Date().toISOString().slice(0, 10), language: S.lang || LANG,
        concurrency: state.llmProvider === "copilot" ? 1 : 3, model: state.llmProvider === "copilot" ? "copilot" : state.model,
        onProgress: p => { S.progress = `${{ plan: "Planning", design: "Designing scenarios", write: "Writing documents", label: "Checking labels" }[p.step] || p.step}: ${p.done} of ${p.total}`;
          const el = document.querySelector("#assessBody p.text-xs.text-slate-600"); if (el) el.textContent = S.progress; } });
      S.progress = S.pack.cases.length ? "" : `No usable cases${S.lastError ? `: ${S.lastError}` : ""}.`;
      if (!S.pack.cases.length) S.pack = null;
    } catch (e) { S.progress = `Stopped: ${e.message}`; } finally { S.busy = false; render(); }
  }

  async function propose() {
    if (S.busy || !S.pack || !S.results || !connected()) return;
    S.busy = true; S.progress = "asking the model…"; render();
    try {
      S.proposals = await A.proposeFixes(envelope(), S.pack, S.results, ask, await prompts(), { concurrency: 2 });
      S.progress = S.proposals.length ? "" : "No criterion failed on the tuning cases: nothing to fix.";
    } finally { S.busy = false; render(); }
  }

  function accept(i) {
    const p = S.proposals[i];
    const { trial, c } = internal(p.key);
    if (!c) { alert(`${p.key} is not in this workspace.`); return; }
    const before = exported(p.key) || {};
    const basedOn = S.pack && S.results ? { model: S.results.model || "", ...(A.summarise(S.pack, S.results)[p.key] || {}) } : null;
    pushHistory(c, A.changeEntry(before, p.entry, { by: "Assess & test proposal (accepted)", reason: p.reason || "", basedOn }));
    if (p.entry.clarified_text) c.original_text = p.entry.clarified_text;
    if (p.entry.guidance) { c.guidance = p.entry.guidance; c.other_active = true; }
    if (p.entry.timing) c.timing = validateTiming(p.entry.timing);
    markTrialEdited(trial);
    refreshTrialProvenance(trial);
    renderTrials(trialItems.slice());
    p.decision = "accepted";
    render();
  }

  async function loadFile(file, kind) {
    if (!file) return;
    try {
      const obj = JSON.parse(await file.text());
      if (kind === "results" && obj.format !== "trialschema.testresults") throw new Error("this is not a test-results file");
      if (kind === "pack" && obj.format !== "trialschema.testpack") throw new Error("this is not a test pack");
      S[kind] = obj;
      recordTests();
      render();
    } catch (e) { alert(`Could not read ${file.name}: ${e.message}`); }
  }

  function onChange(e) {
    if (e.target.matches("input[data-key]")) { e.target.checked ? S.selected.add(e.target.dataset.key) : S.selected.delete(e.target.dataset.key); render(); }
    if (e.target.id === "assessN") S.n = Math.max(2, Math.min(12, +e.target.value || 6));
    if (e.target.id === "assessLang") S.lang = e.target.value;
    if (e.target.id === "assessResults") loadFile(e.target.files[0], "results");
    if (e.target.id === "assessPackIn") loadFile(e.target.files[0], "pack");
  }

  function onClick(e) {
    const el = e.target.closest("[data-a]");
    if (!el) { if (e.target.id === "assessModal") close(); return; }
    const a = el.dataset.a;
    if (a === "close" || (a === "next" && S.step === 4)) return close();
    if (a === "next" && reachable(S.step + 1)) S.step++;
    if (a === "back" && S.step > 1) S.step--;
    if (a === "goto" && reachable(+el.dataset.n)) S.step = +el.dataset.n;
    if (a === "toggleAll") S.showAll = !S.showAll;
    if (a === "generate") return generate();
    if (a === "regenerate") { S.pack = null; S.results = null; S.proposals = []; }
    if (a === "downloadPack" && S.pack) download(`testpack_${new Date().toISOString().slice(0, 10)}.json`, S.pack);
    if (a === "propose") return propose();
    if (a === "accept") return accept(+el.dataset.i);
    if (a === "reject") S.proposals[+el.dataset.i].decision = "rejected";
    if (a === "changelog") return downloadChangelog();
    render();
  }

  function open() { modal().classList.remove("hidden"); render(); }
  function close() { document.getElementById("assessModal")?.classList.add("hidden"); }

  function wire() {
    const btn = document.getElementById("assessBtn"), exp = document.getElementById("exportBtn");
    if (!btn || !exp) return;
    const sync = () => { btn.disabled = exp.disabled; };
    new MutationObserver(sync).observe(exp, { attributes: true, attributeFilter: ["disabled"] });
    sync();
    btn.addEventListener("click", open);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire); else wire();
  window.TrialSchemaAssessUI = { open, render, state: S };
})();
