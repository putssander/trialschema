// Guided layout: four steps (load → review → test → export), the AI connection behind a header chip and site settings
// behind a gear. Only arranges and shows existing elements; all logic stays in app.js and assess-ui.js.
(function () {
  "use strict";
  const STEPS = [
    { n: 1, label: "Load trials", next: "Review criteria" },
    { n: 2, label: "Review", next: "Test and improve" },
    { n: 3, label: "Test & improve", next: "Export" },
    { n: 4, label: "Export", next: "" },
  ];
  const $ = id => document.getElementById(id);
  const items = () => (typeof trialItems !== "undefined" ? trialItems : []);
  const hasKey = () => (typeof hasLLMCredentials === "function" ? hasLLMCredentials() : false);
  const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } } };

  let step = Number(store.get("ts.step")) || 1;
  let hadTrials = false;

  function reachable(n) {
    if (n <= 1) return true;
    if (n === 2) return items().length > 0;
    return !($("exportBtn") || {}).disabled;          // something processed: test and export make sense
  }
  function done(n) {
    if (n === 1) return items().length > 0;
    if (n === 2) return reachable(3);
    return false;
  }

  function renderStepper() {
    const nav = $("stepper");
    if (!nav) return;
    nav.innerHTML = STEPS.map(s => `${s.n > 1 ? '<span class="hidden sm:block w-6 h-px bg-slate-200"></span>' : ""}
      <button type="button" class="step-btn inline-flex items-center gap-1.5 rounded-full px-2 py-1 hover:bg-slate-100" data-go="${s.n}"
        ${s.n === step ? 'aria-current="step"' : ""} ${done(s.n) && s.n !== step ? 'data-done="1"' : ""} ${reachable(s.n) ? "" : "disabled"}>
        <span class="step-dot grid h-5 w-5 place-items-center rounded-full border border-slate-300 text-[10px] font-bold text-slate-500">${done(s.n) && s.n !== step ? "✓" : s.n}</span>
        <span class="${s.n === step ? "font-semibold text-slate-900" : "text-slate-500"} hidden md:inline">${s.label}</span>
      </button>`).join("");
  }

  function show(n) {
    step = Math.max(1, Math.min(4, n));
    store.set("ts.step", String(step));
    document.querySelectorAll(".step-panel").forEach(p => { p.hidden = Number(p.dataset.step) !== step; });
    refresh();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function refresh() {
    if (!reachable(step)) step = [3, 2, 1].find(n => n < step && reachable(n)) || 1;
    document.querySelectorAll(".step-panel").forEach(p => { p.hidden = Number(p.dataset.step) !== step; });
    renderStepper();
    const s = STEPS[step - 1];
    const next = $("stepNext"), back = $("stepBack"), hint = $("stepHint");
    back.style.visibility = step > 1 ? "visible" : "hidden";
    next.hidden = !s.next;
    next.textContent = `${step === 3 ? "Skip to export" : s.next} →`;
    next.disabled = !reachable(step + 1);
    hint.textContent = next.disabled
      ? (step === 1 ? "Load trials to continue." : step === 2 ? "Process at least one trial to continue." : "")
      : "";
    // counters that are still zero are noise
    ["statDone", "statSkip", "statEdited", "statArchived", "statErr"].forEach(id => {
      const el = $(id);
      if (el && el.parentElement) el.parentElement.hidden = el.textContent.trim() === "0";
    });
    renderConnChip();
  }

  function renderConnChip() {
    const text = $("connChipText"), dot = $("connDot");
    if (!text || !dot) return;
    const provider = ($("llmProviderSelect") || {}).value === "copilot" ? "Copilot" : "OpenAI";
    const model = ($("modelSelect") || {}).value || "";
    if (hasKey()) {
      const failed = /✗|fail|error/i.test(($("connTestStatus") || {}).textContent || "");
      text.textContent = `${provider}${model && provider === "OpenAI" ? ` · ${model}` : ""}`;
      dot.className = `h-2 w-2 rounded-full ${failed ? "bg-rose-500" : "bg-emerald-500"}`;
    } else {
      text.textContent = "Connect AI";
      dot.className = "h-2 w-2 rounded-full bg-amber-400";
    }
  }

  function modal(id, open) { const m = $(id); if (m) m.classList.toggle("hidden", !open); }

  function wire() {
    $("stepper").addEventListener("click", e => { const b = e.target.closest("[data-go]"); if (b && !b.disabled) show(Number(b.dataset.go)); });
    $("stepNext").addEventListener("click", () => show(step + 1));
    $("stepBack").addEventListener("click", () => show(step - 1));
    $("connChip").addEventListener("click", () => modal("connModal", true));
    $("connModalClose").addEventListener("click", () => modal("connModal", false));
    $("settingsBtn").addEventListener("click", () => modal("settingsModal", true));
    $("settingsModalClose").addEventListener("click", () => modal("settingsModal", false));
    for (const id of ["connModal", "settingsModal"]) {
      $(id).addEventListener("click", e => { if (e.target.id === id) modal(id, false); });   // click outside the card
    }
    document.addEventListener("keydown", e => { if (e.key === "Escape") { modal("connModal", false); modal("settingsModal", false); } });
    ["llmProviderSelect", "modelSelect"].forEach(id => $(id) && $(id).addEventListener("change", renderConnChip));
    const watch = new MutationObserver(renderConnChip);
    ["keyStatus", "connTestStatus"].forEach(id => $(id) && watch.observe($(id), { childList: true, characterData: true, subtree: true }));
    // follow the app: move on to review when trials arrive; keep the stepper in step with processing
    setInterval(() => {
      const has = items().length > 0;
      if (has && !hadTrials && step === 1) show(2);
      hadTrials = has;
      refresh();
    }, 800);
  }

  function start() {
    wire();
    hadTrials = items().length > 0;
    show(step);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
  window.TrialSchemaGuide = { show, refresh };
})();
