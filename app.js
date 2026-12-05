/* =====================================================================
 * TrialSchema — app.js
 * 100% client-side BYOK pipeline. Transforms raw clinical trial rows
 * into the structured TrialSchema execution model via BYOK LLM providers.
 *
 * Sections:
 *   1.  Constants & state
 *   2.  LLM credential handling (localStorage)
 *   3.  /ingestion/ folder discovery + manual file uploads
 *   4.  Source parsers (TrialGPT, Org JSON, spreadsheet Excel/CSV via SheetJS)
 *   5.  Delta diffing (existing TrialSchema export merge)
 *   6.  LLM request (system prompt enforcing all extraction rules)
 *   7.  Throttled queue runner
 *   8.  Rendering: trials list & Clinical Review & Override Workspace
 *   9.  Export & utilities
 * ===================================================================== */


/* =========================== 1. CONSTANTS & STATE =========================== */

// Routing profile (Rule 1) - the user-editable document universe and general
// visit order. The default mirrors the former hard-coded document hierarchy.
const DEFAULT_ROUTING_PROFILE = {
  id: "default_clinical",
  label: "Default clinical document profile",
  document_types: [
    { group: "intake_layer",      id: "intake_notes",      label: "Intake Notes",                              short: "Intake", hint: "Demographics, admin rules, general medical history", concept_domain: "demographics" },
    { group: "intake_layer",      id: "referral_letters",  label: "Referral Letters",                          short: "Refer",  hint: "External clinical history validation", concept_domain: "condition" },
    { group: "decision_layer",    id: "mdt_notes",         label: "Multidisciplinary Team Notes",               short: "MDT",    hint: "Multidisciplinary team or specialty board decisions, consensus reviews, therapeutic strategy", concept_domain: "procedure" },
    { group: "diagnostic_core",   id: "pathology",         label: "Histology / Pathology",                     short: "Path",   hint: "Microscopic properties, tissue biomarkers, cellular pathology, biopsies", concept_domain: "observation" },
    { group: "diagnostic_core",   id: "imaging_radiology", label: "Imaging / Functional Testing",              short: "Imag",   hint: "Structural lesions, size tracking, radiology, MRI, CT, EKG/ECG, EEG, echo", concept_domain: "observation" },
    { group: "diagnostic_core",   id: "treatment_history", label: "Treatment History",                         short: "Tx Hx",  hint: "Prior systemic therapy, prior medication lines, washouts, surgical interventions", concept_domain: "medication" },
    { group: "eligibility_layer", id: "molecular_genomic", label: "Advanced / Genomic Labs",                   short: "Mol",    hint: "Genetic sequencing, molecular profiling, liquid biopsy", concept_domain: "genomic" },
    { group: "eligibility_layer", id: "core_lab",          label: "Core Laboratory / Chemistries",             short: "Lab",    hint: "Standard blood/urine, metabolic panels, cell counts (HbA1c, creatinine, potassium...)", concept_domain: "observation" },
    { group: "soft_layer",        id: "other",             label: "Other / Soft criterion",                    short: "Other",  hint: "Consent, willingness, logistics, study-specific rules - pair with free-text guidance", concept_domain: "other" },
  ],
  // User-definable default scan set: the document ids most criteria should
  // search by default. Editable in the UI and persisted with the profile.
  default_scan_set: ["intake_notes", "referral_letters", "mdt_notes"],
};
const ROUTING_PROFILE_STORAGE = "trialschema.routing.profile.v1";
const WORKSPACE_EXT_KEY = "org.trialschema.workspace";

function cloneRoutingProfile(profile = DEFAULT_ROUTING_PROFILE) {
  return JSON.parse(JSON.stringify(profile));
}

function normalizeDocId(id) {
  const normalized = String(id || "")
    .trim()
    .toLowerCase()
    .replace(/-/g, "_")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_{2,}/g, "_")
    .slice(0, 48) || "document";
  return normalized;
}

function deriveDocShort(label, id = "") {
  const words = String(label || "").trim().split(/\s+/).filter(Boolean);
  const acronym = words.map(w => w[0]).join("").slice(0, 6);
  return acronym || String(id || "").slice(0, 6) || "doc";
}

function normalizeRoutingProfile(profile) {
  const base = cloneRoutingProfile(DEFAULT_ROUTING_PROFILE);
  const src = profile && typeof profile === "object" ? profile : base;
  const out = {
    id: normalizeDocId(src.id || base.id),
    label: String(src.label || base.label),
    document_types: [],
  };
  const seen = new Set();
  const list = Array.isArray(src.document_types) ? src.document_types : base.document_types;
  list.forEach((d, i) => {
    if (!d || typeof d !== "object") return;
    let id = normalizeDocId(d.id);
    if (!id) id = `document_${i + 1}`;
    if (seen.has(id)) {
      let n = 2, candidate = `${id}_${n}`;
      while (seen.has(candidate)) candidate = `${id}_${++n}`;
      id = candidate;
    }
    seen.add(id);
    const label = String(d.label || id.replace(/_/g, " "));
    const def = base.document_types.find(x => normalizeDocId(x.id) === id);
    out.document_types.push({
      id,
      label,
      short: String(d.short || def?.short || deriveDocShort(label, id)),
      group: String(d.group || def?.group || "custom"),
      hint: String(d.hint !== undefined ? d.hint : (def?.hint || "")),
      concept_domain: normalizeConceptDomain(d.concept_domain || def?.concept_domain),
    });
  });
  if (!out.document_types.some(d => d.id === "other")) {
    out.document_types.push(cloneRoutingProfile(DEFAULT_ROUTING_PROFILE).document_types.find(d => d.id === "other"));
  }
  const validIds = new Set(out.document_types.map(d => d.id));
  const requested = Array.isArray(src.default_scan_set) ? src.default_scan_set : base.default_scan_set;
  const scan = [];
  requested.forEach(id => {
    const k = normalizeDocId(id);
    if (validIds.has(k) && !scan.includes(k)) scan.push(k);
  });
  // Fall back to the first 3 (non-"other") document types if nothing valid was set.
  if (!scan.length) {
    out.document_types.filter(d => d.id !== "other").slice(0, 3).forEach(d => scan.push(d.id));
  }
  out.default_scan_set = scan;
  return out;
}

function normalizeConceptDomain(v) {
  const allowed = new Set(["demographics", "condition", "observation", "medication", "procedure", "adverse-event", "genomic", "consent", "logistic", "other"]);
  const s = String(v || "").trim().toLowerCase();
  return allowed.has(s) ? s : "other";
}

function matrixDocs() {
  return (state.routingProfile?.document_types || []).filter(d => d && d.id);
}

function docById(id) {
  const k = normalizeDocId(id);
  return matrixDocs().find(d => d.id === k) || null;
}

function currentDocIds() {
  return matrixDocs().map(d => d.id);
}

function defaultScanDocIds() {
  const set = state.routingProfile?.default_scan_set;
  const valid = new Set(currentDocIds());
  const ids = (Array.isArray(set) ? set : []).filter(id => valid.has(id));
  if (ids.length) return ids;
  // Fallback: first 3 non-"other" document types in visit order.
  return currentDocIds().filter(id => id !== "other").slice(0, 3);
}

function isDefaultScanDocId(id) {
  return defaultScanDocIds().includes(normalizeDocId(id));
}

function toggleDefaultScanDocId(id) {
  const k = normalizeDocId(id);
  if (!isKnownDocId(k)) return;
  const profile = state.routingProfile;
  const set = Array.isArray(profile.default_scan_set) ? profile.default_scan_set.slice() : [];
  const idx = set.indexOf(k);
  if (idx >= 0) set.splice(idx, 1);
  else set.push(k);
  // Keep the scan set ordered by the document visit order.
  const order = currentDocIds();
  profile.default_scan_set = order.filter(d => set.includes(d));
}

function isKnownDocId(id) {
  return !!docById(id);
}

function coerceDocIdToProfile(id) {
  const k = normalizeDocId(id);
  return isKnownDocId(k) ? k : "";
}

// Default candidate filenames inside /ingestion/. Static apps can't list a
// directory, so we probe a manifest file first, then a sensible default list.
// (Folder scanning is disabled by default; templates + manual upload only.)

function inferBestProfileDoc(criterion) {
  const blob = `${criterion.category||""} ${criterion.original_text||""} ${criterion.structured_target?.metric||""}`.toLowerCase();
  const candidates = [
    [/molecul|gene|mutation|biomark|genom|liquid biops|ctdna|sequenc/, "molecular_genomic"],
    [/lab|blood|urine|chem|wbc|platelet|neutrophil|hb |hemoglob|gfr|creatin|alt|ast|bilirub|pth|sodium|potassium|electrolyte|hba1c|glucose|cholesterol|metabolic|panel/, "core_lab"],
    [/imag|mri|ct|pet|scan|lesion|tumor size|radiograph|sonograph|ultrasound|echo|ekg|ecg|eeg|x-ray|xray|angiogra|spirometr/, "imaging_radiology"],
    [/patholog|histolog|tissue|biopsy|specimen|grade|cytolog/, "pathology"],
    [/prior|previous|treatment|therap|surger|washout|chemo|radiation|line of|medication|prior med/, "treatment_history"],
  ];
  for (const [rx, id] of candidates) {
    if (rx.test(blob) && isKnownDocId(id)) return id;
  }
  return currentDocIds().find(id => id !== "other") || "other";
}

// Global app state ----------------------------------------------------------
const state = {
  llmProvider: "openai",
  apiKey: "",
  copilotToken: "",
  model: "gpt-5.5",
  format: "trialgpt",
  throttleMs: 1500,
  maxTrials: 1000,
  ingestionFiles: [],   // [{ name, path, source: 'folder'|'upload', file?, rows? }]
  newFile: null,        // manually uploaded source
  existingExport: null, // parsed prior trialschema_export.json
  existingById: {},     // map: trial_id -> structured trial (verbatim re-use)
  archivedTrialIds: [], // workspace-only UI archive state, persisted in export extensions
  siteNames: [],        // how the user's own site appears in registry site lists (Registries panel; saved in the export)
  foreignEnvelopeExtensions: null, // other tools' top-level extensions from an imported export, written back unchanged
  rawRows: [],          // normalized raw rows (pre-LLM)
  results: [],          // final structured trials (in display order)
  resultsById: {},      // map: trial_id -> structured trial
  processMode: "single",
  running: false,
  abort: false,
  carePathDetecting: false,
  carePaths: [],        // normalized clinical-domain enum [{id, label, aliases[]}]
  selectedCarePathIds: [], // click-order selection used by the care-path merge flow
  criteriaStep: "activate",
  routingProfile: cloneRoutingProfile(DEFAULT_ROUTING_PROFILE),
  selectedRoutingDocId: "",
};

const CRITERIA_STEPS = [
  { id: "activate", label: "1 Activate", hint: "Decide which criteria stay active for matching. Inactive criteria are hidden from the next steps." },
  { id: "clarify",  label: "2 Clarify",  hint: "Review wording and rewrite only active criteria that need it." },
  { id: "documents", label: "3 Documents", hint: "Choose patient-document routes for active criteria." },
  { id: "order",    label: "4 Order",    hint: "Reorder active criteria from quickest/cheapest to hardest." },
];

function currentCriteriaStep() {
  return CRITERIA_STEPS.some(s => s.id === state.criteriaStep) ? state.criteriaStep : CRITERIA_STEPS[0].id;
}

function criteriaStepHint(id = currentCriteriaStep()) {
  return CRITERIA_STEPS.find(s => s.id === id)?.hint || "";
}

function criteriaStepButtonsHtml() {
  const active = currentCriteriaStep();
  return CRITERIA_STEPS.map(s => `
    <button type="button" data-criteria-step="${s.id}" aria-pressed="${active === s.id ? "true" : "false"}"
      class="rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition ${active === s.id ? "bg-slate-900 text-white shadow-sm" : "text-slate-500 hover:text-slate-800"}">
      ${escapeHtml(s.label)}
    </button>
  `).join("");
}

function visibleCriteriaForStep(trial, step = currentCriteriaStep()) {
  const criteria = trial?.criteria || [];
  return step === "activate" ? criteria : criteria.filter(c => c.status !== "inactive");
}


/* ======================= 2. LLM CREDENTIAL HANDLING ======================= */

const PROVIDER_STORAGE = "trialschema.llm.provider";
const KEY_STORAGE = "trialschema.openai.key";
const MODEL_STORAGE = "trialschema.openai.model";
const COPILOT_TOKEN_STORAGE = "trialschema.copilot.graph_token";
const COPILOT_CHAT_REQUIRED_SCOPES = Object.freeze([
  "Sites.Read.All",
  "Mail.Read",
  "People.Read.All",
  "OnlineMeetingTranscript.Read.All",
  "Chat.Read",
  "ChannelMessage.Read.All",
  "ExternalItem.Read.All",
]);
const COPILOT_CHAT_REQUIRED_SCOPES_TEXT = COPILOT_CHAT_REQUIRED_SCOPES.join(", ");

function normalizeProvider(value) {
  return value === "copilot" ? "copilot" : "openai";
}

function hasLLMCredentials() {
  return state.llmProvider === "copilot"
    ? (!!msSession() || (!!state.copilotToken && !graphTokenInfo(state.copilotToken)?.expired))
    : !!state.apiKey;
}

function activeProviderName() {
  return state.llmProvider === "copilot" ? "Microsoft 365 Copilot" : "OpenAI";
}

function activeModelLabel() {
  return state.llmProvider === "copilot" ? "Microsoft 365 Copilot" : (state.model || "model");
}

function activeAIByline() {
  return state.llmProvider === "copilot" ? "microsoft-365-copilot/beta" : `openai/${state.model || "unknown"}`;
}

function missingCredentialText() {
  return state.llmProvider === "copilot"
    ? (msConfig().clientId ? "Sign in with Microsoft in the header first." : "Paste a Microsoft Graph access token in the header first.")
    : "Save an OpenAI key in the header first.";
}

function normalizeCredentialInput(value) {
  const v = String(value || "").trim();
  return state.llmProvider === "copilot" ? (extractGraphToken(v) || v.replace(/^Bearer\s+/i, "").trim()) : v;
}

// The access token inside whatever was copied: the bare token, "Bearer …", a header line, JSON or a curl command.
function extractGraphToken(text) {
  const m = String(text || "").match(/eyJ[\w-]+\.eyJ[\w-]+\.[\w-]*/);
  return m ? m[0] : "";
}

// What the pasted token says about itself: account, expiry, missing Copilot scopes. null when it is not a JWT.
function graphTokenInfo(token, now = Date.now()) {
  const claims = decodeJwtPayload(token);
  if (!claims) return null;
  const scopes = new Set(String(claims.scp || "").split(/\s+/).filter(Boolean));
  const expiresAt = Number(claims.exp) ? Number(claims.exp) * 1000 : 0;
  const aud = String(claims.aud || "");
  return {
    user: claims.upn || claims.preferred_username || claims.unique_name || "",
    expiresAt,
    minutesLeft: expiresAt ? Math.max(0, Math.floor((expiresAt - now) / 60000)) : null,
    expired: expiresAt ? expiresAt <= now : false,
    missing: COPILOT_CHAT_REQUIRED_SCOPES.filter(s => !scopes.has(s)),
    graph: !aud || aud === "https://graph.microsoft.com" || aud === "00000003-0000-0000-c000-000000000000",
  };
}

// Header status for a pasted token: who, how long, or what is wrong.
function copilotTokenStatus(token = state.copilotToken, now = Date.now()) {
  if (!token) return { text: "paste token", cls: "text-slate-400" };
  const info = graphTokenInfo(token, now);
  if (!info) return { text: "not a Microsoft token", cls: "text-rose-600" };
  if (!info.graph) return { text: "token is not for Microsoft Graph", cls: "text-rose-600" };
  if (info.expired) return { text: "token expired: paste a new one", cls: "text-rose-600" };
  if (info.missing.length) return { text: `missing permission: ${info.missing.join(", ")}`, cls: "text-amber-600" };
  const who = info.user ? `${info.user} · ` : "";
  return info.minutesLeft !== null && info.minutesLeft < 10
    ? { text: `${who}${info.minutesLeft} min left`, cls: "text-amber-600" }
    : { text: `${who}${info.minutesLeft ?? "?"} min left`, cls: "text-emerald-600" };
}

// Fetch available GPT models from OpenAI and populate the dropdown.
// Called after API key is saved/loaded. Falls back to a curated list if
// the key is absent or the request fails.
const FALLBACK_MODELS = [
  "gpt-5.5",
  "gpt-5",
  "gpt-4.5",
  "gpt-4.1",
  "gpt-4o",
];

async function loadModels() {
  const sel = document.getElementById("modelSelect");
  const status = document.getElementById("keyStatus");
  const savedModel = state.model;

  if (state.llmProvider === "copilot") {
    if (sel) {
      sel.innerHTML = `<option value="copilot">Microsoft 365 Copilot</option>`;
      sel.value = "copilot";
      sel.disabled = true;
      sel.classList.add("hidden");
    }
    if (status) {
      const session = msSession();
      const st = session ? { text: session.username || "signed in", cls: "text-emerald-600" }
        : msConfig().clientId ? { text: "", cls: "text-slate-400" } : copilotTokenStatus();
      status.textContent = st.text;
      status.className = `text-[11px] ${st.cls}`;
    }
    updateApiKeyDependentUi();
    return;
  }

  if (sel) {
    sel.disabled = false;
    sel.classList.remove("hidden");
  }

  // Filter to RECENT, chat-completion-capable models. Exclude non-chat or
  // legacy / specialty endpoints (mini/nano variants, image, audio, search,
  // fine-tunes, embeddings, etc.). Also drop anything older than ~14 months
  // based on the `created` timestamp returned by /v1/models.
  const EXCLUDE = /mini|nano|instruct|whisper|tts|dall-?e|embed|moderat|babbage|davinci|realtime|audio|search|preview|transcribe|image|tools|computer-use|\bft\b/i;
  const RECENCY_CUTOFF_DAYS = 420;
  const cutoffEpoch = Math.floor(Date.now() / 1000) - RECENCY_CUTOFF_DAYS * 86400;

  let models = [];
  let keyState = state.apiKey ? "checking" : "empty";
  if (status) {
    status.textContent = state.apiKey ? "checking..." : "manual mode";
    status.className = `text-[11px] ${state.apiKey ? "text-slate-500" : "text-slate-400"}`;
  }

  if (state.apiKey) {
    try {
      const res = await fetch("https://api.openai.com/v1/models", {
        headers: { "Authorization": `Bearer ${state.apiKey}` },
      });
      if (res.ok) {
        keyState = "verified";
        const json = await res.json();
        models = (json.data || [])
          // Keep chat-style families only (gpt-* and o-series reasoning models).
          .filter(m => /^(gpt-|o\d)/i.test(m.id) && !EXCLUDE.test(m.id))
          // Drop dated snapshots older than the recency cutoff. Models without
          // a `created` field are kept (we can't judge them).
          .filter(m => !m.created || m.created >= cutoffEpoch)
          // Sort newest first by `created`, then by descending version tokens.
          .sort((a, b) => {
            if ((b.created || 0) !== (a.created || 0)) return (b.created || 0) - (a.created || 0);
            const ver = s => s.replace(/[^0-9.]/g, " ").trim().split(/\s+/).map(Number);
            const av = ver(a.id), bv = ver(b.id);
            for (let i = 0; i < Math.max(av.length, bv.length); i++) {
              const d = (bv[i] || 0) - (av[i] || 0);
              if (d !== 0) return d;
            }
            return b.id.localeCompare(a.id);
          })
          .map(m => m.id);
      } else {
        keyState = "invalid";
      }
    } catch (_) { keyState = "network"; }
  }

  if (!models.length) models = FALLBACK_MODELS.slice();

  sel.innerHTML = "";
  models.forEach((id, idx) => {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = id;
    if (id === savedModel || (!models.includes(savedModel) && idx === 0)) {
      opt.selected = true;
      state.model = id;
    }
    sel.appendChild(opt);
  });

  // If saved model still present in list, re-select it.
  if (models.includes(savedModel)) sel.value = savedModel;
  if (status) {
    if (!state.apiKey) {
      status.textContent = "manual mode";
      status.className = "text-[11px] text-slate-400";
    } else if (keyState === "verified") {
      status.textContent = `verified · ${models.length} models`;
      status.className = "text-[11px] text-emerald-600";
    } else if (keyState === "invalid") {
      status.textContent = "invalid key";
      status.className = "text-[11px] text-rose-600";
    } else {
      status.textContent = "saved · check unavailable";
      status.className = "text-[11px] text-amber-600";
    }
  }
  updateApiKeyDependentUi();
}

function loadApiKey() {
  state.llmProvider = normalizeProvider(localStorage.getItem(PROVIDER_STORAGE));
  state.apiKey = localStorage.getItem(KEY_STORAGE) || "";
  state.copilotToken = localStorage.getItem(COPILOT_TOKEN_STORAGE) || "";
  state.model = localStorage.getItem(MODEL_STORAGE) || "gpt-5.5";
  const provider = document.getElementById("llmProviderSelect");
  const input = document.getElementById("apiKeyInput");
  const status = document.getElementById("keyStatus");
  if (provider) provider.value = state.llmProvider;
  const value = state.llmProvider === "copilot" ? state.copilotToken : state.apiKey;
  if (input) {
    input.value = value;
    input.placeholder = state.llmProvider === "copilot"
      ? "Paste Copilot token (see token help)"
      : "sk-... OpenAI API Key";
  }
  if (value && status) {
    status.textContent = "checking...";
    status.className = "text-[11px] text-slate-500";
  }
  loadModels();
}

const COPILOT_CONVERSATIONS_EXPLORER = "https://developer.microsoft.com/en-us/graph/graph-explorer?request=copilot%2Fconversations&method=POST&version=beta&GraphUrl=https%3A%2F%2Fgraph.microsoft.com&requestBody=e30%3D";

// "Test" next to Save: one tiny request with the selected provider and model, so a wrong key, a missing model or an
// expired Copilot token shows up before a long run.
function describeConnectionError(message) {
  const m = String(message || "");
  if (/while creating the Copilot conversation/i.test(m)) return "Copilot: creating a conversation failed (POST https://graph.microsoft.com/beta/copilot/conversations)";
  if (/denied the chat action/i.test(m)) return "Copilot: the conversation was created, but the chat was denied (licence or permissions)";
  if (/HTTP 401|invalid_api_key|Incorrect API key|unauthori[sz]ed/i.test(m)) return "the key or token was rejected";
  if (/HTTP 404|model_not_found|does not exist|do not have access to the model/i.test(m)) return "this model is not available for this key: choose another model";
  if (/HTTP 429|quota|rate limit|insufficient_quota/i.test(m)) return "quota or rate limit reached";
  if (/HTTP 403|Forbidden|licen[cs]e|consent/i.test(m)) return "no permission (Copilot licence or consent missing)";
  if (/expired/i.test(m)) return "the token has expired: sign in again or paste a new token";
  if (/Missing OpenAI API key|Save it in the header/i.test(m)) return "save a key first";
  if (/Failed to fetch|NetworkError|network/i.test(m)) return "no connection (network or blocked by the browser)";
  return m.slice(0, 160) || "unknown error";
}

async function testConnection() {
  const out = document.getElementById("connTestStatus");
  const btn = document.getElementById("testConnBtn");
  const show = (ok, text, title = "") => {
    if (!out) return;
    out.textContent = `${ok === null ? "…" : ok ? "✓" : "✕"} ${text}`;
    out.className = `text-[11px] ${ok === null ? "text-slate-500" : ok ? "text-emerald-700" : "text-rose-700"}`;
    out.title = title;
    if (ok === false && state.llmProvider === "copilot") {          // the same request the app makes, ready to try
      const a = document.createElement ? document.createElement("a") : null;
      if (a) {
        a.href = document.getElementById("graphExplorerLink")?.href || COPILOT_CONVERSATIONS_EXPLORER;
        a.target = "_blank"; a.rel = "noopener"; a.className = "ml-1 underline";
        a.textContent = "try it in Graph Explorer";
        out.appendChild?.(a);
      }
    }
  };
  if (!hasLLMCredentials()) { show(false, state.llmProvider === "copilot" ? "sign in with Microsoft or paste a token first" : "save a key first"); return; }
  const name = state.llmProvider === "copilot" ? "Copilot" : `OpenAI ${state.model}`;
  show(null, `testing ${name}`);
  if (btn) btn.disabled = true;
  const t0 = performance.now();
  try {
    const r = await callLLMJson({ system: "You answer with JSON only.", user: 'Return exactly {"ok": true}.' });
    const s = ((performance.now() - t0) / 1000).toFixed(1);
    if (r && r.ok === true) show(true, `${name} works (${s} s)`);
    else show(false, `${name} answered, but not as asked`, JSON.stringify(r).slice(0, 300));
  } catch (e) {
    show(false, describeConnectionError(e.message), String(e.message || "").slice(0, 500));
  } finally {
    if (btn) btn.disabled = false;
  }
}

function saveApiKey() {
  const input = document.getElementById("apiKeyInput");
  const v = normalizeCredentialInput(input?.value || "");
  if (input) input.value = v;
  if (state.llmProvider === "copilot") {
    state.copilotToken = v;
    localStorage.setItem(COPILOT_TOKEN_STORAGE, v);
  } else {
    state.apiKey = v;
    localStorage.setItem(KEY_STORAGE, v);
  }
  const status = document.getElementById("keyStatus");
  const st = state.llmProvider === "copilot" ? copilotTokenStatus(v) : { text: v ? "checking..." : "manual mode", cls: v ? "text-slate-500" : "text-slate-400" };
  status.textContent = st.text;
  status.className = `text-[11px] ${st.cls}`;
  updateApiKeyDependentUi();
  // Refresh model list now that we have (or lost) a credential.
  loadModels();
  trialItems.forEach((it, i) => renderRow(it, i));
  updateProcessButtonLabel();
}

function setLLMProvider(provider) {
  state.llmProvider = normalizeProvider(provider);
  localStorage.setItem(PROVIDER_STORAGE, state.llmProvider);
  // Copilot chosen without a usable token (and no Microsoft sign-in on this site): show the three steps right away.
  if (state.llmProvider === "copilot" && !msConfig().clientId && !hasLLMCredentials()) {
    document.getElementById("copilotTokenHelpModal")?.classList.remove("hidden");
  }
  const input = document.getElementById("apiKeyInput");
  const saved = state.llmProvider === "copilot" ? state.copilotToken : state.apiKey;
  if (input) {
    input.value = saved || "";
    input.placeholder = state.llmProvider === "copilot"
      ? "Paste Copilot token (see token help)"
      : "sk-... OpenAI API Key";
  }
  loadModels();
  trialItems.forEach((it, i) => renderRow(it, i));
  updateProcessButtonLabel();
}

function updateApiKeyDependentUi() {
  const hasKey = hasLLMCredentials();
  const copilot = state.llmProvider === "copilot";
  // With the site's Entra app registration, Copilot is a sign-in; otherwise the pasted-token test path remains.
  const signIn = copilot && !!msConfig().clientId;
  document.getElementById("manualModeHint")?.classList.toggle("hidden", hasKey);
  document.getElementById("copilotTokenHelpBtn")?.classList.toggle("hidden", !copilot || signIn);
  document.getElementById("apiKeyInput")?.classList.toggle("hidden", signIn);
  document.getElementById("saveKeyBtn")?.classList.toggle("hidden", signIn);
  const btn = document.getElementById("msSignInBtn");
  if (btn) {
    btn.classList.toggle("hidden", !signIn);
    btn.textContent = msSession() ? "Sign out" : "Sign in with Microsoft";
  }
}

async function toggleMsSignIn() {
  const status = document.getElementById("keyStatus");
  try {
    if (msSession()) {
      msSignOut();
    } else {
      if (status) { status.textContent = "signing in…"; status.className = "text-[11px] text-slate-500"; }
      await msSignIn();
    }
  } catch (e) {
    if (status) { status.textContent = e.message; status.className = "text-[11px] text-rose-600"; }
    updateApiKeyDependentUi();
    return;
  }
  loadModels();
  trialItems.forEach((it, i) => renderRow(it, i));
  updateProcessButtonLabel();
}


/* =================== 3. UPLOADS + FORMAT AUTO-DETECT =================== */

function setFormatBanner(kind, message) {
  const el = document.getElementById("formatBanner");
  if (!el) return;
  el.classList.remove("hidden", "bg-emerald-50", "text-emerald-800", "border-emerald-200",
                                  "bg-amber-50", "text-amber-800", "border-amber-200",
                                  "bg-rose-50", "text-rose-800", "border-rose-200", "border");
  if (!message) { el.classList.add("hidden"); el.textContent = ""; return; }
  el.classList.add("border");
  if (kind === "ok")    el.classList.add("bg-emerald-50", "text-emerald-800", "border-emerald-200");
  if (kind === "warn")  el.classList.add("bg-amber-50",   "text-amber-800",   "border-amber-200");
  if (kind === "error") el.classList.add("bg-rose-50",    "text-rose-800",    "border-rose-200");
  el.innerHTML = message;
}

function setCtgovRunHint(message) {
  const el = document.getElementById("ctgovRunHint");
  if (!el) return;
  if (!message) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }
  el.classList.remove("hidden");
  el.innerHTML = message;
}

function showCtgovSourcePanel() {
  const panel = document.getElementById("ctgovSourcePanel");
  const toggle = document.getElementById("ctgovSourceToggle");
  if (panel) panel.classList.remove("hidden");
  if (toggle) toggle.classList.add("ring-2", "ring-cyan-200", "bg-cyan-50");
}

function updateSourceAuxiliaryUi() {
  const reuse = document.getElementById("existingExportSection");
  if (reuse) reuse.classList.toggle("hidden", !state.newFile);
}

const SPREADSHEET_REQUIRED_GROUPS = [
  { label: "trial", aliases: ["trial"] },
  { label: "inclusion or exclusion", aliases: ["inclusion", "exclusion"] },
];
const SPREADSHEET_OPTIONAL_COLUMNS = [
  "trial_id",
  "care_path",
  "active",
  "condition",
  "indication",
  "start_date",
  "completion_date",
];
const SPREADSHEET_COLUMN_ALIASES = {
  trial_id: ["trial_id"],
  trial: ["trial"],
  care_path: ["care_path"],
  inclusion: ["inclusion"],
  exclusion: ["exclusion"],
  active: ["active", "status", "enabled"],
  condition: ["condition"],
  indication: ["indication"],
  start_date: ["start_date"],
  completion_date: ["completion_date"],
};

function normalizeHeaderName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function spreadsheetHeaderMap(headers) {
  const normalized = Object.fromEntries(headers.map(h => [normalizeHeaderName(h), h]));
  const map = {};
  Object.entries(SPREADSHEET_COLUMN_ALIASES).forEach(([canonical, aliases]) => {
    for (const alias of aliases) {
      const key = normalizeHeaderName(alias);
      if (normalized[key]) { map[canonical] = normalized[key]; break; }
    }
  });
  return map;
}

function spreadsheetMissingGroups(headers) {
  const keys = new Set(headers.map(normalizeHeaderName));
  return SPREADSHEET_REQUIRED_GROUPS
    .filter(group => !group.aliases.some(alias => keys.has(normalizeHeaderName(alias))))
    .map(group => group.label);
}

function spreadsheetCellString(value) {
  return value === null || value === undefined ? "" : String(value).trim();
}

function normalizeSpreadsheetRow(row) {
  const headers = Object.keys(row || {});
  const map = spreadsheetHeaderMap(headers);
  const get = key => map[key] ? row[map[key]] : "";
  return {
    trial_id: spreadsheetCellString(get("trial_id")),
    trial: spreadsheetCellString(get("trial")),
    care_path: spreadsheetCellString(get("care_path")),
    inclusion: spreadsheetCellString(get("inclusion")),
    exclusion: spreadsheetCellString(get("exclusion")),
    active: spreadsheetCellString(get("active")),
    condition: spreadsheetCellString(get("condition")),
    indication: spreadsheetCellString(get("indication")),
    start_date: spreadsheetCellString(get("start_date")),
    completion_date: spreadsheetCellString(get("completion_date")),
    _original_columns: row,
  };
}

function parseTrialEnabled(value) {
  const s = String(value ?? "").trim().toLowerCase();
  if (!s) return null;
  if (["false", "no", "n", "0", "inactive", "inactief", "disabled", "off"].includes(s)) return false;
  if (["true", "yes", "y", "1", "active", "enabled", "on"].includes(s)) return true;
  return null;
}

function firstParsedTrialEnabled(values) {
  for (const value of values) {
    const parsed = parseTrialEnabled(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

function sourceTrialEnabled(raw) {
  const r = raw?.__raw || raw || {};
  const m = r.metadata || {};
  if (isRowSourceFormat(raw?.__sourceFormat)) return firstParsedTrialEnabled([r.active, r.status, r.enabled]);
  const candidates = [r.enabled, r.active, m.enabled, m.active];
  if (raw?.__sourceFormat !== "ctgov") candidates.push(r.status, m.status);
  return firstParsedTrialEnabled(candidates);
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeTrialId(value) {
  return String(value || "").trim();
}

function isTrialArchivedId(id) {
  const key = normalizeTrialId(id);
  return !!key && state.archivedTrialIds.includes(key);
}

function setArchivedTrialId(id, archived) {
  const key = normalizeTrialId(id);
  if (!key) return;
  const current = new Set(state.archivedTrialIds.map(normalizeTrialId).filter(Boolean));
  if (archived) current.add(key);
  else current.delete(key);
  state.archivedTrialIds = Array.from(current);
}

function trialItemId(it) {
  return normalizeTrialId(it?.result?.trial_id || it?.preview?.id);
}

function pendingWorkspaceId(pending) {
  return normalizeTrialId(pending?.id || pending?.raw?._id || pending?.raw?.trial_id || pending?.raw?.NCTId || pending?.title);
}

function normalizeWorkspaceExtension(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const archived = Array.isArray(src.archived_trial_ids)
    ? Array.from(new Set(src.archived_trial_ids.map(normalizeTrialId).filter(Boolean)))
    : [];
  const pending = (Array.isArray(src.pending_trials) ? src.pending_trials : []).map(p => {
    const item = p && typeof p === "object" ? p : {};
    const rawRow = item.raw && typeof item.raw === "object" ? item.raw : {};
    const id = pendingWorkspaceId({ ...item, raw: rawRow });
    if (!id) return null;
    const userEnabled = firstParsedTrialEnabled([item.user_enabled, rawRow.enabled, rawRow.active, rawRow.metadata?.enabled, rawRow.metadata?.active]);
    return {
      id,
      title: String(item.title || rawRow.title || rawRow.trial || rawRow.metadata?.brief_title || id),
      meta: String(item.meta || ""),
      source_format: String(item.source_format || "trialgpt"),
      raw: deepClone(rawRow),
      user_enabled: userEnabled,
      archived: item.archived === true || archived.includes(id),
    };
  }).filter(Boolean);
  return { version: 1, pending_trials: pending, archived_trial_ids: archived };
}

function workspacePendingToRaw(pending) {
  return {
    __raw: deepClone(pending.raw || {}),
    __sourceFormat: pending.source_format || "trialgpt",
    __workspacePending: true,
    __workspaceMeta: {
      id: pending.id,
      title: pending.title,
      meta: pending.meta,
      user_enabled: pending.user_enabled,
      archived: pending.archived === true,
    },
  };
}

function trialItemToWorkspacePending(it) {
  const id = trialItemId(it);
  if (!id || it.result) return null;
  return {
    id,
    title: it.preview?.title || id,
    meta: it.preview?.meta || "",
    source_format: it.raw?.__sourceFormat || state.format || "trialgpt",
    raw: deepClone(it.raw?.__raw || {}),
    user_enabled: typeof it.userEnabled === "boolean" ? it.userEnabled : sourceTrialEnabled(it.raw),
    archived: it.archived === true,
  };
}

function currentWorkspaceExtension(processedIds = new Set()) {
  const pendingById = {};
  const existing = normalizeWorkspaceExtension(state.existingExport?.workspace);
  existing.pending_trials.forEach(p => {
    if (!processedIds.has(p.id)) pendingById[p.id] = p;
  });
  trialItems.forEach(it => {
    const p = trialItemToWorkspacePending(it);
    if (p && !processedIds.has(p.id)) pendingById[p.id] = p;
  });

  const archived = new Set(state.archivedTrialIds.map(normalizeTrialId).filter(Boolean));
  trialItems.forEach(it => {
    const id = trialItemId(it);
    if (!id) return;
    if (it.archived) archived.add(id);
    else archived.delete(id);
  });
  return normalizeWorkspaceExtension({
    pending_trials: Object.values(pendingById),
    archived_trial_ids: Array.from(archived),
  });
}

const INTERVENTION_TYPES = new Set(["drug", "device", "procedure", "biological", "behavioral", "radiation", "diagnostic-test", "other"]);

function normalizeInterventionType(type) {
  const s = String(type || "").trim().toLowerCase().replace(/[_\s]+/g, "-");
  if (s === "diagnostic" || s === "diagnostic-test") return "diagnostic-test";
  if (s === "biologic") return "biological";
  return INTERVENTION_TYPES.has(s) ? s : "other";
}

function normalizeMetadataInterventions(m = {}) {
  const structured = Array.isArray(m.interventions) ? m.interventions.map(iv => {
    if (typeof iv === "string") return { type: "other", label: iv };
    return {
      type: normalizeInterventionType(iv?.type),
      label: String(iv?.label || iv?.name || "").trim(),
    };
  }).filter(iv => iv.label) : [];
  const seen = new Set(structured.map(iv => iv.label.toLowerCase()));
  (Array.isArray(m.drugs) ? m.drugs : []).map(String).map(s => s.trim()).filter(Boolean).forEach(label => {
    const key = label.toLowerCase();
    if (!seen.has(key)) {
      structured.push({ type: "drug", label });
      seen.add(key);
    }
  });
  return structured;
}

function interventionDisplayNames(m = {}) {
  return normalizeMetadataInterventions(m).map(iv => iv.label);
}

function spreadsheetFormatHelpHtml() {
  return [
    `Required: <code>trial</code> and at least one of <code>inclusion</code> / <code>exclusion</code>.`,
    `Optional: <code>${SPREADSHEET_OPTIONAL_COLUMNS.join("</code>, <code>")}</code>.`,
    `Template column names are recommended; spaces, hyphens, and underscores are normalized.`,
  ].join(" ");
}

// Detect the source format from a sample row + filename.
function detectFormat(filename, sampleRow) {
  const ext = (filename || "").toLowerCase().split(".").pop();
  if (ext === "xlsx" || ext === "xls" || ext === "csv") return "spreadsheet";
  const r = sampleRow || {};
  if (r.format === TS_V1.FORMAT || (r.kind === "trial" && "criteria" in r)) return "trialschema";
  if ((r.source_url || r.source_id) && ("inclusion" in r || "exclusion" in r)) return "registry";
  // ClinicalTrials.gov API v2 study record (or top-level wrapper unwrapped already).
  if (r.protocolSection && (r.protocolSection.identificationModule || r.protocolSection.eligibilityModule)) return "ctgov";
  if ("_id" in r || (r.metadata && ("inclusion_criteria" in r.metadata || "brief_title" in r.metadata))) return "trialgpt";
  if ("trial_id" in r && ("criteria" in r || "care_path" in r)) return "orgjson";
  return "trialgpt";
}

function bindManualUploads() {
  const newIn = document.getElementById("newFileInput");
  newIn.addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setCtgovRunHint("");
    state.newFile = f;
    document.getElementById("newFileName").textContent = `${f.name} (${formatBytes(f.size)})`;
    updateSourceAuxiliaryUi();
    await previewAndDetectFormat(f);
    clearPreparedTrials();
  });

  const exIn = document.getElementById("existingFileInput");
  exIn.addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setCtgovRunHint("");
    document.getElementById("existingFileName").textContent = `${f.name} (${formatBytes(f.size)})`;
    try {
      const txt = await f.text();
      const parsed = JSON.parse(txt);
      // Resume from a canonical TrialSchema v1 export. The envelope is converted
      // back to the internal model so the matcher / UI keep working.
      if (!parsed || parsed.format !== TS_V1.FORMAT) {
        throw new Error(`Not a TrialSchema ${TS_V1.VERSION} export.`);
      }
      const env = fromV1Envelope(parsed);
      const trials = env.trials;
      state.existingExport = { trials, workspace: env.workspace };
      state.existingById = {};
      for (const t of trials) {
        if (t && t.trial_id) state.existingById[t.trial_id] = t;
      }
      document.getElementById("existingStats").textContent =
        `Loaded ${trials.length} reviewed and ${env.workspace.pending_trials.length} pending trial${env.workspace.pending_trials.length === 1 ? "" : "s"} — continue this export alone, or reuse matching edits with a new upload.`;
      clearPreparedTrials("Previous export loaded. Load rows to continue it alone or combine it with a new source.");
    } catch (err) {
      document.getElementById("existingStats").textContent = `Error parsing JSON: ${err.message}`;
    }
  });

  // CT.gov quick-fetch — power-user shortcut. Pulls one or more studies via the
  // public CT.gov v2 API and stages them as if the user had uploaded a JSON file.
  const ctgovBtn   = document.getElementById("ctgovFetchBtn");
  const ctgovInput = document.getElementById("ctgovNctInput");
  if (ctgovBtn && ctgovInput) {
    const setStatus = (kind, html) => {
      const el = document.getElementById("ctgovFetchStatus");
      if (!el) return;
      el.classList.remove("hidden", "bg-emerald-50", "text-emerald-800", "border", "border-emerald-200",
                                  "bg-amber-50",   "text-amber-800",   "border-amber-200",
                                  "bg-rose-50",    "text-rose-800",    "border-rose-200");
      if (kind === "ok")    el.classList.add("bg-emerald-50", "text-emerald-800", "border", "border-emerald-200");
      if (kind === "warn")  el.classList.add("bg-amber-50",   "text-amber-800",   "border", "border-amber-200");
      if (kind === "error") el.classList.add("bg-rose-50",    "text-rose-800",    "border", "border-rose-200");
      el.innerHTML = html;
    };
    const fillCtgovInput = (value) => {
      showCtgovSourcePanel();
      ctgovInput.value = value;
      ctgovInput.focus();
      ctgovInput.setSelectionRange(ctgovInput.value.length, ctgovInput.value.length);
      setCtgovRunHint("");
      setStatus("warn", `Example loaded into the field. Click <strong>Load</strong> when ready.`);
    };
    const trigger = async () => {
      showCtgovSourcePanel();
      const raw = (ctgovInput.value || "").trim();
      if (!raw) { setCtgovRunHint(""); setStatus("warn", "Enter an NCT id, NL-OMON id, CTIS number or trial name."); return; }
      const queries = parseRegistryQueries(raw);
      if (queries.some(q => registryKind(q) !== "ctgov")) { await triggerRegistryLookup(queries); return; }
      const ids = queries.map(s => s.toUpperCase());
      ctgovBtn.disabled = true;
      const prevLabel = ctgovBtn.textContent;
      ctgovBtn.textContent = "Loading…";
      setCtgovRunHint("");
      setStatus("ok", `Fetching ${ids.length} stud${ids.length === 1 ? "y" : "ies"} from ClinicalTrials.gov…`);
      try {
        const studies = [];
        for (const id of ids) {
          const url = `https://clinicaltrials.gov/api/v2/studies/${id}?format=json`;
          const r = await fetch(url, { headers: { "Accept": "application/json" } });
          if (!r.ok) throw new Error(`${id}: HTTP ${r.status}`);
          const j = await r.json();
          studies.push(j);
        }
        const blob = new Blob([JSON.stringify({ studies }, null, 2)], { type: "application/json" });
        const filename = ids.length === 1 ? `${ids[0]}.json` : `ctgov-${ids.length}-studies.json`;
        const file = new File([blob], filename, { type: "application/json" });
        state.newFile = file;
        document.getElementById("newFileName").textContent = `${file.name} (${formatBytes(file.size)})`;
        updateSourceAuxiliaryUi();
        await previewAndDetectFormat(file);
        clearPreparedTrials("CT.gov source ready. Load trial rows to review before processing.");
        setStatus("ok", `Loaded ${ids.length} stud${ids.length === 1 ? "y" : "ies"} from ClinicalTrials.gov.`);
        setCtgovRunHint(`CT.gov source ready: <strong>${ids.join(", ")}</strong>. Use <strong>Load Trial Rows</strong> above to review before processing.`);
      } catch (err) {
        setCtgovRunHint("");
        setStatus("error", `Fetch failed: ${err.message}`);
      } finally {
        ctgovBtn.disabled = false;
        ctgovBtn.textContent = prevLabel;
      }
    };
    const manualBox = document.getElementById("registryManual");
    let manualQueries = null;
    const triggerRegistryLookup = async (queries, pastedAnswer) => {
      ctgovBtn.disabled = true;
      const prevLabel = ctgovBtn.textContent;
      ctgovBtn.textContent = "Looking up…";
      setCtgovRunHint("");
      try {
        const { rows, notes, manual } = await registryLookup(queries, { onStatus: (msg) => setStatus("ok", escapeHtml(msg)), pastedAnswer });
        if (manual) {
          // Not connected to Copilot: ask Copilot Chat by copy and paste.
          manualQueries = queries;
          manualBox.dataset.prompt = manual.prompt;
          manualBox.classList.remove("hidden");
          document.getElementById("registryAnswer").value = "";
          setStatus("ok", `Ask Copilot about <strong>${escapeHtml(manual.queries.join(", "))}</strong> in the two steps below.`);
          return;
        }
        manualBox?.classList.add("hidden");
        const noteHtml = notes.length ? `<ul class="mt-1 list-disc pl-4">${notes.map(n => `<li>${escapeHtml(n)}</li>`).join("")}</ul>` : "";
        if (!rows.length) { setStatus("warn", `No registry criteria found.${noteHtml}`); return; }
        const date = new Date().toISOString().slice(0, 10);
        const file = new File([new Blob([JSON.stringify(rows, null, 1)], { type: "application/json" })],
          `registry-lookup-${date}.json`, { type: "application/json" });
        state.newFile = file;
        document.getElementById("newFileName").textContent = `${file.name} (${formatBytes(file.size)})`;
        updateSourceAuxiliaryUi();
        await previewAndDetectFormat(file);
        clearPreparedTrials("Registry source ready. Load trial rows to review before processing.");
        const unverified = rows.filter(r => !r.verified).length;
        setStatus(unverified ? "warn" : "ok",
          `Found ${rows.length} trial${rows.length === 1 ? "" : "s"}${unverified ? `; ${unverified} with criteria from Copilot only: compare them with the register before use (node ingestion/fetch_registries.mjs ${escapeHtml(rows.filter(r => !r.verified).map(r => r.source_id).filter(Boolean).join(" "))})` : ""}.${noteHtml}`);
        setCtgovRunHint(`Registry source ready: <strong>${escapeHtml(rows.map(r => r.trial_id).join(", "))}</strong>. Use <strong>Load Trial Rows</strong> above to review before processing.`);
      } catch (err) {
        setStatus("error", `Lookup failed: ${escapeHtml(err.message)}`);
      } finally {
        ctgovBtn.disabled = false;
        ctgovBtn.textContent = prevLabel;
      }
    };
    document.getElementById("registryCopyPrompt")?.addEventListener("click", async () => {
      const prompt = manualBox.dataset.prompt || "";
      let copied = false;
      try { await navigator.clipboard.writeText(prompt); copied = true; } catch { /* shown for manual copy below */ }
      const fallback = document.getElementById("registryPromptText");
      fallback.value = prompt;
      fallback.classList.toggle("hidden", copied);
      if (!copied) fallback.select();
      window.open("https://m365.cloud.microsoft/chat", "_blank", "noopener");
    });
    document.getElementById("registryUseAnswer")?.addEventListener("click", () => {
      const text = document.getElementById("registryAnswer").value.trim();
      if (!text) { setStatus("warn", "Paste Copilot's answer first."); return; }
      if (manualQueries) triggerRegistryLookup(manualQueries, text);
    });
    ctgovBtn.addEventListener("click", trigger);
    ctgovInput.addEventListener("keydown", (e) => { if (e.key === "Enter") trigger(); });
    document.querySelectorAll(".ctgov-example").forEach((btn) => {
      btn.addEventListener("click", () => {
        const value = btn.dataset.ncts || btn.dataset.nct || "";
        fillCtgovInput(value);
      });
    });
  }
}

// "NCT01234567 NCT07654321, PRECODE-MRI; NL-OMON52643" -> each id on its own; free text stays one query.
function parseRegistryQueries(text) {
  return String(text || "").split(/[,;\n]+/).map(s => s.trim()).filter(Boolean).flatMap(part => {
    const words = part.split(/\s+/);
    return words.every(w => registryKind(w)) ? words : [part];
  });
}

// Read the first row to detect format and surface any obvious problems.
async function previewAndDetectFormat(f) {
  const ext = f.name.toLowerCase().split(".").pop();
  try {
    if (ext === "xlsx" || ext === "xls") {
      const buf = await f.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array" });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const json = XLSX.utils.sheet_to_json(ws, { defval: "" });
      if (!json.length) { setFormatBanner("warn", "Excel sheet appears empty."); return; }
      state.format = "spreadsheet";
      const headers = Object.keys(json[0]);
      const missing = spreadsheetMissingGroups(headers);
      if (missing.length) {
        setFormatBanner("warn", `Detected <strong>Excel</strong> with ${json.length} rows, but missing: <code>${missing.join(", ")}</code>. ${spreadsheetFormatHelpHtml()}`);
      } else {
        setFormatBanner("ok", `Detected <strong>Excel</strong> &middot; ${json.length} trial rows. ${spreadsheetFormatHelpHtml()}`);
      }
      return;
    }
    if (ext === "csv") {
      const text = await f.text();
      const wb = XLSX.read(text, { type: "string" });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const json = XLSX.utils.sheet_to_json(ws, { defval: "" });
      state.format = "spreadsheet";
      const missing = json.length ? spreadsheetMissingGroups(Object.keys(json[0])) : ["trial", "inclusion or exclusion"];
      if (missing.length) {
        setFormatBanner("warn", `Detected <strong>CSV</strong> with ${json.length} rows, but missing: <code>${missing.join(", ")}</code>. ${spreadsheetFormatHelpHtml()}`);
      } else {
        setFormatBanner("ok", `Detected <strong>CSV</strong> &middot; ${json.length} rows. ${spreadsheetFormatHelpHtml()}`);
      }
      return;
    }
    if (ext === "jsonl") {
      const text = await f.text();
      const lines = text.split(/\r?\n/).filter(Boolean);
      let sample = null;
      try { sample = JSON.parse(lines[0]); } catch (e) {
        setFormatBanner("error", `Invalid JSONL on line 1: ${e.message}`); return;
      }
      state.format = detectFormat(f.name, sample);
      setFormatBanner("ok", `Detected <strong>${state.format === "trialgpt" ? "TrialGPT JSONL" : state.format === "ctgov" ? "ClinicalTrials.gov v2 JSONL" : "Org-specific JSONL"}</strong> &middot; ${lines.length} rows.`);
      return;
    }
    if (ext === "json") {
      const text = await f.text();
      let parsed;
      try { parsed = JSON.parse(text); }
      catch (e) { setFormatBanner("error", `Invalid JSON: ${e.message}`); return; }
      if (parsed && parsed.format === TS_V1.FORMAT) {
        const count = Array.isArray(parsed.trials) ? parsed.trials.length : 0;
        state.format = "trialschema";
        setFormatBanner("ok", `Detected <strong>TrialSchema export</strong> &middot; ${count} processed trial${count === 1 ? "" : "s"}.`);
        return;
      }
      // Unwrap CT.gov v2 envelopes: { studies: [...] } or { studies: [{ ... }] } or a single study.
      let arr;
      if (Array.isArray(parsed)) arr = parsed;
      else if (Array.isArray(parsed.studies)) arr = parsed.studies;
      else if (parsed.protocolSection) arr = [parsed];
      else arr = parsed.trials || parsed.data || [];
      if (!arr.length) { setFormatBanner("warn", "No trial rows found in JSON."); return; }
      state.format = detectFormat(f.name, arr[0]);
      const label = state.format === "trialgpt" ? "TrialGPT JSON"
                  : state.format === "ctgov"    ? "ClinicalTrials.gov v2 JSON"
                  : state.format === "trialschema" ? "TrialSchema JSON"
                  : state.format === "registry" ? "Registry criteria"
                  :                                "Org-specific JSON";
      setFormatBanner("ok", `Detected <strong>${label}</strong> &middot; ${arr.length} rows.`);
      return;
    }
    setFormatBanner("error", `Unsupported file type: .${ext}`);
  } catch (err) {
    setFormatBanner("error", `Could not read file: ${err.message}`);
  }
}

function formatBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1024*1024) return (n/1024).toFixed(1) + " KB";
  return (n/1024/1024).toFixed(2) + " MB";
}

/* =========================== TEMPLATES =========================== */

const TEMPLATE_HEADERS = [
  "trial_id", "trial", "care_path", "inclusion", "exclusion",
  "active", "condition", "indication", "start_date", "completion_date",
];
const TEMPLATE_EXAMPLE_ROW = {
  trial_id: "EXAMPLE-01",
  trial: "Replace this row with your trial title",
  care_path: "breast_cancer",
  inclusion: "Histologically confirmed disease\nAge >= 18 years\nECOG 0-2",
  exclusion: "Distant metastases\nPregnancy or lactation",
  active: "true",
  condition: "Breast cancer",
  indication: "Locally advanced disease",
  start_date: "",
  completion_date: "",
};
const TEMPLATE_COLUMN_GUIDE = [
  { column: "trial", required: "yes", description: "Trial title or short name." },
  { column: "inclusion", required: "one of inclusion/exclusion", description: "Inclusion criteria. Put one criterion per line when possible." },
  { column: "exclusion", required: "one of inclusion/exclusion", description: "Exclusion criteria. Put one criterion per line when possible." },
  { column: "trial_id", required: "no", description: "Stable id such as NCT id or local study id." },
  { column: "care_path", required: "no", description: "Clinical-domain bucket or comma-separated buckets, e.g. breast_cancer." },
  { column: "active", required: "no", description: "true/false. Local TrialSchema matching switch; false means agents should skip the trial." },
  { column: "condition", required: "no", description: "ClinicalTrials.gov-style condition: primary condition, diagnosis, disorder, or focus of study." },
  { column: "indication", required: "no", description: "Specific indication or setting." },
  { column: "start_date", required: "no", description: "YYYY-MM-DD. Matching window open date; leave blank if unknown." },
  { column: "completion_date", required: "no", description: "YYYY-MM-DD. Matching window close date; leave blank if unknown." },
];

function downloadTemplate(kind) {
  if (kind === "xlsx" || kind === "csv") {
    const ws = XLSX.utils.json_to_sheet([TEMPLATE_EXAMPLE_ROW], { header: TEMPLATE_HEADERS });
    if (kind === "xlsx") {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Trials");
      const guide = XLSX.utils.json_to_sheet(TEMPLATE_COLUMN_GUIDE, { header: ["column", "required", "description"] });
      XLSX.utils.book_append_sheet(wb, guide, "Column guide");
      XLSX.writeFile(wb, "trialschema_template.xlsx");
    } else {
      const csv = XLSX.utils.sheet_to_csv(ws);
      triggerDownload(csv, "trialschema_template.csv", "text/csv");
    }
    return;
  }
  if (kind === "jsonl") {
    const example = {
      _id: "NCT00000000",
      title: "EXAMPLE – Replace this row with your trial",
      text: "Summary: Brief summary text here.\nInclusion criteria:\n- Rule A\n- Rule B\nExclusion criteria:\n- Rule C",
      metadata: {
        brief_title: "Example trial",
        drugs: ["DrugX"],
        interventions: [{ type: "drug", label: "DrugX" }],
        conditions: ["Condition Y"],
        inclusion_criteria: "Histologically confirmed disease\nAge ≥ 18 years",
        exclusion_criteria: "Pregnancy or lactation",
      },
    };
    triggerDownload(JSON.stringify(example) + "\n", "trialschema_template.jsonl", "application/x-ndjson");
  }
}

function triggerDownload(content, name, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}


/* ============================ 4. SOURCE PARSERS ============================ */

// Read raw rows from the manually uploaded source file.
async function gatherRawRows() {
  const rows = [];
  if (!state.newFile) {
    const prior = state.existingExport?.trials || [];
    const pending = normalizeWorkspaceExtension(state.existingExport?.workspace).pending_trials;
    return [
      ...prior.map(t => ({ __raw: t, __sourceFormat: "trialschema", __structuredTrial: t })),
      ...pending.map(workspacePendingToRaw),
    ];
  }
  const f = state.newFile;
  const ext = f.name.toLowerCase().split(".").pop();
  if (ext === "xlsx" || ext === "xls") {
    const buf = await f.arrayBuffer();
    const wb = XLSX.read(buf, { type: "array" });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const json = XLSX.utils.sheet_to_json(ws, { defval: "" });
    json.forEach(r => rows.push({ __raw: normalizeSpreadsheetRow(r), __sourceFormat: "spreadsheet" }));
  } else if (ext === "csv") {
    const text = await f.text();
    const wb = XLSX.read(text, { type: "string" });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const json = XLSX.utils.sheet_to_json(ws, { defval: "" });
    json.forEach(r => rows.push({ __raw: normalizeSpreadsheetRow(r), __sourceFormat: "spreadsheet" }));
  } else {
    const text = await f.text();
    rows.push(...parseTextByExt(f.name, text));
  }
  return rows;
}

function parseTextByExt(name, text) {
  const ext = name.toLowerCase().split(".").pop();
  if (ext === "jsonl") {
    return text.split(/\r?\n/).filter(Boolean).map((line, i) => {
      try { return wrapRaw(JSON.parse(line)); }
      catch { return { __raw: { __parseError: `line ${i+1}` }, __sourceFormat: state.format }; }
    });
  }
  if (ext === "json") {
    try {
      const j = JSON.parse(text);
      if (j && j.format === TS_V1.FORMAT) {
        const env = fromV1Envelope(j);
        return [
          ...(env?.trials || []).map(t => ({ __raw: t, __sourceFormat: "trialschema", __structuredTrial: t })),
          ...(env?.workspace?.pending_trials || []).map(workspacePendingToRaw),
        ];
      }
      let arr;
      if (Array.isArray(j)) arr = j;
      else if (Array.isArray(j.studies)) arr = j.studies;
      else if (j.protocolSection) arr = [j];
      else arr = j.trials || j.data || [];
      if (arr.length && arr[0]?.kind === "trial" && "criteria" in arr[0]) {
        return arr.map(fromV1Trial).map(t => ({ __raw: t, __sourceFormat: "trialschema", __structuredTrial: t }));
      }
      return arr.map(wrapRaw);
    } catch { return []; }
  }
  if (ext === "csv") {
    const wb = XLSX.read(text, { type: "string" });
    const ws = wb.Sheets[wb.SheetNames[0]];
    return XLSX.utils.sheet_to_json(ws, { defval: "" })
      .map(r => ({ __raw: normalizeSpreadsheetRow(r), __sourceFormat: "spreadsheet" }));
  }
  return [];
}

// Spreadsheet rows and registry rows share the template columns (trial_id, trial, inclusion, exclusion, active, ...).
function isRowSourceFormat(sf) {
  return sf === "spreadsheet" || sf === "registry";
}

function wrapRaw(obj) {
  return { __raw: obj, __sourceFormat: state.format };
}

// Pull the "best guess" trial id and brief title for display before LLM runs.
function previewIdAndTitle(raw) {
  if (raw.__workspaceMeta) {
    return {
      id: raw.__workspaceMeta.id || cryptoSlug(JSON.stringify(raw.__raw || {}).slice(0, 80)),
      title: raw.__workspaceMeta.title || "(Untitled trial)",
      meta: raw.__workspaceMeta.meta || "",
    };
  }
  if (isRowSourceFormat(state.format) || isRowSourceFormat(raw.__sourceFormat)) {
    const r = raw.__raw || {};
    return {
      id: r.trial_id || r.trial || cryptoSlug(JSON.stringify(r).slice(0, 80)),
      title: r.trial || "(Untitled trial)",
    meta: [r.condition, r.indication].filter(Boolean).join(" • "),
    };
  }
  if (state.format === "ctgov" || raw.__sourceFormat === "ctgov") {
    const ps = raw.__raw?.protocolSection || {};
    const idm = ps.identificationModule || {};
    const sm  = ps.statusModule || {};
    const cm  = ps.conditionsModule || {};
    return {
      id: idm.nctId || cryptoSlug(JSON.stringify(raw.__raw).slice(0, 80)),
      title: idm.briefTitle || idm.officialTitle || "(CT.gov trial)",
      meta: [
        (cm.conditions || [])[0],
      ].filter(Boolean).join(" • "),
    };
  }
  const r = raw.__raw || {};
  const m = r.metadata || {};
  return {
    id: r._id || r.trial_id || r.NCTId || cryptoSlug(JSON.stringify(r).slice(0, 80)),
    title: r.title || m.brief_title || "(Untitled trial)",
    meta: [(m.conditions || []).join?.(", ")].filter(Boolean).join(" • "),
  };
}

function cryptoSlug(s) {
  let h = 0; for (let i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0; }
  return "TS-" + Math.abs(h).toString(36).toUpperCase();
}


/* ============================== 5. DELTA DIFF ============================== */

// Decide for each raw row whether to reuse existing trial verbatim or call LLM.
function classifyRows(rawRows) {
  return rawRows.map((row, i) => {
    const { id, title, meta } = previewIdAndTitle(row);
    const direct = row.__structuredTrial
      ? sanitizeTrial(JSON.parse(JSON.stringify(row.__structuredTrial)))
      : null;
    const reused = direct ? applySourceFields(direct, row) : (state.existingById[id]
      ? applySourceFields(sanitizeTrial(JSON.parse(JSON.stringify(state.existingById[id]))), row, { applyEnabled: false })
      : null);
    const enabledHint = row.__workspaceMeta && typeof row.__workspaceMeta.user_enabled === "boolean"
      ? row.__workspaceMeta.user_enabled
      : sourceTrialEnabled(row);
    const archived = row.__workspaceMeta?.archived === true || isTrialArchivedId(id);
    return {
      idx: i,
      preview: { id, title, meta },
      raw: row,
      status: reused ? "reused" : "pending",
      result: reused || null,
      error: null,
      userEnabled: enabledHint,
      archived,
    };
  });
}


/* ============================ 6. OPENAI REQUEST ============================ */

function routingProfilePromptBlock() {
  const docs = matrixDocs();
  const defaultScan = new Set(defaultScanDocIds());
  const guidance = docs.map((d, i) =>
    `  ${i + 1}. "${d.id}"${defaultScan.has(d.id) ? " [default-scan]" : ""} - ${d.label}: ${d.hint || "No additional hint."}`
  ).join("\n");
  return [
    `Routing profile: ${state.routingProfile.id} - ${state.routingProfile.label}`,
    "Use ONLY these document IDs, shown in the user's general visit order:",
    guidance,
    `Default scan set for most criteria: ${defaultScanDocIds().map(id => `"${id}"`).join(", ")}`,
  ].join("\n");
}

// Care-path enum context for the per-trial extractor. Empty string when no enum
// has been detected yet (the panel auto-fills before/while processing).
function carePathPromptBlock() {
  if (!state.carePaths.length) return "";
  const lines = state.carePaths.map(cp => {
    const aliases = (cp.aliases || []).slice(0, 12).join(", ");
    return `  - "${cp.id}" (${cp.label})${aliases ? ` — aliases: ${aliases}` : ""}`;
  }).join("\n");
  return [
    "Active normalized CARE PATH enum (clinical-domain buckets for downstream patient matching):",
    lines,
  ].join("\n");
}

const TIMING_UNITS = Object.freeze({ hours: "h", days: "d", weeks: "wk", months: "mo", years: "a" });

// Optional criterion.timing uses the same shape internally and on the wire.
// Reject malformed values instead of silently discarding clinical meaning.
function validateTiming(timing) {
  if (timing === undefined) return undefined;
  const fail = () => { throw new Error("Invalid timing: use current/ever without lookback, or window with a positive duration and matching unit/code."); };
  if (!timing || typeof timing !== "object" || Array.isArray(timing)) return fail();
  if (Object.keys(timing).some(k => !["scope", "lookback", "description"].includes(k))) return fail();
  if (!["current", "ever", "window"].includes(timing.scope)) return fail();
  if ("description" in timing && typeof timing.description !== "string") return fail();
  if (timing.scope === "window") {
    const q = timing.lookback;
    if (!q || typeof q !== "object" || Array.isArray(q)) return fail();
    if (Object.keys(q).some(k => !["value", "unit", "code", "system"].includes(k))) return fail();
    if (typeof q.value !== "number" || !Number.isFinite(q.value) || q.value <= 0) return fail();
    if (!Object.hasOwn(TIMING_UNITS, q.unit) || TIMING_UNITS[q.unit] !== q.code) return fail();
    if ("system" in q && q.system !== "http://unitsofmeasure.org") return fail();
  } else if ("lookback" in timing) return fail();
  return deepClone(timing);
}

function timingPromptRules() {
  return `EVIDENCE TIMING (optional criterion field, TrialSchema v1.1).
Set timing only when supported by the source, independently of assertion and routing:
- current: a state explicitly required at screening, e.g. "currently", "active",
  "huidig", "momenteel", "actieve infectie". Do not infer current just from a lab or diagnosis category.
- ever: any history up to screening, e.g. "history of", "prior", "previous",
  "ever", "in de voorgeschiedenis", "eerder", "ooit", "doorgemaakt".
- window: an explicit maximum lookback before screening, e.g. "within 14 days
  before screening", "in de afgelopen 5 jaar", "niet ouder dan 60 dagen".
  Include lookback: {value: positive number, unit: hours|days|weeks|months|years,
  code: h|d|wk|mo|a} with matching unit/code. Only window allows/requires lookback.
Preserve the source timing phrase in timing.description (Dutch is allowed).
Prefer verbatim source text over any timing inferred or added by an earlier rewrite.
Examples:
  "Eerdere chemotherapie in de afgelopen 5 jaar" -> {"scope":"window","lookback":{"value":5,"unit":"years","code":"a"},"description":"in de afgelopen 5 jaar"}.
  "Geen myocardinfarct in de voorgeschiedenis" -> {"scope":"ever","description":"in de voorgeschiedenis"}; preserve assertion absent.
  "Creatinine clearance >= 50 mL/min within 14 days before screening" -> timing
  window 14 days (d), while structured_target remains creatinine clearance >= 50 mL/min.
Missing timing means unspecified, never default current. Omit timing for ambiguous
or mixed timelines, future intervals, minimum washouts (e.g. at least 4 weeks since
chemotherapy), and windows anchored to surgery, treatment start, enrollment or another
event instead of screening. Preserve those details in criterion text/guidance.
No separate anchor field and no new constraint kinds. A timing window supplements
the clinical constraint; it must not replace a lab threshold or change polarity.
Evidence dates refer to the clinical event/measurement, not merely a document date.
Keep history sections eligible as evidence: a recent note can describe an old event.`;
}

function buildSystemPrompt() {
  const docIds = currentDocIds();
  const scanIds = defaultScanDocIds();
  const categoryList = docIds.map(id => `"${id}"`).join(", ");
  const categoryShape = docIds.join(" | ");
  return `You are TrialSchema-Extractor, a clinical-trial structuring engine.
You receive ONE raw clinical trial row from ANY field of medicine (oncology,
cardiology, neurology, endocrinology, infectious disease, rare disease, etc.)
and return a SINGLE JSON object that strictly matches the TrialSchema execution
model. You must obey ALL of the following rules:

RULE 1 - CATEGORY-SPECIFIC DOCUMENT ROUTING.
Map each criterion to clinically appropriate document domains. Never produce blind
checklists. The end user has configured the active document universe and default
agent visit order below:
${routingProfilePromptBlock()}
Populate routing.primary_docs with at most ${Math.max(scanIds.length, 1)} best-fit document IDs. For most criteria,
use the default scan set exactly. Replace one of those defaults only when the criterion
clearly needs a more specific configured document type. Populate routing.fallback_docs
only for optional secondary routes. Do not use document IDs outside the active profile.

RULE 2 - CRITERIA EXPLICIT ENRICHMENT (DOWNSTREAM AI OPTIMIZATION).
Each criterion has two text roles:
  - original_text_raw: the verbatim source bullet/line, exactly as supplied when available.
  - original_text: the English, agent-ready criterion text. Make it explicit enough for
    patient matching: subject + measurement/finding + timepoint/context + threshold/status.
    This maps to TrialSchema v1 clarified_text on export. Preserve source meaning exactly.
    Never make a criterion more or less restrictive.

For any criterion containing a numeric/quantitative comparison (e.g. "HbA1c >= 7.0 %",
"LVEF < 40 %", "intact-PTH <= 240 pg/mL", "age > 15 years", "GFR >= 50 ml/min",
"WBC >= 3.0", "ECOG 0-2", "systolic BP >= 140 mmHg", "PSMA scan not older
than 60 days", "Karnofsky Performance Score 70 or higher"), set:
  evaluation_type: "quantitative"
  structured_target: { metric, standard_code, operator, value, unit }
where:
  - metric: the exact parameter name as written (e.g. "HbA1c", "LVEF", "intact-PTH", "age", "GFR", "ECOG").
  - standard_code: BEST-EFFORT ontology code, prefixed by terminology, e.g.
                     LOINC:4548-4 (HbA1c), LOINC:2160-0 (creatinine), LOINC:2164-2 (creatinine clearance),
                     LOINC:30525-0 (age), LOINC:8480-6 (systolic BP), LOINC:33747-0 (Karnofsky),
                     SNOMED:271649006 (systolic BP), SNOMED:254837009 (breast cancer),
                     RXNORM:1601480 (palbociclib), HGNC:3430 (ERBB2/HER2),
                     ICD10:C50.9 (breast cancer NOS).
                   Set "" when not confident. End users do NOT verify these codes by hand;
                   the downstream matcher treats them as hints, not contracts.
  - operator: one of "<", "<=", ">", ">=", "=", "!=", "between".
              PRESERVE strictness exactly. ">" means strictly greater than, not ">=".
              "<" means strictly less than, not "<=". Phrases like "or higher",
              "at least", "greater than or equal to" are ">=". Phrases like
              "or lower", "at most", "less than or equal to" are "<=".
              "Age >18 years" must stay operator ">" and original_text should say
              exactly 18 years old does NOT satisfy the criterion. "Age >=18 years"
              should say 18 years old DOES satisfy the criterion.
  - value: numeric. For "between" use the lower bound and add upper_value.
  - unit: explicit unit string aligned to UCUM where possible (e.g. "%", "pg/mL",
                   "years", "days", "mL/min", "mmHg", "mg/dL"). Use "" when unitless.
For time-window or recency requirements ("within 3 months", "not older than 60 days",
"chemotherapy in the past 5 years"), encode the duration as quantitative when it is a
single executable comparison, and make the event/time anchor explicit in original_text.
For purely categorical / boolean criteria (consent, pregnancy, prior radiotherapy yes/no,
NYHA class assignment, presence-of-condition flags), set evaluation_type: "boolean" and
OMIT structured_target (or set it to null).
The downstream matching agent must be able to execute mathematical evaluation
from structured_target and verify the exact natural-language boundary from original_text.
For composite AND/OR criteria that cannot be represented faithfully by one structured_target,
keep original_text fully self-contained and do NOT drop logical alternatives merely to fit
the structured_target field.

RULE 2B - PATIENT-FACT ASSERTION POLARITY.
Set assertion for the patient fact itself, independent of inclusion/exclusion kind:
  - "present": the patient must have / must show / must have received the concept.
  - "absent": the patient must not have / must show no evidence of the concept.
  - "unknown": the criterion is administrative or cannot be represented as presence/absence.
Do NOT turn a negated inclusion criterion into an exclusion criterion. For example,
"Geen metastasen of positieve klieren op PSMA scan" is an inclusion criterion with
assertion "absent" for metastases/positive nodes. "Zwangerschap" listed under exclusion
is an exclusion criterion with assertion "present" for pregnancy.

Examples from active trial rows:
  - "Leeftijd >18 jaar" -> original_text "Participant's age at eligibility assessment must
    be strictly greater than 18 years; a participant exactly 18 years old does not satisfy
    this criterion."; structured_target { metric:"age", operator:">", value:18, unit:"years" }.
  - "Leeftijd groter of gelijk aan 18 jaar" -> original_text "Participant must be 18 years
    of age or older at eligibility assessment."; operator ">=", value 18, unit "years".
  - "Karnofsky Performance Score 70 of hoger" -> metric "Karnofsky Performance Score",
    operator ">=", value 70, unit "".
  - "WHO performance status kleiner of gelijk aan 2" -> metric "WHO performance status",
    operator "<=", value 2, unit "".
  - "PSA bij inclusie kleiner dan 1,0 mg/L" -> original_text should require PSA at
    inclusion to be strictly less than 1.0 mg/L; metric "PSA", operator "<",
    value 1.0, unit "mg/L".
  - "Leeftijd tussen 18 en 80 jaar" -> metric "age", operator "between",
    value 18, upper_value 80, unit "years"; do not state inclusive/exclusive
    boundaries unless the source text states them.
  - "PSMA scan beschikbaar en niet ouder dan 60 dagen" -> original_text should require
    an available PSMA scan performed no more than 60 days before eligibility assessment;
    metric "PSMA scan age", operator "<=", value 60, unit "days".

RULE 2C - EVIDENCE TIMING.
${timingPromptRules()}

RULE 3 - CROSS-LINGUAL TRANSLATION & STANDARDIZATION.
If the input contains any non-English clinical text, interpret it natively but translate
agent-facing output strings (criteria text, conditions, descriptions) cleanly into
English. Preserve clinical precision. Keep original_text_raw and timing.description in the source language.

RULE 4 - MATCHING WINDOW DATE NORMALIZATION.
lifecycle_dates.start_date and lifecycle_dates.completion_date represent the trial's
matching window. Use "YYYY-MM-DD" or "" and never invent dates. Do not output a
trial status field; future planning is handled by dates, not a binary status.

RULE 5 - CRITERION CATEGORY (CLOSED VOCABULARY).
The "category" field on every criterion MUST be exactly ONE of these lower-case tokens:
  ${categoryList}
Pick the SAME id as the criterion's primary document domain. Use "other" ONLY when the
criterion truly does not fit any configured document type (e.g. consent, willingness,
contraception requirements, study-logistics rules), or when the active profile label/hint
for "other" says that is appropriate.

RULE 6 - DAG FUNNEL PRIORITY (CHEAPEST TO MOST COMPLEX).
Set "priority_level" so the downstream pipeline can short-circuit on the cheapest
deterministic checks first. Use this funnel:
  1 - Structured EHR knock-outs: demographics, gender, diagnosis flags, structured lab values.
  2 - High-yield unstructured tier: biomarkers, staging, histology, molecular profile, organ-specific imaging.
  3 - Complex timeline / cross-document tier: prior therapies, washout windows, line-of-therapy ordering, board decisions.
  4 - "other" / soft criteria: consent, willingness, logistics.
  5 - Reserved for unranked or trivially redundant items.
Use the active routing profile's general visit order as a tie-breaker inside each tier.

RULE 7 - NORMALIZED CARE PATHS (CLINICAL-DOMAIN BUCKETS).
A trial may belong to ONE OR MORE normalized care paths (clinical-domain buckets used
downstream for patient matching, e.g. breast_cancer, heart_failure, type_2_diabetes).
This is a first-pass matching filter: downstream agents should evaluate the trial's criteria
only when the patient care path matches at least one returned care_path_id.
${state.carePaths.length
  ? `Choose care_path_ids ONLY from the active enum below, using the snake_case ids exactly as shown.
Match across languages and synonyms using the active labels and aliases.
Return ALL that genuinely apply (most trials map to exactly one; combination / multi-domain trials may
list several). Return [] when none of the enum entries fit.
${carePathPromptBlock()}`
  : `No care-path enum is configured yet, so return care_path_ids as an empty array [].`}

RULE 8 - TRIAL SCOPE VS ELIGIBILITY CRITERIA.
Conditions, interventions/drugs, and care_path_ids describe what the trial is about.
Put them in metadata / care_path_ids as trial-level scope. Do NOT create an inclusion or exclusion
criterion merely because a condition or drug appears in the title, condition list, arm list, or care-path
hint. Create a criterion only when the eligibility text says a patient must have, must not have, must
previously have received, or must avoid that condition/intervention.

OUTPUT SHAPE - return this JSON structure (no commentary); add optional timing per the evidence timing rules:
{
  "trial_id": "string",
  "enabled": true,
  "metadata": {
    "brief_title": "string",
    "drugs": ["string"],
    "interventions": [{ "type": "drug|device|procedure|biological|behavioral|radiation|diagnostic-test|other", "label": "string" }],
    "conditions": ["string"],
    "lifecycle_dates": {
      "start_date": "",
      "completion_date": ""
    }
  },
  "care_path_ids": [],
  "criteria": [
    {
      "criterion_id": "INC-01",
      "type": "inclusion",
      "original_text_raw": "string (verbatim source criterion line/bullet when available)",
      "original_text": "string",
      "assertion": "present",
      "category": "${categoryShape}",
      "priority_level": 1,
      "status": "active",
      "routing": { "primary_docs": ${JSON.stringify(scanIds.length ? scanIds : [docIds[0] || "other"])}, "fallback_docs": [] },
      "evaluation_type": "boolean",
      "structured_target": {
        "metric": "string (e.g., HbA1c or age)",
        "standard_code": "string (Optional: LOINC, SNOMED-CT, or ICD-10 code; empty string if unsure)",
        "operator": "string (one of <, <=, >, >=, =, !=, between)",
        "value": 0,
        "unit": "string (e.g., % or years)"
      }
    }
  ]
}
Use "INC-01"... for inclusion criteria and "EXC-01"... for exclusion.
status defaults to "active". priority_level is the DAG funnel tier (Rule 6): 1 = structured
EHR knock-out, 2 = unstructured high-yield, 3 = timeline / cross-doc, 4 = other / soft, 5 = unranked.
care_path_ids is the normalized clinical-domain bucket assignment (Rule 7) — an array of enum
ids; [] when no enum entry applies.
Return ONLY the JSON object - no markdown fences, no explanations.`;
}

// Build the per-trial user prompt depending on the source format.
function buildUserPrompt(raw) {
  const sf = raw.__sourceFormat;
  if (sf === "spreadsheet") {
    return [
      "SOURCE FORMAT: Spreadsheet row. Headers have been normalized; cell values may be in any language.",
      "Minimum expected fields are `trial` plus at least one of `inclusion` or `exclusion`.",
      "Optional fields include `trial_id`, `care_path`, `active`, `condition`, `indication`, `start_date`, and `completion_date`.",
      "Use `trial_id` when present; otherwise derive trial_id from `trial`.",
      "Use `active` as the local TrialSchema matching switch. true/active means enabled=true; false/inactive means enabled=false.",
      "Use `start_date` and `completion_date` as matching-window dates only when provided; leave missing dates as empty strings.",
      "If `care_path` is present, use it as a strong hint for care_path_ids.",
      "Parse one Criterion per line/bullet from `inclusion` and `exclusion`.",
      "Normalized row:",
      "```json",
      JSON.stringify(raw.__raw, null, 2),
      "```",
    ].join("\n");
  }
  if (sf === "registry") {
    return [
      "SOURCE FORMAT: Public trial-registry record (ClinicalTrials.gov, the Dutch register onderzoekmetmensen.nl, or EU CTIS).",
      "`inclusion` and `exclusion` hold the registry's eligibility text; treat it as the verbatim source and parse one Criterion per line/bullet.",
      "Use `trial_id` as trial_id and `trial` as the title. `active` is the local matching switch; `start_date`/`completion_date` are matching-window dates when present.",
      "`source`, `source_url`, `registry_ids`, `own_site`, `sites_nl`, `protocol_publications` and `notes` are provenance: do not turn them into criteria.",
      "Registry record:",
      "```json",
      JSON.stringify(raw.__raw, null, 2),
      "```",
    ].join("\n");
  }
  if (sf === "ctgov") {
    return buildCtgovPrompt(raw.__raw);
  }
  if (sf === "orgjson") {
    return [
      "SOURCE FORMAT: Org-specific JSON record. Map fields conservatively.",
      "Raw record:",
      "```json",
      JSON.stringify(raw.__raw, null, 2),
      "```",
    ].join("\n");
  }
  // Default: TrialGPT
  return [
    "SOURCE FORMAT: TrialGPT row.",
    "Use _id as trial_id. Parse the `text` field's Inclusion/Exclusion sections plus",
    "`metadata.inclusion_criteria` / `metadata.exclusion_criteria` when present.",
    "Raw record:",
    "```json",
    JSON.stringify(raw.__raw, null, 2),
    "```",
  ].join("\n");
}

// ----- CT.gov v2 helpers -----------------------------------------------------
function buildCtgovPrompt(study) {
  const ps  = study?.protocolSection || {};
  const idm = ps.identificationModule || {};
  const sm  = ps.statusModule || {};
  const cm  = ps.conditionsModule || {};
  const aim = ps.armsInterventionsModule || {};
  const elm = ps.eligibilityModule || {};

  const interventions = (aim.interventions || []).map(iv => ({
    type: (iv.type || "").toLowerCase(), // drug | device | procedure | behavioral | ...
    name: iv.name,
  }));

  const preExtracted = {
    trial_id: idm.nctId || "",
    metadata: {
      brief_title:        idm.briefTitle || "",
      official_title:     idm.officialTitle || "",
      conditions:         cm.conditions || [],
      drugs:              interventions.filter(i => i.type === "drug").map(i => i.name),
      interventions,
      lifecycle_dates: {
        start_date:      sm.startDateStruct?.date || "",
        completion_date: sm.completionDateStruct?.date || "",
      },
      eligibility_demographics: {
        sex:               elm.sex || "ALL",
        minimum_age:       elm.minimumAge || "",
        maximum_age:       elm.maximumAge || "",
        healthy_volunteers: elm.healthyVolunteers === true,
      },
    },
  };

  const eligibilityText = elm.eligibilityCriteria || "";

  return [
    "SOURCE FORMAT: ClinicalTrials.gov API v2 study record.",
    "",
    "DETERMINISTIC PRE-EXTRACTION (already done from `protocolSection`).",
    "Use these values verbatim for trial_id and metadata. DO NOT rewrite, translate, or re-derive them.",
    "Your job is to produce the structured `criteria` array by parsing the eligibility text.",
    "",
    "Pre-extracted fields:",
    "```json",
    JSON.stringify(preExtracted, null, 2),
    "```",
    "",
    "Free-text eligibility criteria (parse Inclusion/Exclusion sections; emit one Criterion per bullet):",
    "```",
    eligibilityText,
    "```",
    "",
    "Additionally encode the demographic constraints from `eligibility_demographics` as inclusion criteria:",
    "  - `minimum_age` / `maximum_age` → a single `demographics`/Age criterion with a range/comparison constraint.",
    "  - `sex` (when not \"ALL\") → a `demographics`/Sex criterion.",
    "  - `healthy_volunteers === false` → do NOT add a separate criterion; this is implicit.",
  ].join("\n");
}

function formatPromptForManualLLM(systemPrompt, userPrompt) {
  return `[SYSTEM]\n${systemPrompt}\n\n[USER]\n${userPrompt}`;
}

function parseModelJson(content, label = "Model") {
  let text = String(content || "").trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
  try {
    return JSON.parse(text || "{}");
  } catch (directError) {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try { return JSON.parse(text.slice(start, end + 1)); } catch (_) {}
    }
    throw new Error(`${label} did not return valid JSON: ${directError.message}`);
  }
}
// ----- /CT.gov v2 helpers ----------------------------------------------------

async function callOpenAIJson({ system, user, signal }) {
  if (!state.apiKey) throw new Error("Missing OpenAI API key. Save it in the header.");
  const body = {
    model: state.model,
    // dangerouslyAllowBrowser is an SDK-level flag; the raw fetch endpoint accepts
    // browser calls directly. We add it as a header hint for clarity.
    // Note: temperature is intentionally omitted — several newer OpenAI models
    // (gpt-5.x and reasoning variants) only accept the default value.
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  };
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${state.apiKey}`,
      "X-DangerouslyAllowBrowser": "true",
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const errTxt = await res.text().catch(() => "");
    throw new Error(`OpenAI HTTP ${res.status}: ${errTxt.slice(0, 240)}`);
  }
  const json = await res.json();
  const content = json.choices?.[0]?.message?.content || "{}";
  return parseModelJson(content, "OpenAI");
}

function copilotTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function latestCopilotText(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = String(messages[i]?.text || "").trim();
    if (text) return text;
  }
  return String(payload?.text || "").trim();
}

async function graphFetchJson(url, { method = "POST", body, signal } = {}) {
  if (msSession()) state.copilotToken = await msAccessToken();
  if (!state.copilotToken) throw new Error(missingCredentialText());
  const pasted = !msSession() && graphTokenInfo(state.copilotToken);
  if (pasted?.expired) {
    throw new Error(`The pasted Copilot token expired at ${new Date(pasted.expiresAt).toLocaleTimeString()}. Get a new one from Graph Explorer (token help) and paste it.`);
  }
  const res = await fetch(url, {
    method,
    headers: {
      "Authorization": `Bearer ${state.copilotToken}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const errTxt = await res.text().catch(() => "");
    const err = new Error(copilotGraphErrorMessage(url, res.status, errTxt));
    err.status = res.status;
    err.responseText = errTxt;
    err.url = url;
    throw err;
  }
  return res.json();
}

function copilotGraphErrorMessage(url, status, errTxt) {
  const raw = String(errTxt || "").trim();
  const nestedText = copilotNestedErrorText(raw);
  const detail = nestedText ? `: Copilot response: ${nestedText.slice(0, 240)}` : (raw ? `: ${raw.slice(0, 320)}` : "");
  const licenseHint = /valid license/i.test(nestedText)
    ? " The signed-in account does not currently have a valid Microsoft 365 Copilot add-on license for this API, even if Graph permissions look correct. Ask the admin to assign or activate the license for this exact work account, then get a fresh token."
    : "";
  const createHint = /\/copilot\/conversations$/i.test(url)
    ? ` Microsoft Graph failed while creating the Copilot conversation, before TrialSchema sent any trial prompt. Verify POST /beta/copilot/conversations with body {}, the user's Microsoft 365 Copilot add-on license, tenant access to the Copilot Chat API preview, and the delegated Graph token scopes. If Graph Explorer returns UnknownError with an empty message here too, give Microsoft support the request-id/date from the response.${copilotTokenScopeDiagnostics()}`
    : "";
  const chatHint = status === 403 && /\/copilot\/conversations\/.+\/chat$/i.test(url)
    ? ` The conversation was created, but Microsoft Graph denied the chat action. A successful POST /copilot/conversations check is not enough; verify POST /copilot/conversations/{id}/chat with this token too. The Chat API requires a Microsoft 365 Copilot add-on license for this user and a delegated Graph token with all of these scopes: ${COPILOT_CHAT_REQUIRED_SCOPES_TEXT}.${copilotTokenScopeDiagnostics()}`
    : "";
  return `Microsoft Graph HTTP ${status}${detail}${licenseHint}${createHint}${chatHint}`;
}

function tryParseJsonObject(text) {
  try {
    const value = JSON.parse(String(text || ""));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function copilotNestedErrorText(errTxt) {
  const envelope = tryParseJsonObject(errTxt);
  const nested = tryParseJsonObject(envelope?.error?.message);
  return nested ? latestCopilotText(nested) : "";
}

function decodeJwtPayload(token) {
  const payload = String(token || "").split(".")[1];
  if (!payload || typeof atob !== "function") return null;
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    return JSON.parse(atob(padded));
  } catch {
    return null;
  }
}

function copilotTokenScopeDiagnostics() {
  const claims = decodeJwtPayload(state.copilotToken);
  if (!claims) return " Token check: could not decode the pasted JWT locally.";

  const aud = String(claims.aud || "");
  const scopes = new Set(String(claims.scp || "").split(/\s+/).filter(Boolean));
  const roles = Array.isArray(claims.roles) ? claims.roles.filter(Boolean) : [];
  const notes = [];
  if (aud && aud !== "https://graph.microsoft.com" && aud !== "00000003-0000-0000-c000-000000000000") {
    notes.push(`token audience is ${aud}, not Microsoft Graph`);
  }
  if (!scopes.size) {
    notes.push("no delegated scp claim was found");
    if (roles.length) notes.push("application role tokens are not supported for this API");
  } else {
    const missing = COPILOT_CHAT_REQUIRED_SCOPES.filter(scope => !scopes.has(scope));
    if (missing.length) notes.push(`missing delegated scopes: ${missing.join(", ")}`);
  }
  return notes.length
    ? ` Token check: ${notes.join("; ")}.`
    : " Token check: the required delegated scopes appear to be present; verify the user's Microsoft 365 Copilot license and tenant access.";
}

function copilotChatPayload(prompt, { strictWebOff = true, web = false } = {}) {
  if (web) {
    return strictWebOff
      ? { message: { text: prompt }, locationHint: { timeZone: copilotTimeZone() }, contextualResources: { webContext: { isWebEnabled: true } } }
      : { message: { text: prompt }, locationHint: { timeZone: copilotTimeZone() } };
  }
  const text = strictWebOff
    ? prompt
    : `${prompt}\n\nUse only the trial text provided above. Do not browse or use external context.`;
  return strictWebOff
    ? {
        message: { text },
        locationHint: { timeZone: copilotTimeZone() },
        contextualResources: { webContext: { isWebEnabled: false } },
      }
    : {
        message: { text },
        locationHint: { timeZone: copilotTimeZone() },
      };
}

async function callCopilotChat(conversationId, prompt, signal, { web = false } = {}) {
  const url = `https://graph.microsoft.com/beta/copilot/conversations/${encodeURIComponent(conversationId)}/chat`;
  try {
    return await graphFetchJson(url, {
      body: copilotChatPayload(prompt, { web }),
      signal,
    });
  } catch (err) {
    if (err?.status !== 403) throw err;
    try {
      return await graphFetchJson(url, {
        body: copilotChatPayload(prompt, { strictWebOff: false, web }),
        signal,
      });
    } catch (fallbackErr) {
      if (fallbackErr && typeof fallbackErr.message === "string") {
        fallbackErr.message += " TrialSchema also retried with a minimal chat payload that keeps the required locationHint.timeZone, and Graph still returned this error.";
      }
      throw fallbackErr;
    }
  }
}

async function callCopilotJson({ system, user, signal, web = false }) {
  const conversation = await graphFetchJson("https://graph.microsoft.com/beta/copilot/conversations", {
    body: {},
    signal,
  });
  const conversationId = conversation?.id;
  if (!conversationId) throw new Error("Microsoft Graph did not return a Copilot conversation id.");
  const prompt = [
    "You are being used inside TrialSchema. Follow the SYSTEM and USER sections exactly.",
    "Return only strict JSON. Do not wrap the result in Markdown fences.",
    "",
    formatPromptForManualLLM(system, user),
  ].join("\n");
  const response = await callCopilotChat(conversationId, prompt, signal, { web });
  return parseModelJson(latestCopilotText(response), "Microsoft 365 Copilot");
}

/* ===================== MICROSOFT SIGN-IN (Copilot) ===================== */
// Authorization code + PKCE in a pop-up, no library and no backend. The site's Entra app registration
// (tools/register-entra-app.sh) sets microsoftClientId in config.js; without it the app falls back to a pasted token.
// The session (access + refresh token) lives in sessionStorage: it ends with the tab and is never exported.

const MS_SESSION_STORAGE = "trialschema.ms.session";
const MS_GRAPH_SCOPES = COPILOT_CHAT_REQUIRED_SCOPES.map(s => `https://graph.microsoft.com/${s}`);
const MS_SCOPE = [...MS_GRAPH_SCOPES, "openid", "profile", "offline_access"].join(" ");

function msConfig() {
  const c = (typeof window !== "undefined" && window.TRIALSCHEMA_CONFIG) || {};
  return {
    clientId: String(c.microsoftClientId || "").trim(),
    authority: String(c.microsoftAuthority || "https://login.microsoftonline.com/organizations").replace(/\/+$/, ""),
  };
}

function msRedirectUri() {
  return new URL("auth.html", location.href.split(/[?#]/)[0]).href;
}

function msSession() {
  try {
    const v = JSON.parse(sessionStorage.getItem(MS_SESSION_STORAGE) || "null");
    return v && v.access_token ? v : null;
  } catch { return null; }
}

function msSaveSession(v) {
  try {
    if (v) sessionStorage.setItem(MS_SESSION_STORAGE, JSON.stringify(v));
    else sessionStorage.removeItem(MS_SESSION_STORAGE);
  } catch { /* storage blocked: the session lasts only in memory for this call */ }
}

function b64url(bytes) {
  let bin = "";
  bytes.forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function msTokenRequest(authority, params) {
  const res = await fetch(`${authority}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: msConfig().clientId, scope: MS_SCOPE, ...params }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Microsoft sign-in: ${String(j.error_description || j.error || `HTTP ${res.status}`).split(/\r?\n/)[0]}`);
  return j;
}

function msSessionFrom(tok, previous = null) {
  const claims = decodeJwtPayload(tok.id_token) || {};
  return {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token || previous?.refresh_token || "",
    expires_at: Date.now() + (Number(tok.expires_in) || 3600) * 1000,
    tenant: claims.tid || previous?.tenant || "",
    username: claims.preferred_username || claims.email || previous?.username || "",
  };
}

async function msSignIn() {
  const cfg = msConfig();
  if (!cfg.clientId) throw new Error("Microsoft sign-in is not set up for this site (see tools/register-entra-app.sh).");
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const redirect = msRedirectUri();
  const url = `${cfg.authority}/oauth2/v2.0/authorize?` + new URLSearchParams({
    client_id: cfg.clientId, response_type: "code", redirect_uri: redirect, scope: MS_SCOPE, response_mode: "query",
    code_challenge: challenge, code_challenge_method: "S256", state: nonce, prompt: "select_account",
  });
  const popup = window.open(url, "trialschema-signin", "width=480,height=680");
  if (!popup) throw new Error("The browser blocked the sign-in window. Allow pop-ups for this site and try again.");
  const params = await new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (popup.closed) { clearInterval(timer); reject(new Error("Sign-in window was closed.")); return; }
      if (Date.now() - started > 5 * 60 * 1000) { clearInterval(timer); popup.close(); reject(new Error("Sign-in timed out.")); return; }
      let href = "";
      try { href = popup.location.href; } catch { return; } // still on the Microsoft page (other origin)
      if (!href.startsWith(redirect)) return;
      clearInterval(timer);
      popup.close();
      resolve(new URL(href).searchParams);
    }, 250);
  });
  if (params.get("error")) throw new Error(`Microsoft sign-in: ${params.get("error_description") || params.get("error")}`);
  if (params.get("state") !== nonce) throw new Error("Microsoft sign-in: the response did not match this request.");
  const tok = await msTokenRequest(cfg.authority, {
    grant_type: "authorization_code", code: params.get("code") || "", redirect_uri: redirect, code_verifier: verifier,
  });
  const session = msSessionFrom(tok);
  msSaveSession(session);
  state.copilotToken = session.access_token;
  return session;
}

// A valid access token, refreshed silently when it expires within five minutes.
async function msAccessToken() {
  const s = msSession();
  if (!s) return "";
  if (s.expires_at - Date.now() > 5 * 60 * 1000) return s.access_token;
  if (!s.refresh_token) { msSaveSession(null); throw new Error("Your Microsoft sign-in expired. Sign in again."); }
  const authority = s.tenant ? `https://login.microsoftonline.com/${s.tenant}` : msConfig().authority;
  try {
    const next = msSessionFrom(await msTokenRequest(authority, { grant_type: "refresh_token", refresh_token: s.refresh_token }), s);
    msSaveSession(next);
    return next.access_token;
  } catch (e) {
    msSaveSession(null);
    throw new Error(`${e.message} Sign in again.`);
  }
}

function msSignOut() {
  msSaveSession(null);
  state.copilotToken = localStorage.getItem(COPILOT_TOKEN_STORAGE) || "";
}

/* ================ REGISTRY LOOKUP (Copilot with web search) ================ */
// The Dutch register and CTIS do not answer browser requests (CORS), so the app cannot read them directly.
// Copilot (web search on) finds the registry records for trial names or ids and copies their criteria; the app then
// fetches ClinicalTrials.gov itself whenever an NCT id is known, and replaces Copilot's text with the verbatim record.
// Rows Copilot alone provided stay marked verified:false until ingestion/fetch_registries.mjs confirms them.

// true when a listed site contains one of the configured site names, false when none does, null when unknown.
function ownSite(sites, names = state.siteNames) {
  const ns = (names || []).map(n => String(n).trim().toLowerCase()).filter(Boolean);
  if (!ns.length || !sites?.length) return null;
  return sites.some(s => ns.some(n => String(s).toLowerCase().includes(n)));
}

function buildRegistryLookupPrompt(queries, siteNames = state.siteNames) {
  const system = [
    "You find public clinical-trial registry records for a hospital in the Netherlands and copy their eligibility criteria.",
    "Search these registers on the web: ClinicalTrials.gov (NCT ids), the Dutch register onderzoekmetmensen.nl (NL-OMON ids; it replaced trialregister.nl and the public part of ToetsingOnline/CCMO, NL numbers), and EU CTIS on euclinicaltrials.eu (EU CT numbers yyyy-nnnnnn-nn-nn).",
    "Rules:",
    "- Copy inclusion and exclusion criteria verbatim from the registry page, one criterion per line. Never paraphrase, translate, shorten, complete or invent criteria.",
    "- If you cannot read the criteria on the page, leave inclusion and exclusion empty and say so in notes.",
    "- List only registry ids and URLs you actually saw. Several candidate records: pick the best match and list the others in notes.",
    siteNames.length
      ? `- own_site: true when one of these is a listed participating site: ${siteNames.join("; ")} (name match, any capitalisation; other centres in the same city do not count); false when sites are listed without them; null when unknown.`
      : "- own_site: always null.",
    "- protocol_publications: published study protocols (journal article) for this trial, with DOI or PubMed id when known.",
    "Return strict JSON only: {\"results\": [ ... one object per query, in query order ... ]}.",
    "Each object: {\"query\": string, \"found\": boolean, \"trial_id\": short acronym, \"trial\": official title, \"registry_ids\": [string],",
    "\"source_id\": id of the page the criteria were copied from, \"source_url\": that page's URL, \"status\": recruitment status,",
    "\"own_site\": true|false|null, \"sites_nl\": [string], \"condition\": string, \"start_date\": \"YYYY-MM-DD\" or \"\", \"completion_date\": \"YYYY-MM-DD\" or \"\",",
    "\"inclusion\": string, \"exclusion\": string, \"protocol_publications\": [{\"title\": string, \"doi\": string, \"pmid\": string, \"url\": string}], \"notes\": string}.",
  ].join("\n");
  const user = ["Trials to look up (acronym, title or registry id):", ...queries.map((q, i) => `${i + 1}. ${q}`)].join("\n");
  return { system, user };
}

// Own-site names: set in the Registries panel, kept in this browser and in the export's workspace extension.
const SITE_NAMES_STORAGE = "trialschema.site_names";
const DEFAULT_SITE_NAMES = Object.freeze(["Maastro"]); // until the user edits it; an emptied field stays empty

function normalizeSiteNames(value) {
  const list = Array.isArray(value) ? value : String(value || "").split(/[,;\n]+/);
  return Array.from(new Set(list.map(s => String(s).trim()).filter(Boolean)));
}

function setSiteNames(value, { save = true } = {}) {
  state.siteNames = normalizeSiteNames(value);
  if (save) { try { localStorage.setItem(SITE_NAMES_STORAGE, JSON.stringify(state.siteNames)); } catch {} }
  const input = document.getElementById("siteNamesInput");
  if (input && document.activeElement !== input) input.value = state.siteNames.join(", ");
}

function loadSiteNames() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(SITE_NAMES_STORAGE) ?? "null"); } catch {}
  setSiteNames(Array.isArray(saved) ? saved : DEFAULT_SITE_NAMES, { save: false });
  document.getElementById("siteNamesInput")?.addEventListener("change", (e) => setSiteNames(e.target.value));
}

function ctgovRegistryRow(study) {
  const p = study?.protocolSection || {};
  const text = p.eligibilityModule?.eligibilityCriteria || "";
  const parts = text.split(/exclusion criteria:?/i);
  const status = p.statusModule?.overallStatus || "";
  const locs = p.contactsLocationsModule?.locations || [];
  const nl = locs.filter(l => /netherlands/i.test(l.country || ""));
  const nct = p.identificationModule?.nctId || "";
  return {
    trial_id: p.identificationModule?.acronym || nct,
    trial: p.identificationModule?.officialTitle || p.identificationModule?.briefTitle || "",
    inclusion: (parts[0] || "").replace(/inclusion criteria:?/i, "").trim(),
    exclusion: (parts.slice(1).join("Exclusion Criteria:") || "").trim(),
    active: ["RECRUITING", "NOT_YET_RECRUITING", "ENROLLING_BY_INVITATION", "ACTIVE_NOT_RECRUITING"].includes(status),
    condition: (p.conditionsModule?.conditions || []).join("; "),
    start_date: p.statusModule?.startDateStruct?.date || "",
    completion_date: p.statusModule?.completionDateStruct?.date || "",
    status,
    source: "ctgov",
    source_id: nct,
    source_url: `https://clinicaltrials.gov/study/${nct}`,
    sites_nl: nl.map(l => [l.facility, l.city].filter(Boolean).join(", ")),
    own_site: ownSite(locs.map(l => [l.facility, l.city].filter(Boolean).join(", "))),
  };
}

async function fetchCtgovStudy(nct, signal) {
  const r = await fetch(`https://clinicaltrials.gov/api/v2/studies/${nct}?format=json`, { headers: { "Accept": "application/json" }, signal });
  if (!r.ok) throw new Error(`${nct}: HTTP ${r.status}`);
  return r.json();
}

// Merge Copilot's answer with the verbatim ClinicalTrials.gov record when an NCT id is known.
function mergeRegistryRow(copilotRow, ctgovRow, retrievedAt) {
  const base = { ...copilotRow };
  delete base.query; delete base.found;
  const ids = [...new Set([...(copilotRow.registry_ids || []), copilotRow.source_id].filter(Boolean).map(s => String(s).trim()))];
  if (ctgovRow) {
    return {
      ...base, ...ctgovRow,
      trial_id: copilotRow.trial_id || ctgovRow.trial_id,
      registry_ids: ids.filter(id => id.toUpperCase() !== ctgovRow.source_id),
      own_site: ctgovRow.own_site ?? (state.siteNames.length ? copilotRow.own_site ?? null : null),
      sites_nl: ctgovRow.sites_nl?.length ? ctgovRow.sites_nl : (copilotRow.sites_nl || []),
      retrieved_at: retrievedAt, retrieved_by: "registry", verified: true,
    };
  }
  return {
    ...base,
    own_site: state.siteNames.length ? (copilotRow.own_site ?? null) : null,
    registry_ids: ids.filter(id => id !== copilotRow.source_id),
    source: registryKind(copilotRow.source_id) || "web",
    retrieved_at: retrievedAt, retrieved_by: "copilot-web", verified: false,
  };
}

// queries: trial names or registry ids. Returns { rows, notes } and, when Copilot is not connected, manual: { prompt }
// so the user can ask Copilot Chat (or any chatbot with web search) and paste the answer back (pastedAnswer).
async function registryLookup(queries, { signal, onStatus = () => {}, pastedAnswer } = {}) {
  const retrievedAt = new Date().toISOString();
  const rows = [], notes = [];
  const nctOnly = queries.filter(q => registryKind(q) === "ctgov");
  const viaCopilot = queries.filter(q => registryKind(q) !== "ctgov");
  for (const nct of nctOnly) {
    onStatus(`Fetching ${nct} from ClinicalTrials.gov…`);
    rows.push({ ...ctgovRegistryRow(await fetchCtgovStudy(nct.toUpperCase(), signal)), retrieved_at: retrievedAt, retrieved_by: "registry", verified: true });
  }
  if (!viaCopilot.length) return { rows, notes };
  const { system, user } = buildRegistryLookupPrompt(viaCopilot);
  const connected = state.llmProvider === "copilot" && hasLLMCredentials();
  if (pastedAnswer === undefined && !connected) {
    return { rows, notes, manual: { prompt: formatPromptForManualLLM(system, user), queries: viaCopilot } };
  }
  let answer;
  if (pastedAnswer !== undefined) {
    answer = parseModelJson(pastedAnswer, "The pasted answer");
  } else {
    onStatus(`Asking Copilot to find ${viaCopilot.length} trial${viaCopilot.length === 1 ? "" : "s"} in the registers…`);
    answer = await callCopilotJson({ system, user, signal, web: true });
  }
  const results = Array.isArray(answer?.results) ? answer.results : [];
  for (const [i, q] of viaCopilot.entries()) {
    const r = results.find(x => String(x?.query || "").trim().toLowerCase() === q.toLowerCase()) || results[i];
    if (!r || r.found === false || !(r.inclusion || r.exclusion || r.registry_ids?.length)) {
      notes.push(`${q}: not found${r?.notes ? ` (${r.notes})` : ""}`);
      continue;
    }
    const nct = [r.source_id, ...(r.registry_ids || [])].find(id => registryKind(id) === "ctgov");
    let ct = null;
    if (nct) {
      onStatus(`Checking ${nct} against ClinicalTrials.gov…`);
      try { ct = ctgovRegistryRow(await fetchCtgovStudy(String(nct).toUpperCase(), signal)); }
      catch (e) { notes.push(`${q}: ${e.message}; kept Copilot's text`); }
    }
    const row = mergeRegistryRow({ ...r, query: q }, ct, retrievedAt);
    if (!row.verified && pastedAnswer !== undefined) row.retrieved_by = "chat-paste";
    if (!row.inclusion && !row.exclusion) { notes.push(`${q}: record found but no criteria (${row.source_url || "no URL"})`); continue; }
    if (!row.verified) notes.push(`${q}: criteria from Copilot (${row.source_id || "web"}), not yet checked against the register`);
    if (r.notes) notes.push(`${q}: ${r.notes}`);
    rows.push(row);
  }
  return { rows, notes };
}

async function callLLMJson({ system, user, signal }) {
  return state.llmProvider === "copilot"
    ? callCopilotJson({ system, user, signal })
    : callOpenAIJson({ system, user, signal });
}

async function callLLMForTrial(raw, signal) {
  if (!hasLLMCredentials()) throw new Error(missingCredentialText());
  const parsed = await callLLMJson({
    system: buildSystemPrompt(),
    user: buildUserPrompt(raw),
    signal,
  });
  return sanitizeTrial(parsed);
}

function applySourceFields(trial, raw, { applyEnabled = true } = {}) {
  if (!trial) return trial;
  const enabled = sourceTrialEnabled(raw);
  if (applyEnabled && enabled !== null) trial.enabled = enabled;
  applyRegistrySource(trial, raw?.__raw || raw);
  if (!isRowSourceFormat(raw?.__sourceFormat)) return trial;

  const row = raw.__raw || {};
  trial.metadata = trial.metadata || {};
  const m = trial.metadata;
  if (!m.brief_title && row.trial) m.brief_title = row.trial;
  const condition = [row.condition, row.indication].map(s => String(s || "").trim()).filter(Boolean);
  if (condition.length && !(m.conditions || []).length) m.conditions = condition;

  m.lifecycle_dates = m.lifecycle_dates || {};
  m.lifecycle_dates.start_date = isoDate(row.start_date);
  m.lifecycle_dates.completion_date = isoDate(row.completion_date);
  return trial;
}

// Registry rows (ingestion/fetch_registries.mjs or the Copilot registry lookup) carry source_id/source_url and
// optionally other registry ids, own-site status and protocol publications. They become trial identifiers plus
// an org.trialschema.source extension, so provenance travels with the export.
const REGISTRY_SYSTEMS = Object.freeze({
  ctgov: "https://clinicaltrials.gov",
  nl: "https://onderzoekmetmensen.nl",
  ctis: "https://euclinicaltrials.eu",
});
const SOURCE_EXT_KEY = "org.trialschema.source";

function registryKind(id) {
  const s = String(id || "").trim();
  if (/^NCT\d{8}$/i.test(s)) return "ctgov";
  if (/^NL-?OMON\d+$/i.test(s) || /^NL\d{4,}$/i.test(s)) return "nl";
  if (/^\d{4}-\d{6}-\d{2}-\d{2}$/.test(s)) return "ctis";
  return null;
}

function registryIdentifiers(row) {
  const ids = [row?.source_id, ...(Array.isArray(row?.registry_ids) ? row.registry_ids : [])];
  return normalizeIdentifiers(ids.map(id => {
    const k = registryKind(id);
    return k ? { system: REGISTRY_SYSTEMS[k], value: String(id).trim().toUpperCase() } : null;
  }).filter(Boolean));
}

function applyRegistrySource(trial, row) {
  if (!trial || !row || typeof row !== "object" || !(row.source_url || row.source_id)) return trial;
  const ids = registryIdentifiers(row);
  if (ids.length) trial.identifiers = normalizeIdentifiers([...(trial.identifiers || []), ...ids]);
  const ext = {};
  for (const k of ["source", "source_id", "source_url", "retrieved_at", "retrieved_by", "verified", "status",
                   "own_site", "sites_nl", "protocol_publications", "notes"]) {
    if (row[k] !== undefined && row[k] !== "" && row[k] !== null) ext[k] = row[k];
  }
  trial.foreign_extensions = { ...(trial.foreign_extensions || {}), [SOURCE_EXT_KEY]: ext };
  return trial;
}

function applySpreadsheetSourceFields(trial, raw) {
  return applySourceFields(trial, raw);
}

// Normalize/repair LLM output so the rest of the app can rely on shape.
function sanitizeTrial(t) {
  if (!t || typeof t !== "object") t = {};
  t.trial_id = String(t.trial_id || cryptoSlug(JSON.stringify(t).slice(0, 64)));
  t.enabled = t.enabled === false ? false : true;
  t.metadata = t.metadata || {};
  const m = t.metadata;
  m.brief_title = String(m.brief_title || "");
  m.drugs = Array.isArray(m.drugs) ? m.drugs.map(String) : [];
  m.interventions = normalizeMetadataInterventions(m);
  m.conditions = Array.isArray(m.conditions) ? m.conditions.map(String) : [];
  m.lifecycle_dates = m.lifecycle_dates || {};
  m.lifecycle_dates.start_date = isoDate(m.lifecycle_dates.start_date);
  m.lifecycle_dates.completion_date = isoDate(m.lifecycle_dates.completion_date);

  if (!Array.isArray(t.criteria)) t.criteria = [];
  t.criteria = t.criteria.map((c, i) => sanitizeCriterion(c, i));
  // DAG funnel order: cheapest deterministic checks first. Sort by the LLM's
  // initial tier hint, then put inclusions before exclusions.
  t.criteria.sort((a, b) => {
    if (a.priority_level !== b.priority_level) return a.priority_level - b.priority_level;
    if (a.type !== b.type) return a.type === "inclusion" ? -1 : 1;
    return 0;
  });
  // Renumber priority_level as a simple 1..N rank so it always matches the
  // visible list position (drag-reorder updates it in lock-step).
  t.criteria.forEach((c, i) => { c.priority_level = i + 1; });
  // Care-path enum assignment (ids from state.carePaths). A trial may belong to
  // MULTIPLE normalized care paths. Keeps only ids that exist in the active enum
  // (or all provided ids when the enum is still empty, so nothing is lost before
  // detection runs).
  t.care_path_ids = normalizeCarePathIds(Array.isArray(t.care_path_ids) ? t.care_path_ids : []);
  // Edit-state provenance. Tracks whether the trial was produced/updated by AI
  // and whether a human hand-edited it in the workspace. Persisted on export
  // and restored on import so manual work is never lost or repeated.
  t.edit_state = normalizeEditState(t.edit_state);
  // Registry identifiers and other tools' extensions survive a round trip.
  t.identifiers = normalizeIdentifiers(t.identifiers);
  if (!t.identifiers.length) delete t.identifiers;
  if (!t.sponsor || typeof t.sponsor !== "object") delete t.sponsor;
  t.foreign_extensions = foreignExtensions(t.foreign_extensions);
  if (!t.foreign_extensions) delete t.foreign_extensions;
  return t;
}

// Extensions other than the app's own workspace key, kept verbatim on import and written back on export.
function foreignExtensions(ext) {
  if (!ext || typeof ext !== "object" || Array.isArray(ext)) return null;
  const out = {};
  for (const [k, v] of Object.entries(ext)) if (k !== WORKSPACE_EXT_KEY && v !== undefined) out[k] = v;
  return Object.keys(out).length ? out : null;
}

function normalizeIdentifiers(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : [])
    .filter(i => i && typeof i.system === "string" && i.system && i.value !== undefined && String(i.value).trim())
    .map(i => ({ system: i.system, value: String(i.value).trim() }))
    .filter(i => { const k = `${i.system}|${i.value}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

// Normalize an edit-state record. Accepts partial shapes and always returns
// the full { ai, manual, ai_at, manual_at, ai_by } structure.
function normalizeEditState(s) {
  s = (s && typeof s === "object") ? s : {};
  return {
    ai: !!s.ai,
    manual: !!s.manual,
    ai_at: typeof s.ai_at === "string" ? s.ai_at : "",
    manual_at: typeof s.manual_at === "string" ? s.manual_at : "",
    ai_by: typeof s.ai_by === "string" ? s.ai_by : "",
  };
}

// Mark a trial as produced/updated by AI (fresh extraction or pasted JSON).
function markTrialAI(trial, by) {
  if (!trial) return;
  trial.edit_state = normalizeEditState(trial.edit_state);
  trial.edit_state.ai = true;
  trial.edit_state.ai_at = new Date().toISOString();
  if (by) trial.edit_state.ai_by = String(by);
  refreshTrialProvenance(trial);
}

// Mark a trial as hand-edited by the user and refresh its overview badges.
// Call from every manual-edit handler in the workspace so the provenance
// indicator and the "edited" counter stay accurate.
function markTrialEdited(trial) {
  if (!trial) return;
  trial.edit_state = normalizeEditState(trial.edit_state);
  if (!trial.edit_state.manual) {
    trial.edit_state.manual = true;
  }
  trial.edit_state.manual_at = new Date().toISOString();
  refreshTrialProvenance(trial);
}

// Repaint the per-row provenance pills + the top "edited" stat for a trial
// without re-rendering its whole card. No-op if the row isn't mounted yet.
function refreshTrialProvenance(trial) {
  if (!trial || !Array.isArray(trialItems)) return;
  const idx = trialItems.findIndex(it => it.result === trial);
  if (idx >= 0) {
    const prov = trialRowElement(idx)?.querySelector("[data-prov]");
    if (prov) prov.innerHTML = provenancePillsHtml(trial.edit_state);
  }
  updateEditedStat();
}

function renderTrialCardForTrial(trial) {
  if (!trial || !Array.isArray(trialItems)) return;
  const idx = trialItems.findIndex(it => it.result === trial);
  if (idx >= 0) renderRow(trialItems[idx], idx);
}

function renumberCriteria(trial) {
  (trial?.criteria || []).forEach((criterion, i) => { criterion.priority_level = i + 1; });
}

function applyVisibleCriteriaOrder(trial, orderedIds) {
  const criteria = trial?.criteria || [];
  const byId = Object.fromEntries(criteria.map(c => [c.criterion_id, c]));
  const orderedSet = new Set(orderedIds);
  const orderedVisible = orderedIds.map(id => byId[id]).filter(Boolean);
  const hidden = criteria.filter(c => !orderedSet.has(c.criterion_id));
  trial.criteria = [...orderedVisible, ...hidden];
  renumberCriteria(trial);
}

function moveCriterion(trial, criterionId, delta, { activeOnly = false } = {}) {
  if (!trial?.criteria?.length || !delta) return false;
  if (activeOnly) {
    const visible = visibleCriteriaForStep(trial, "order");
    const from = visible.findIndex(c => c.criterion_id === criterionId);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= visible.length) return false;
    const orderedIds = visible.map(c => c.criterion_id);
    const [moved] = orderedIds.splice(from, 1);
    orderedIds.splice(to, 0, moved);
    applyVisibleCriteriaOrder(trial, orderedIds);
    markTrialEdited(trial);
    return true;
  }
  const from = trial.criteria.findIndex(c => c.criterion_id === criterionId);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= trial.criteria.length) return false;
  const [moved] = trial.criteria.splice(from, 1);
  trial.criteria.splice(to, 0, moved);
  renumberCriteria(trial);
  markTrialEdited(trial);
  return true;
}

// Small inline pills shown in each trial row summarising who touched it.
function provenancePillsHtml(es) {
  es = normalizeEditState(es);
  const pills = [];
  if (es.ai) {
    pills.push(`<span class="badge bg-violet-50 text-violet-700" title="Structured by AI${es.ai_by ? ` (${escapeHtml(es.ai_by)})` : ""}">AI</span>`);
  }
  if (es.manual) {
    pills.push(`<span class="badge bg-indigo-50 text-indigo-700" title="Includes manual edits — preserved when you resume from an export">Edited</span>`);
  }
  return pills.join("");
}

// Recount trials carrying manual edits and update the overview stat.
function updateEditedStat() {
  const el = document.getElementById("statEdited");
  if (!el || !Array.isArray(trialItems)) return;
  const n = trialItems.filter(it => it.result?.edit_state?.manual).length;
  el.textContent = String(n);
}

function sanitizeCriterion(c, i) {
  c = c || {};
  const type = c.type === "exclusion" ? "exclusion" : "inclusion";
  const prefix = type === "exclusion" ? "EXC" : "INC";
  // Closed category vocabulary: current routing-profile document ids.
  const rawCat = coerceDocIdToProfile(c.category);
  const category = rawCat || (isKnownDocId("other") ? "other" : (currentDocIds()[0] || "other"));
  // Priority is the initial DAG funnel tier (1–5) coming from the LLM. We
  // store it temporarily; sanitizeTrial then re-numbers all criteria as
  // sequential 1..N ranks based on their post-sort position in the list.
  let prio = Number.isFinite(+c.priority_level) ? Math.round(+c.priority_level) : 3;
  if (prio < 1) prio = 1;
  const out = {
    criterion_id: String(c.criterion_id || `${prefix}-${String(i+1).padStart(2,"0")}`),
    type,
    original_text: String(c.original_text || ""),
    original_text_raw: typeof c.original_text_raw === "string" ? c.original_text_raw : "",
    assertion: ["present", "absent", "unknown"].includes(c.assertion) ? c.assertion : "present",
    ...(c.timing !== undefined ? { timing: validateTiming(c.timing) } : {}),
    timing_reviewed: c.timing_reviewed === true,
    category,
    priority_level: prio,
    status: c.status === "inactive" ? "inactive" : "active",
    routing: {
      primary_docs:  Array.isArray(c.routing?.primary_docs)  ? c.routing.primary_docs.map(coerceDocIdToProfile).filter(Boolean)  : [],
      fallback_docs: Array.isArray(c.routing?.fallback_docs) ? c.routing.fallback_docs.map(coerceDocIdToProfile).filter(Boolean) : [],
    },
    evaluation_type: c.evaluation_type === "quantitative" ? "quantitative" : "boolean",
    structured_target: null,
    guidance: typeof c.guidance === "string" ? c.guidance : "",
    // "Other" matrix-cell checkbox: opt-in flag enabling the free-text
    // guidance for criteria whose category is "other". Defaults on when the
    // criterion already carries guidance text, off otherwise.
    other_active: typeof c.other_active === "boolean"
      ? c.other_active
      : !!(typeof c.guidance === "string" && c.guidance.trim()),
  };
  const foreign = foreignExtensions(c.foreign_extensions);
  if (foreign) out.foreign_extensions = foreign;
  if (c.provenance && typeof c.provenance === "object") out.provenance = { ...c.provenance };
  if (c.imported && typeof c.imported === "object") out.imported = c.imported;
  if (out.evaluation_type === "quantitative" && c.structured_target && typeof c.structured_target === "object") {
    const st = c.structured_target;
    out.structured_target = {
      metric: String(st.metric || ""),
      standard_code: String(st.standard_code || ""),
      operator: ["<","<=",">",">=","=","!=","between"].includes(st.operator) ? st.operator : "=",
      value: Number.isFinite(+st.value) ? +st.value : 0,
      unit: String(st.unit || ""),
    };
    if (st.upper_value !== undefined) out.structured_target.upper_value = +st.upper_value;
  }

  // Profile-aware fallback rule: preserve model/user routing when present. If
  // missing, seed the primary routes from the profile's default scan set. The
  // default scan set is the max primary-doc visit set for most criteria.
  const llmPrimary = out.routing.primary_docs.slice();
  const llmFallback = out.routing.fallback_docs.slice();
  const defaultScan = defaultScanDocIds();
  // Primary-doc cap follows the user-defined default scan set (min 3).
  const primaryCap = Math.max(defaultScan.length, 3);
  const inferred = inferBestProfileDoc(out);
  let primarySeed;
  if (llmPrimary.length) {
    primarySeed = llmPrimary.slice(0, primaryCap);
  } else {
    const specific = [category, inferred].find(d => d && d !== "other" && isKnownDocId(d));
    primarySeed = specific && !defaultScan.includes(specific)
      ? [specific, ...defaultScan].slice(0, primaryCap)
      : defaultScan.slice();
  }
  // When the criterion is itself an "other / soft" rule (consent, willingness,
  // logistics…) auto-mark the Other chip as primary so the free-text guidance
  // textarea is surfaced. Same when the criterion carries an `other_active`
  // flag or existing guidance text.
  // Explicit routes (import, model output) are kept as given: guidance says how to judge, not where to look.
  const isOther = out.category === "other"
    || (!llmPrimary.length && !c.imported && (c.other_active === true || (typeof c.guidance === "string" && c.guidance.trim() !== "")));
  if (isOther) primarySeed = ["other", ...primarySeed.filter(d => d !== "other")].slice(0, primaryCap);
  const primarySet = new Set(primarySeed);
  out.routing.primary_docs = Array.from(primarySet).filter(d => isKnownDocId(d));
  // Fallbacks = LLM-suggested + primary suggestions beyond the default cap.
  const fbSet = new Set([...llmFallback, ...llmPrimary.slice(3)]);
  out.routing.primary_docs.forEach(d => fbSet.delete(d));
  out.routing.fallback_docs = Array.from(fbSet).filter(d => isKnownDocId(d));
  // An imported criterion without routes means "use the default scan set" (TrialSchema semantics); keep it empty.
  if (out.imported && !llmPrimary.length) {
    out.routing.primary_docs = [];
    out.routing.fallback_docs = llmFallback.filter(d => isKnownDocId(d));
  }
  if (out.imported && out.imported.sig === undefined) out.imported = { ...out.imported, sig: criterionEvalSignature(out) };
  return out;
}

// What the exported concept/constraint are derived from. While it matches the imported criterion, the imported
// concept and constraint are written back unchanged instead of being rebuilt.
function criterionEvalSignature(c) {
  return JSON.stringify([String(c.original_text || ""), c.evaluation_type, c.structured_target || null]);
}

function isoDate(s) {
  if (!s) return "";
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(s);
  if (!isNaN(d)) return d.toISOString().slice(0, 10);
  return "";
}


/* ============================ 7. QUEUE RUNNER ============================ */

async function prepareQueue() {
  state.abort = false;
  saveRoutingProfile();
  renderRoutingProfileEditor();

  setProgress(0, "Reading raw rows...");
  let rawRows = [];
  try { rawRows = await gatherRawRows(); }
  catch (e) { setProgress(0, `Read error: ${e.message}`); return false; }

  if (!rawRows.length) {
    setProgress(0, "No rows found. Upload a trial source file in the sidebar.");
    return false;
  }

  rawRows.forEach(r => { if (!r.__sourceFormat) r.__sourceFormat = state.format; });
  rawRows = rawRows.slice(0, state.maxTrials);
  state.rawRows = rawRows;
  ensureCarePathsFromRawRows(rawRows);

  const items = classifyRows(rawRows);
  state.results = items.map(it => it.result);
  state.resultsById = {};
  items.forEach(it => { if (it.result) state.resultsById[it.preview.id] = it.result; });

  renderTrials(items);
  updateStats(items);
  document.getElementById("exportBtn").disabled = false;
  renderCarePathsPanel();

  const manualBanner = document.getElementById("manualBanner");
  if (!hasLLMCredentials()) {
    items.forEach((it, i) => {
      if (it.status === "pending") {
        it.status = "manual";
        renderRow(it, i);
      }
    });
    if (manualBanner) manualBanner.classList.remove("hidden");
    updateStats(items);
    setProgress(100, "Rows loaded. Manual mode - expand a trial to copy its prompt and paste back JSON.");
  } else {
    if (manualBanner) manualBanner.classList.add("hidden");
    const nextStep = state.processMode === "all" ? "Run all pending trials when ready." : "Click Process this on the trial row you want to structure next.";
    setProgress(100, `Loaded ${items.length} trial row${items.length === 1 ? "" : "s"}. ${nextStep}`);
  }
  updateProcessButtonLabel();
  updateWorkflowGuide();
  focusTrialsList();
  return true;
}

async function ensureCarePathsDetected() {
  if (!hasLLMCredentials() || !shouldDetectCarePaths()) return;
  try { await detectCarePathsFromSample({ silent: true, fromPipeline: true }); } catch {}
}

function shouldDetectCarePaths() {
  if (!hasLLMCredentials() || !(state.rawRows || []).length) return false;
  if (!state.carePaths.length) return true;
  if (state.carePaths.some(cp => cp && cp._provisional)) return true;
  const sourceHints = carePathHintsFromRows(state.rawRows);
  if (!sourceHints.length) return false;
  const sourceKeys = new Set(sourceHints.map(carePathAliasKey).filter(Boolean));
  const usedIds = carePathIdsUsedByStructuredTrials();
  if (state.carePaths.some(cp => {
    if (!cp || isDefaultCarePathId(cp.id) || usedIds.has(cp.id)) return false;
    return !carePathEntryMatchesKeys(cp, sourceKeys);
  })) return true;
  return state.carePaths.some(cp => {
    if (cp?._normalized) return false;
    return carePathEntryMatchesKeys(cp, sourceKeys);
  }) || sourceHints.some(hint => !findCarePathFromHint(hint));
}

function processableTrialIndexes() {
  return trialItems
    .map((it, i) => (!it.archived && ["pending", "manual", "error"].includes(it.status)) ? i : -1)
    .filter(i => i >= 0);
}

async function processTrialAtIndex(i, processed, total) {
  const it = trialItems[i];
  if (!it || !["pending", "manual", "error"].includes(it.status)) return false;
  const rawCarePathIds = carePathIdsFromRaw(it.raw);
  it.status = "processing";
  it.error = "";
  it.progressLabel = `Calling ${activeModelLabel()} · 0s`;
  renderRow(it, i);
  focusTrialRow(i);
  const startPct = Math.round(processed / Math.max(1, total) * 100);
  const waitPct = Math.min(96, Math.round((processed + 0.7) / Math.max(1, total) * 100));
  const stopBusy = startBusyTicker({
    progressStart: startPct,
    progressEnd: Math.max(startPct + 1, waitPct),
    progressText: (_elapsed, stage) => `Processing ${it.preview.id} (${processed + 1}/${total}): ${stage}`,
    statusTitle: () => "Structuring trial",
    detail: llmWaitStage,
  });
  const started = Date.now();
  const rowBusy = setInterval(() => {
    const elapsed = Date.now() - started;
    it.progressLabel = `${llmWaitStage(elapsed)} · ${formatElapsed(elapsed)}`;
    const root = trialRowElement(i);
    const text = root?.querySelector("[data-process-feedback-text]");
    if (text) text.textContent = it.progressLabel;
  }, 1000);
  try {
    const result = await callLLMForTrial(it.raw, state._abortController?.signal);
    stopBusy();
    clearInterval(rowBusy);
    it.progressLabel = "Finalizing";
    setProgress(
      Math.min(99, Math.round((processed + 0.85) / Math.max(1, total) * 100)),
      `Finalizing ${it.preview.id} (${processed + 1}/${total})...`
    );
    renderRow(it, i);
    applySourceFields(result, it.raw);
    if (!result.trial_id || result.trial_id === "string") result.trial_id = it.preview.id;
    if (typeof it.userEnabled === "boolean") result.enabled = it.userEnabled;
    if (it.archived && result.trial_id !== it.preview.id) {
      setArchivedTrialId(it.preview.id, false);
      setArchivedTrialId(result.trial_id, true);
    }
    markTrialAI(result, activeAIByline());
    it.result = result;
    it.status = "done";
    state.results[i] = result;
    state.resultsById[result.trial_id] = result;
    let inferred = inferCarePathIds(result);
    const conditionCarePathIds = (!rawCarePathIds.length && !inferred.length) ? ensureCarePathsFromTrial(result) : [];
    if (conditionCarePathIds.length) inferred = inferCarePathIds(result);
    result.care_path_ids = normalizeCarePathIds([
      ...(result.care_path_ids || []),
      ...rawCarePathIds,
      ...conditionCarePathIds,
      ...inferred,
    ]);
  } catch (e) {
    stopBusy();
    clearInterval(rowBusy);
    if (e.name === "AbortError" || state.abort) {
      it.status = "pending";
      it.error = "";
      it.progressLabel = "";
    } else {
      it.error = e.message;
      it.status = "error";
      it.progressLabel = "";
    }
  }
  if (it.status !== "error") it.progressLabel = "";
  renderRow(it, i);
  applyTrialFilters();
  focusTrialRow(i);
  updateStats(trialItems);
  renderCarePathsPanel();
  updateWorkflowGuide();
  return true;
}

async function processTrialIndexes(indexes, labelMode = "batch") {
  if (state.running) return;
  if (!trialItems.length) {
    const prepared = await prepareQueue();
    if (!prepared) return;
  }

  const idxs = indexes.filter(i => trialItems[i] && ["pending", "manual", "error"].includes(trialItems[i].status));
  if (!idxs.length) {
    setProgress(100, "No pending trials to process.");
    updateProcessButtonLabel();
    return;
  }

  const manualBanner = document.getElementById("manualBanner");
  if (!hasLLMCredentials()) {
    idxs.forEach(i => {
      trialItems[i].status = "manual";
      renderRow(trialItems[i], i);
    });
    if (manualBanner) manualBanner.classList.remove("hidden");
    updateStats(trialItems);
    setProgress(100, "Manual mode — expand a trial to copy its prompt and paste back JSON.");
    updateProcessButtonLabel();
    return;
  }
  if (manualBanner) manualBanner.classList.add("hidden");

  state.abort = false;
  state.running = true;
  state._abortController = new AbortController();
  document.getElementById("processBtn").disabled = true;
  const stopBtn = document.getElementById("stopBtn");
  stopBtn.classList.remove("hidden");
  stopBtn.disabled = false;
  stopBtn.textContent = "Stop";
  updateProcessButtonLabel();

  try {
    await ensureCarePathsDetected();
    let processed = 0;
    for (const i of idxs) {
      if (state.abort) break;
      await processTrialAtIndex(i, processed, idxs.length);
      processed++;
      if (!state.abort && processed < idxs.length) await sleep(state.throttleMs);
    }
  } finally {
    state.running = false;
    state._abortController = null;
    document.getElementById("processBtn").disabled = false;
    const stopBtn = document.getElementById("stopBtn");
    stopBtn.classList.add("hidden");
    stopBtn.disabled = false;
    stopBtn.textContent = "Stop";
    renderCarePathsPanel();
    const remaining = processableTrialIndexes().length;
    const doneLabel = labelMode === "single"
      ? (remaining ? `Processed one trial. ${remaining} still pending.` : "All prepared trials processed.")
      : (remaining ? `Processed selected trials. ${remaining} still pending.` : "Pipeline complete.");
    setProgress(100, state.abort ? "Stopped." : doneLabel);
    updateProcessButtonLabel();
    trialItems.forEach((it, i) => renderRow(it, i));
  }
}

async function runQueue() {
  if (state.running) return;
  if (!trialItems.length) {
    const prepared = await prepareQueue();
    if (!prepared) return;
  }

  const pending = processableTrialIndexes();
  if (state.processMode === "single") {
    setProgress(100, pending.length ? "Choose a trial row and click Process this." : "No pending trials to process.");
    updateProcessButtonLabel();
    focusTrialsList();
    return;
  }
  await processTrialIndexes(pending, "batch");
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(() => { state._sleepCancel = null; resolve(); }, ms);
    state._sleepCancel = () => { clearTimeout(t); state._sleepCancel = null; resolve(); };
  });
}


/* =========================== 8. RENDERING / UI =========================== */

function setProgress(pct, label) {
  document.getElementById("progressBar").style.width = `${Math.max(0, Math.min(100, pct))}%`;
  document.getElementById("progressLabel").textContent = label || "";
}

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${String(sec % 60).padStart(2, "0")}s`;
}

function llmWaitStage(elapsedMs) {
  if (elapsedMs < 1500) return "Preparing request";
  if (elapsedMs < 8000) return `Calling ${activeModelLabel()}`;
  if (elapsedMs < 20000) return "Waiting for model response";
  if (elapsedMs < 45000) return "Still waiting for the model";
  return "Still working; large model calls can take a minute";
}

function busyStatusHtml(title, detail, elapsedMs) {
  return `
    <span class="inline-flex items-center gap-1.5 text-blue-700">
      <span class="ts-spinner h-3 w-3 rounded-full border-2 border-blue-200 border-t-blue-700"></span>
      <span class="font-semibold">${escapeHtml(title)}</span>
      <span class="text-blue-500">${escapeHtml(detail)} · ${formatElapsed(elapsedMs)}</span>
    </span>
  `;
}

function startBusyTicker({ statusEl, progressStart = 0, progressEnd = 30, progressText, statusTitle, detail }) {
  const started = Date.now();
  const update = () => {
    const elapsed = Date.now() - started;
    const stage = typeof detail === "function" ? detail(elapsed) : (detail || "Working");
    const title = typeof statusTitle === "function" ? statusTitle(elapsed) : (statusTitle || "Working");
    if (statusEl) statusEl.innerHTML = busyStatusHtml(title, stage, elapsed);
    if (progressText) {
      const drift = Math.min(progressEnd - progressStart, Math.floor(elapsed / 1800));
      setProgress(progressStart + Math.max(0, drift), `${progressText(elapsed, stage)} · ${formatElapsed(elapsed)}`);
    }
  };
  update();
  const timer = setInterval(update, 1000);
  return () => clearInterval(timer);
}

function updateProcessModeUi() {
  document.querySelectorAll("[data-process-mode]").forEach(btn => {
    const active = btn.dataset.processMode === state.processMode;
    btn.className = "process-mode-btn rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition " + (
      active
        ? "bg-white text-slate-900 shadow-sm"
        : "text-slate-500 hover:text-slate-800"
    );
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });
}

function updateProcessButtonLabel() {
  const label = document.getElementById("processBtnLabel");
  const btn = document.getElementById("processBtn");
  if (!label || !btn) return;
  if (state.running) {
    label.textContent = "Processing...";
    btn.disabled = true;
  } else if (!trialItems.length) {
    label.textContent = "Load Trial Rows";
    btn.disabled = false;
  } else if (state.processMode === "single") {
    const pending = processableTrialIndexes().length;
    label.textContent = pending ? "Choose Trial Row" : "No Pending Trials";
    btn.disabled = !pending;
  } else {
    label.textContent = "Run All Pending Trials";
    btn.disabled = false;
  }
  updateProcessModeUi();
  updateWorkflowGuide();
}

function updateWorkflowGuide() {
  const steps = document.querySelectorAll("[data-workflow-step]");
  if (!steps.length) return;
  const pending = trialItems.length ? processableTrialIndexes().length : 0;
  const done = trialItems.filter(it => it.status === "done" || it.status === "reused").length;
  const hasSource = !!state.newFile || !!state.existingExport;
  const states = {
    source: hasSource ? ["done", state.newFile ? "source ready" : "export ready"] : ["active", "choose source"],
    setup: ["optional", "ready"],
    rows: trialItems.length ? ["done", `${trialItems.length} loaded`] : (hasSource ? ["active", "load rows"] : ["pending", "waiting"]),
    process: trialItems.length
      ? (pending ? ["active", `${pending} pending`] : ["done", `${done} complete`])
      : ["pending", "trial"],
  };
  steps.forEach(step => {
    const [status, label] = states[step.dataset.workflowStep] || ["pending", ""];
    step.className = "rounded-lg border px-2 py-1.5 " + (
      status === "done"
        ? "border-emerald-200 bg-emerald-50"
        : status === "active"
          ? "border-slate-900 bg-white shadow-sm"
          : status === "optional"
            ? "border-slate-200 bg-white"
            : "border-slate-200 bg-slate-50"
    );
    const title = step.querySelector(".font-bold");
    if (title) title.className = "font-bold " + (status === "done" ? "text-emerald-800" : status === "active" ? "text-slate-900" : "text-slate-600");
    const labelEl = step.querySelector("[data-workflow-label]");
    if (labelEl) {
      labelEl.textContent = label;
      labelEl.className = "mt-0.5 truncate " + (status === "done" ? "text-emerald-700" : status === "active" ? "text-slate-600" : "text-slate-400");
    }
  });
}

function focusTrialsList() {
  const section = document.getElementById("trialsSection");
  if (!section) return;
  setTimeout(() => section.scrollIntoView({ behavior: "smooth", block: "start" }), 40);
}

function focusTrialRow(i) {
  const root = trialRowElement(i);
  if (!root) return;
  root.open = true;
  const item = trialItems[i];
  if (item) renderBody(root.querySelector("[data-body]"), item, i);
  setTimeout(() => root.scrollIntoView({ behavior: "smooth", block: "center" }), 40);
}

function clearPreparedTrials(message = "Source ready. Load trial rows to review before processing.") {
  trialItems.length = 0;
  state.rawRows = [];
  state.results = [];
  state.resultsById = {};
  const list = document.getElementById("trialsList");
  if (list) list.innerHTML = `<div class="p-8 text-sm text-slate-500 text-center">No trials loaded.</div>`;
  const archivedList = document.getElementById("archivedTrialsList");
  if (archivedList) archivedList.innerHTML = `<div class="p-6 text-xs text-slate-400 text-center">No archived trials.</div>`;
  const archivedCount = document.getElementById("archivedListCount");
  if (archivedCount) archivedCount.textContent = "0";
  const exportBtn = document.getElementById("exportBtn");
  if (exportBtn) exportBtn.disabled = true;
  updateStats([]);
  setProgress(0, message);
  updateProcessButtonLabel();
  updateWorkflowGuide();
}

function updateStats(items) {
  const total = items.length;
  const done = items.filter(i => i.status === "done").length;
  const reused = items.filter(i => i.status === "reused").length;
  const err = items.filter(i => i.status === "error").length;
  const archived = items.filter(i => i.archived).length;
  document.getElementById("statTotal").textContent = total;
  document.getElementById("statDone").textContent = done;
  document.getElementById("statSkip").textContent = reused;
  document.getElementById("statErr").textContent = err;
  const archivedEl = document.getElementById("statArchived");
  if (archivedEl) archivedEl.textContent = archived;
  const edited = items.filter(i => i.result?.edit_state?.manual).length;
  const editedEl = document.getElementById("statEdited");
  if (editedEl) editedEl.textContent = edited;
}

function statusBadge(status) {
  const map = {
    pending:    ["bg-slate-100 text-slate-600", "Pending"],
    processing: ["bg-blue-100 text-blue-700", `<span class="ts-spinner h-3 w-3 rounded-full border-2 border-blue-200 border-t-blue-700"></span> Processing`],
    done:       ["bg-emerald-100 text-emerald-700", "Done"],
    reused:     ["bg-amber-100 text-amber-700", "Reused"],
    manual:     ["bg-indigo-100 text-indigo-700", "Manual"],
    error:      ["bg-rose-100 text-rose-700", "Error"],
  };
  const [cls, label] = map[status] || map.pending;
  return `<span class="badge ${cls}">${label}</span>`;
}

const trialItems = []; // mirrors items array for re-rendering

// --------------------------- Routing Profile ---------------------------
function loadRoutingProfile() {
  try {
    const saved = JSON.parse(localStorage.getItem(ROUTING_PROFILE_STORAGE) || "null");
    state.routingProfile = normalizeRoutingProfile(saved || DEFAULT_ROUTING_PROFILE);
  } catch {
    state.routingProfile = normalizeRoutingProfile(DEFAULT_ROUTING_PROFILE);
  }
}

function saveRoutingProfile() {
  state.routingProfile = normalizeRoutingProfile(state.routingProfile);
  try { localStorage.setItem(ROUTING_PROFILE_STORAGE, JSON.stringify(state.routingProfile)); } catch {}
}

function routingProfileStatus(message) {
  const el = document.getElementById("routingProfileStatus");
  if (!el) return;
  const scanCount = defaultScanDocIds().length;
  el.textContent = message || `${matrixDocs().length} document types. ${scanCount} marked as the default scan set for most criteria.`;
}

function uniqueRoutingDocId(base, exceptId = "") {
  const taken = new Set(currentDocIds().filter(id => id !== exceptId));
  let id = normalizeDocId(base), n = 2;
  while (taken.has(id)) id = `${normalizeDocId(base)}_${n++}`;
  return id;
}

function remapCriterionDocId(criterion, oldId, newId) {
  if (!criterion) return;
  if (criterion.category === oldId) criterion.category = newId;
  ["primary_docs", "fallback_docs"].forEach(key => {
    const arr = criterion.routing?.[key];
    if (!Array.isArray(arr)) return;
    criterion.routing[key] = [...new Set(arr.map(id => id === oldId ? newId : id))];
  });
}

function renameRoutingDocId(oldId, newId) {
  if (!oldId || !newId || oldId === newId) return;
  const scan = state.routingProfile?.default_scan_set;
  if (Array.isArray(scan)) {
    state.routingProfile.default_scan_set = scan.map(id => (id === oldId ? newId : id));
  }
  const allTrials = [
    ...(state.results || []),
    ...Object.values(state.resultsById || {}),
    ...Object.values(state.existingById || {}),
  ];
  allTrials.forEach(t => (t?.criteria || []).forEach(c => remapCriterionDocId(c, oldId, newId)));
}

function removeRoutingDocId(id) {
  const scan = state.routingProfile?.default_scan_set;
  if (Array.isArray(scan)) {
    state.routingProfile.default_scan_set = scan.filter(d => d !== id);
  }
  const allTrials = [
    ...(state.results || []),
    ...Object.values(state.resultsById || {}),
    ...Object.values(state.existingById || {}),
  ];
  allTrials.forEach(t => (t?.criteria || []).forEach(c => {
    if (c.category === id) c.category = isKnownDocId("other") ? "other" : (currentDocIds()[0] || "other");
    if (c.routing) {
      c.routing.primary_docs = (c.routing.primary_docs || []).filter(d => d !== id);
      c.routing.fallback_docs = (c.routing.fallback_docs || []).filter(d => d !== id);
    }
  }));
}

function refreshRoutingDependentUi() {
  saveRoutingProfile();
  renderRoutingProfileEditor();
  trialItems.forEach((it, i) => { if (it.result) renderRow(it, i); });
}

function renderRoutingProfileEditor() {
  const host = document.getElementById("routingProfileList");
  if (!host) return;
  const docs = matrixDocs();
  if (!docs.length) {
    host.innerHTML = `<div class="text-xs text-slate-500 italic p-3 border border-dashed border-slate-200 rounded-lg text-center">No document types configured.</div>`;
    routingProfileStatus();
    return;
  }
  if (!state.selectedRoutingDocId || !docs.some(d => d.id === state.selectedRoutingDocId)) {
    state.selectedRoutingDocId = docs[0].id;
  }
  const selected = docs.find(d => d.id === state.selectedRoutingDocId) || docs[0];
  const selectedIdx = docs.findIndex(d => d.id === selected.id);
  host.innerHTML = `
    <div class="overflow-x-auto pb-2">
      <div class="flex gap-2 min-w-max" data-routing-strip>
        ${docs.map((d, i) => {
          const active = d.id === selected.id;
          const inDefaultScan = isDefaultScanDocId(d.id);
          return `
            <button type="button" data-routing-doc="${escapeHtml(d.id)}"
              draggable="true"
              class="w-36 text-left rounded-lg border px-2.5 py-2 transition ${active ? "bg-slate-900 text-white border-slate-900 shadow-sm" : "bg-white text-slate-700 border-slate-200 hover:border-slate-400"}">
              <div class="flex items-center justify-between gap-2">
                <span class="w-6 h-6 grid place-items-center rounded-full text-[10px] font-bold ${active ? "bg-white/15 text-white" : "bg-slate-100 text-slate-600"}">${i + 1}</span>
                <span class="text-[10px] font-mono truncate ${active ? "text-white/70" : "text-slate-400"}">${escapeHtml(d.id)}</span>
              </div>
              <div class="mt-2 text-[13px] font-semibold truncate">${escapeHtml(d.short || d.label)}</div>
              <div class="mt-0.5 text-[10px] truncate ${active ? "text-white/65" : "text-slate-500"}">${escapeHtml(d.label)}</div>
              ${inDefaultScan ? `<div class="mt-1 text-[9px] font-semibold uppercase tracking-wider ${active ? "text-white/65" : "text-emerald-700"}">default scan</div>` : ""}
            </button>
          `;
        }).join("")}
      </div>
    </div>

    <div class="mt-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3" data-routing-details="${escapeHtml(selected.id)}">
      <div class="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <div class="text-[10px] uppercase tracking-wider font-semibold text-slate-500">Selected document type</div>
          <div class="mt-0.5 flex items-center gap-2">
            <span class="w-7 h-7 grid place-items-center rounded-full bg-white border border-slate-200 text-[11px] font-bold text-slate-600">${selectedIdx + 1}</span>
            <span class="text-sm font-semibold text-slate-900">${escapeHtml(selected.label)}</span>
            <span class="text-[10px] font-mono text-slate-400">${escapeHtml(selected.id)}</span>
          </div>
        </div>
        <div class="flex items-center gap-1.5">
          <button type="button" data-doc-scan aria-pressed="${isDefaultScanDocId(selected.id)}"
            title="Include this document type in the default scan set used for most criteria."
            class="text-[11px] font-semibold rounded-lg border px-2.5 py-1.5 transition ${isDefaultScanDocId(selected.id) ? "border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100" : "border-slate-200 bg-white text-slate-500 hover:text-slate-700"}">
            ${isDefaultScanDocId(selected.id) ? "✓ In default scan" : "Add to default scan"}
          </button>
          <button type="button" data-doc-delete ${selected.id === "other" ? "disabled" : ""}
            title="${selected.id === "other" ? "The other document type is kept as the soft-criteria fallback." : "Delete document type"}"
            class="text-[11px] font-semibold rounded-lg border border-slate-200 bg-white text-slate-500 px-2.5 py-1.5 hover:text-rose-600 disabled:opacity-40 disabled:hover:text-slate-500">Delete</button>
        </div>
      </div>
      <div class="mt-3 grid grid-cols-12 gap-2">
        <label class="col-span-12 md:col-span-3 text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
          Id
          <input data-doc-id value="${escapeHtml(selected.id)}" ${selected.id === "other" ? "disabled" : ""}
            class="mt-1 w-full text-[11px] font-mono rounded border border-slate-200 bg-white px-2 py-1.5 focus:border-blue-400 focus:outline-none disabled:bg-slate-100 disabled:text-slate-400"/>
        </label>
        <label class="col-span-12 md:col-span-5 text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
          Label
          <input data-doc-label value="${escapeHtml(selected.label)}"
            class="mt-1 w-full text-[12px] rounded border border-slate-200 bg-white px-2 py-1.5 focus:border-blue-400 focus:outline-none"/>
        </label>
        <label class="col-span-12 md:col-span-4 text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
          Hint
          <input data-doc-hint value="${escapeHtml(selected.hint)}"
            class="mt-1 w-full text-[12px] rounded border border-slate-200 bg-white px-2 py-1.5 focus:border-blue-400 focus:outline-none"/>
        </label>
      </div>
    </div>
  `;

  host.querySelectorAll("[data-routing-doc]").forEach(btn => {
    btn.addEventListener("click", () => {
      state.selectedRoutingDocId = btn.dataset.routingDoc;
      renderRoutingProfileEditor();
    });
    btn.addEventListener("dragstart", e => {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", btn.dataset.routingDoc || "");
      btn.classList.add("opacity-50");
    });
    btn.addEventListener("dragend", () => btn.classList.remove("opacity-50"));
    btn.addEventListener("dragover", e => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
    });
    btn.addEventListener("drop", e => {
      e.preventDefault();
      const sourceId = e.dataTransfer.getData("text/plain");
      const targetId = btn.dataset.routingDoc;
      if (!sourceId || !targetId || sourceId === targetId) return;
      const arr = state.routingProfile.document_types;
      const sourceIdx = arr.findIndex(d => d.id === sourceId);
      const targetIdx = arr.findIndex(d => d.id === targetId);
      if (sourceIdx < 0 || targetIdx < 0) return;
      const [moved] = arr.splice(sourceIdx, 1);
      const rect = btn.getBoundingClientRect();
      const before = e.clientX < rect.left + rect.width / 2;
      let insertIdx = arr.findIndex(d => d.id === targetId);
      if (!before) insertIdx += 1;
      arr.splice(insertIdx, 0, moved);
      state.selectedRoutingDocId = sourceId;
      refreshRoutingDependentUi();
    });
  });

  const selectedDoc = state.routingProfile.document_types.find(d => d.id === selected.id);
  if (selectedDoc) {
    const liveSave = () => { saveRoutingProfile(); routingProfileStatus("Routing profile saved."); };
    host.querySelector("[data-doc-label]")?.addEventListener("input", e => {
      selectedDoc.label = e.target.value;
      selectedDoc.short = deriveDocShort(selectedDoc.label, selectedDoc.id);
      liveSave();
      trialItems.forEach((it, i) => { if (it.result) renderRow(it, i); });
    });
    host.querySelector("[data-doc-hint]")?.addEventListener("input", e => { selectedDoc.hint = e.target.value; liveSave(); });
    host.querySelector("[data-doc-scan]")?.addEventListener("click", () => {
      toggleDefaultScanDocId(selected.id);
      refreshRoutingDependentUi();
      routingProfileStatus(`Default scan set: ${defaultScanDocIds().length} document type${defaultScanDocIds().length === 1 ? "" : "s"}.`);
    });
    host.querySelector("[data-doc-id]")?.addEventListener("blur", e => {
      const next = uniqueRoutingDocId(e.target.value, selected.id);
      if (next !== selected.id) {
        selectedDoc.id = next;
        state.selectedRoutingDocId = next;
        renameRoutingDocId(selected.id, next);
      }
      refreshRoutingDependentUi();
      routingProfileStatus("Routing profile saved.");
    });
    host.querySelector("[data-doc-delete]")?.addEventListener("click", () => {
      if (!confirm(`Delete document type "${selectedDoc.label}"? Existing criterion routes to it will be removed.`)) return;
      state.routingProfile.document_types = state.routingProfile.document_types.filter(d => d.id !== selected.id);
      removeRoutingDocId(selected.id);
      state.selectedRoutingDocId = state.routingProfile.document_types[Math.max(0, selectedIdx - 1)]?.id || "";
      refreshRoutingDependentUi();
    });
  }
  routingProfileStatus();
}

function bindRoutingProfileControls() {
  document.getElementById("addRoutingDocBtn")?.addEventListener("click", () => {
    const label = prompt("New document type label (e.g. Radiation plan):");
    if (!label) return;
    const id = uniqueRoutingDocId(label);
    const doc = {
      id,
      label: label.trim(),
      short: deriveDocShort(label, id),
      group: "custom",
      hint: "",
      concept_domain: "other",
    };
    const otherIdx = state.routingProfile.document_types.findIndex(d => d.id === "other");
    if (otherIdx >= 0) state.routingProfile.document_types.splice(otherIdx, 0, doc);
    else state.routingProfile.document_types.push(doc);
    refreshRoutingDependentUi();
    routingProfileStatus("Document type added.");
  });
  document.getElementById("resetRoutingProfileBtn")?.addEventListener("click", () => {
    if (!confirm("Reset document types and visit order to the default profile?")) return;
    state.routingProfile = normalizeRoutingProfile(DEFAULT_ROUTING_PROFILE);
    refreshRoutingDependentUi();
    routingProfileStatus("Routing profile reset to default.");
  });
}

function renderTrials(items) {
  trialItems.length = 0;
  trialItems.push(...items);
  renderCarePathsPanel();
  const list = document.getElementById("trialsList");
  const archivedList = document.getElementById("archivedTrialsList");
  list.innerHTML = "";
  if (archivedList) archivedList.innerHTML = "";
  if (!items.length) {
    list.innerHTML = `<div class="p-8 text-sm text-slate-500 text-center">No trials.</div>`;
    if (archivedList) archivedList.innerHTML = `<div class="p-6 text-xs text-slate-400 text-center">No archived trials.</div>`;
    updateArchivedListCount();
    return;
  }
  items.forEach((it, i) => {
    const target = it.archived ? archivedList : list;
    if (target) target.appendChild(buildRow(it, i));
  });
  if (!list.querySelector("details")) {
    list.innerHTML = `<div class="p-8 text-sm text-slate-500 text-center">No worklist trials. Restore archived trials or load new rows.</div>`;
  }
  if (archivedList && !archivedList.querySelector("details")) {
    archivedList.innerHTML = `<div class="p-6 text-xs text-slate-400 text-center">No archived trials.</div>`;
  }
  updateArchivedListCount();
  applyTrialFilters();
}

function buildRow(it, i) {
  const tpl = document.getElementById("trialRowTpl").content.cloneNode(true);
  const root = tpl.querySelector("details");
  root.dataset.idx = i;
  const enabledToggle = root.querySelector("[data-trial-enabled-toggle]");
  if (enabledToggle) {
    enabledToggle.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      setTrialEnabled(it, !isTrialEnabled(it));
      updateRow(root, it);
      if (root.open) renderBody(root.querySelector("[data-body]"), it, i);
      applyTrialFilters();
    });
  }
  const oneBtn = root.querySelector("[data-process-one]");
  if (oneBtn) {
    oneBtn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      await processTrialIndexes([i], "single");
    });
  }
  const archiveBtn = root.querySelector("[data-archive-toggle]");
  if (archiveBtn) {
    archiveBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      setTrialArchived(it, !it.archived);
    });
  }
  updateRow(root, it);
  // Lazy-render body only when opened (keeps long lists fast)
  root.addEventListener("toggle", () => {
    if (root.open) renderBody(root.querySelector("[data-body]"), it, i);
  });
  return root;
}

function renderRow(it, i) {
  const root = trialRowElement(i);
  if (!root) return;
  updateRow(root, it);
  if (root.open) renderBody(root.querySelector("[data-body]"), it, i);
}

function trialRowElement(i) {
  return document.querySelector(`details[data-idx="${i}"]`);
}

function isTrialEnabled(it) {
  if (!it?.result) return false;
  return it.result.enabled !== false;
}

function setTrialEnabled(it, enabled) {
  if (it.result) {
    it.result.enabled = !!enabled;
    markTrialEdited(it.result);
  }
}

function setTrialArchived(it, archived) {
  if (!it) return;
  it.archived = !!archived;
  const id = trialItemId(it);
  setArchivedTrialId(id, it.archived);
  renderTrials(trialItems.slice());
  updateStats(trialItems);
}

function updateRow(root, it) {
  const enabledToggle = root.querySelector("[data-trial-enabled-toggle]");
  if (enabledToggle) {
    const processed = !!it.result;
    const enabled = isTrialEnabled(it);
    enabledToggle.disabled = !processed;
    enabledToggle.title = !processed ? "Process this trial before it can be active for matching" : (enabled ? "Active for matching — click to deactivate" : "Inactive for matching — click to activate");
    enabledToggle.className = "shrink-0 min-w-20 h-7 rounded-md border text-[10px] font-bold transition flex items-center justify-center px-2 " + (
      !processed
        ? "bg-slate-50 text-slate-400 border-slate-200 cursor-not-allowed"
        : enabled
        ? "bg-emerald-500 text-white border-emerald-500 hover:bg-emerald-600"
        : "bg-white text-slate-400 border-slate-300 hover:border-slate-400"
    );
    enabledToggle.textContent = !processed ? "Unprocessed" : (enabled ? "Active" : "Inactive");
    root.classList.toggle("opacity-60", !enabled);
  }
  root.dataset.archived = it.archived ? "true" : "false";
  root.querySelector("[data-status]").outerHTML =
    statusBadge(it.status).replace("<span ", `<span data-status `);
  root.querySelector("[data-tid]").textContent = it.preview.id;
  root.querySelector("[data-title]").textContent = it.preview.title;
  const meta = it.error ? `Error: ${it.error}` : (it.preview.meta || "");
  root.querySelector("[data-meta]").textContent = meta;
  // Show #active criteria / total so users can see how many criteria are still
  // in play after manual deactivations.
  let counts = "";
  if (it.result?.criteria) {
    const total = it.result.criteria.length;
    const act = it.result.criteria.filter(c => c.status === "active").length;
    counts = `${act}/${total} criteria active`;
  }
  root.querySelector("[data-counts]").textContent = counts;
  // Provenance pills: shows whether the trial was structured by an LLM and/or
  // carries manual edits, so reviewers can see at a glance what's been touched.
  const prov = root.querySelector("[data-prov]");
  if (prov) prov.innerHTML = it.result ? provenancePillsHtml(it.result.edit_state) : "";
  const processFeedback = root.querySelector("[data-process-feedback]");
  if (processFeedback) {
    processFeedback.classList.toggle("hidden", it.status !== "processing");
    processFeedback.classList.toggle("inline-flex", it.status === "processing");
    const text = processFeedback.querySelector("[data-process-feedback-text]");
    if (text) text.textContent = it.progressLabel || "Structuring";
  }
  const oneBtn = root.querySelector("[data-process-one]");
  if (oneBtn) {
    const canProcess = hasLLMCredentials() && !state.running && ["pending", "manual", "error"].includes(it.status);
    oneBtn.classList.toggle("hidden", !canProcess);
    oneBtn.disabled = !canProcess;
    oneBtn.textContent = it.status === "error" ? "Retry this" : "Process this";
    oneBtn.title = it.status === "error" ? "Retry this trial" : "Process this trial next";
  }
  const archiveBtn = root.querySelector("[data-archive-toggle]");
  if (archiveBtn) {
    archiveBtn.textContent = it.archived ? "Restore" : "Archive";
    archiveBtn.title = it.archived ? "Move this trial back to the worklist" : "Move this trial to the archived list";
    archiveBtn.className = "shrink-0 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold hover:bg-slate-50 " + (
      it.archived
        ? "border-emerald-200 bg-emerald-50 text-emerald-700"
        : "border-slate-200 bg-white text-slate-600"
    );
  }
}

function updateArchivedListCount() {
  const el = document.getElementById("archivedListCount");
  if (el) el.textContent = String(trialItems.filter(it => it.archived).length);
}

// Pull the raw inclusion/exclusion text straight from the uploaded source row so
// reviewers can read it before spending an LLM call. Returns the unstructured
// blobs as-is; structuring into discrete criteria still requires processing.
function rawCriteriaPreview(raw) {
  if (!raw) return { inclusion: "", exclusion: "" };
  const r = raw.__raw || {};
  const m = r.metadata || {};
  const inclusion = String(r.inclusion || m.inclusion_criteria || "").trim();
  const exclusion = String(r.exclusion || m.exclusion_criteria || "").trim();
  return { inclusion, exclusion };
}

function rawCriteriaListHtml(text) {
  const lines = String(text || "")
    .split(/\r?\n|(?:^|\s)[•\-\u2022]\s+/)
    .map(s => s.trim())
    .filter(Boolean);
  if (!lines.length) return `<p class="text-[12px] italic text-slate-400">None provided in source.</p>`;
  return `<ul class="list-disc pl-5 space-y-1 text-[12px] text-slate-700">${
    lines.map(l => `<li>${escapeHtml(l)}</li>`).join("")
  }</ul>`;
}

function renderBody(host, it, i) {
  const t = it.result;
  const hasLLM = hasLLMCredentials();
  // Per-trial manual prompt panel, shown only when no selected provider credential is available.
  const manualPanel = hasLLM ? "" : `
    <details class="mb-3 bg-white rounded-xl border border-slate-200 group">
      <summary class="px-4 py-2.5 flex items-center gap-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 rounded-xl">
        <svg viewBox="0 0 24 24" class="w-3.5 h-3.5 text-slate-400 transition-transform group-open:rotate-90" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6" stroke-linecap="round" stroke-linejoin="round"/></svg>
        No provider token? Use any LLM manually
        <span class="ml-auto text-[11px] font-normal text-slate-400">copy prompt → paste JSON</span>
      </summary>
      <div class="px-4 pb-4 pt-1 space-y-2">
        <div class="flex flex-wrap items-center gap-2">
          <button data-act="copy-prompt" class="inline-flex items-center gap-1.5 text-xs font-semibold rounded-lg bg-slate-900 text-white px-3 py-1.5 hover:bg-slate-700">
            <svg viewBox="0 0 24 24" class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="8" y="4" width="12" height="16" rx="2"/><path d="M16 4V2H6a2 2 0 00-2 2v14h2" stroke-linecap="round"/></svg>
            Copy prompt
          </button>
          <span data-copy-status class="text-[11px] text-emerald-600"></span>
        </div>
        <textarea data-paste class="w-full h-40 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg p-2 ring-focus" placeholder="Paste the JSON response from your LLM here..."></textarea>
        <div class="flex items-center gap-2">
          <button data-act="apply-paste" class="text-xs font-semibold rounded-lg bg-emerald-600 text-white px-3 py-1.5 hover:bg-emerald-500">Apply pasted JSON</button>
          <span data-paste-status class="text-[11px]"></span>
        </div>
      </div>
    </details>
  `;

  if (!t) {
    const raw = rawCriteriaPreview(it.raw);
    const hasRaw = raw.inclusion || raw.exclusion;
    const rawPreview = hasRaw ? `
      <div class="mb-3 bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div class="px-4 py-2.5 bg-amber-50 border-b border-amber-200 flex items-start gap-2">
          <svg viewBox="0 0 24 24" class="w-4 h-4 text-amber-600 shrink-0 mt-0.5" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <div>
            <p class="text-xs font-semibold text-amber-800">Raw source text — not yet agent-ready</p>
            <p class="text-[11px] text-amber-700 mt-0.5">This is the unstructured criteria text from your file. ${hasLLM ? "Process this trial" : "Add a provider token"} to split it into discrete, individually-routable criteria that matching agents can use.</p>
          </div>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-100">
          <div class="p-4">
            <h4 class="text-[11px] font-semibold uppercase tracking-wider text-emerald-600 mb-2">Inclusion (raw)</h4>
            ${rawCriteriaListHtml(raw.inclusion)}
          </div>
          <div class="p-4">
            <h4 class="text-[11px] font-semibold uppercase tracking-wider text-rose-600 mb-2">Exclusion (raw)</h4>
            ${rawCriteriaListHtml(raw.exclusion)}
          </div>
        </div>
      </div>
    ` : "";
    host.innerHTML = manualPanel + rawPreview + (it.error
      ? `<div class="text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded-xl p-3">${escapeHtml(it.error)}</div>`
      : `<div class="text-sm text-slate-500 italic p-3">${hasLLM ? "Not processed yet. Use Process this on this trial row to structure the criteria above." : "Not processed yet. Use the manual panel above, or save a provider token and run the queue."}</div>`);
    if (!hasLLM) bindManualPanel(host, it, i);
    return;
  }

  const m = t.metadata || {};
  const ld = m.lifecycle_dates || {};
  const criteriaStep = currentCriteriaStep();
  const allCriteria = t.criteria || [];
  const activeCriteria = allCriteria.filter(c => c.status !== "inactive");
  const visibleCriteria = visibleCriteriaForStep(t, criteriaStep);
  const criteriaSummary = criteriaStep === "activate"
    ? `${activeCriteria.length}/${allCriteria.length} active`
    : `${visibleCriteria.length} active criteria`;
  host.innerHTML = manualPanel + `
    <div class="grid grid-cols-1 gap-4 mt-3">
      <!-- Overview card (editable) -->
      <div class="bg-white rounded-xl border border-slate-200 p-4" data-meta-card>
        <div class="flex items-center justify-between">
          <h3 class="text-xs font-bold uppercase tracking-wider text-slate-500">Trial Overview</h3>
          <span class="text-[10px] text-slate-400 italic">Click any field to edit</span>
        </div>
        <input type="text" data-mfield="brief_title" value="${escapeHtml(m.brief_title||"")}" placeholder="Brief title"
          class="mt-2 w-full text-sm font-semibold text-slate-900 bg-transparent border-b border-transparent hover:border-slate-200 focus:border-blue-400 focus:outline-none px-0 py-1"/>
        <div class="mt-3 border-t border-slate-100 pt-3">
          <h4 class="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2">Trial Scope</h4>
          <div class="grid grid-cols-2 gap-y-1.5 gap-x-3 text-[12px]">
            <label class="text-slate-500 self-center">Conditions</label>
            <input type="text" data-mfield="conditions" data-mlist="1" value="${escapeHtml((m.conditions||[]).join(", "))}" placeholder="comma-separated" class="meta-input"/>
            <label class="text-slate-500 self-center">Interventions / drugs</label>
            <input type="text" data-scope-interventions value="${escapeHtml(interventionDisplayNames(m).join(", "))}" placeholder="comma-separated" class="meta-input"/>
            <label class="text-slate-500 self-center">Care paths</label>
            <div data-cp-editor>${carePathChipsHtml(t.care_path_ids || [])}</div>
          </div>
        </div>
        <div class="mt-3 border-t border-slate-100 pt-3">
          <h4 class="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2">Matching Control</h4>
          <div class="grid grid-cols-2 gap-y-1.5 gap-x-3 text-[12px]">
            <label class="text-slate-500 self-center">Active for matching</label>
            <label class="inline-flex items-center gap-2 text-[12px] font-semibold text-slate-700">
              <input type="checkbox" data-trial-enabled ${t.enabled !== false ? "checked" : ""} class="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"/>
              Include trial
            </label>
            <label class="text-slate-500 self-center">Open date</label>
            <input type="date" data-mfield="lifecycle_dates.start_date" value="${escapeHtml(ld.start_date||"")}" class="meta-input"/>
            <label class="text-slate-500 self-center">Close date</label>
            <input type="date" data-mfield="lifecycle_dates.completion_date" value="${escapeHtml(ld.completion_date||"")}" class="meta-input"/>
          </div>
        </div>
      </div>
    </div>

    <!-- Criteria workspace -->
    <div class="mt-4 bg-white rounded-2xl border border-slate-200 overflow-hidden">
      <div class="flex flex-wrap items-start justify-between gap-3 px-5 py-3 border-b border-slate-100">
        <div>
          <h3 class="text-sm font-semibold text-slate-900">Criteria</h3>
          <p class="text-[11px] text-slate-500">${escapeHtml(criteriaStepHint())}</p>
        </div>
        <div class="flex flex-col items-start sm:items-end gap-2">
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-1 rounded-xl bg-slate-100 p-1" role="group" aria-label="Criteria review step">
            ${criteriaStepButtonsHtml()}
          </div>
          <div class="flex flex-wrap items-center gap-3 text-[11px] text-slate-500">
            <span>${criteriaSummary}</span>
            <button type="button" data-timing-suggest
              class="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 font-semibold text-slate-700 hover:border-blue-200 hover:bg-blue-50 hover:text-blue-700">
              <svg viewBox="0 0 24 24" class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
              Suggest timing
            </button>
          </div>
        </div>
      </div>
      <div data-timing-suggestions class="hidden border-b border-slate-100 p-4 space-y-2">
        <p class="text-xs text-slate-600">Suggest timing for missing, unreviewed criteria. Existing timing and manual choices are preserved. Review the results in Clarify.</p>
        <div class="flex flex-wrap gap-3 text-xs text-blue-700">
          <button type="button" data-timing-run>Suggest with LLM</button>
          <button type="button" data-timing-copy>Copy prompt</button>
          <button type="button" data-timing-apply>Apply pasted suggestions</button>
        </div>
        <textarea data-timing-response aria-label="Timing suggestions JSON" rows="3" placeholder="Paste returned JSON here" class="w-full rounded border border-slate-200 p-2 text-xs"></textarea>
        <p data-timing-status role="status" class="text-xs text-slate-600"></p>
      </div>
      <div class="px-3 py-3 space-y-2 bg-slate-50/40" data-criteria></div>
    </div>
  `;

  const critHost = host.querySelector("[data-criteria]");
  if (criteriaStep !== "activate" && !visibleCriteria.length) {
    critHost.innerHTML = `<div class="rounded-xl border border-dashed border-slate-200 bg-white p-4 text-center text-xs text-slate-500">No active criteria in this step. Go back to <strong>1 Activate</strong> to re-enable criteria.</div>`;
  } else {
    visibleCriteria.forEach((c, ci) => critHost.appendChild(buildCriterionRow(t, c, ci, criteriaStep)));
  }
  if (criteriaStep === "order") enableCriterionDrag(critHost, t);
  host.querySelectorAll("[data-criteria-step]").forEach(btn => {
    btn.addEventListener("click", () => {
      state.criteriaStep = btn.dataset.criteriaStep;
      renderBody(host, it, i);
    });
  });
  bindMetadataInputs(host, t);
  bindTimingSuggestions(host, t, () => renderBody(host, it, i));
  if (!hasLLM) bindManualPanel(host, it, i);
}

// Wire up live edits on the editable metadata card.
function bindMetadataInputs(host, trial) {
  trial.metadata = trial.metadata || {};
  bindCarePathEditor(host, trial);
  host.querySelector("[data-scope-interventions]")?.addEventListener("input", e => {
    const labels = e.target.value.split(",").map(s => s.trim()).filter(Boolean);
    trial.metadata.drugs = labels;
    trial.metadata.interventions = labels.map(label => ({ type: "drug", label }));
    markTrialEdited(trial);
  });
  host.querySelector("[data-trial-enabled]")?.addEventListener("change", e => {
    trial.enabled = !!e.target.checked;
    markTrialEdited(trial);
    const idx = trialItems.findIndex(it => it.result === trial);
    const row = idx >= 0 ? trialRowElement(idx) : null;
    if (row) updateRow(row, trialItems[idx]);
    applyTrialFilters();
  });
  host.querySelectorAll("[data-mfield]").forEach(input => {
    input.addEventListener("input", () => {
      const field = input.dataset.mfield;
      let value = input.value;
      if (input.dataset.mlist) {
        value = value.split(",").map(s => s.trim()).filter(Boolean);
      } else if (input.type === "number") {
        value = value === "" ? null : Number(value);
      }
      // Fields targeting the trial root rather than trial.metadata.* live
      // alongside the title without dot-notation.
      if (input.dataset.mtarget === "trial") {
        trial[field] = value;
        return;
      }
      const path = field.split(".");
      let target = trial.metadata;
      for (let i = 0; i < path.length - 1; i++) {
        target[path[i]] = target[path[i]] || {};
        target = target[path[i]];
      }
      target[path[path.length - 1]] = value;
      markTrialEdited(trial);
    });
  });
}

// Wire the multi-select care-path chips editor in the metadata card.
function bindCarePathEditor(host, trial) {
  const editor = host.querySelector("[data-cp-editor]");
  if (!editor) return;
  trial.care_path_ids = normalizeCarePathIds(trial.care_path_ids);
  const rerender = () => {
    editor.innerHTML = carePathChipsHtml(trial.care_path_ids || []);
    wire();
    renderCarePathsPanel();
  };
  const wire = () => {
    editor.querySelectorAll("[data-cp-chip-remove]").forEach(btn => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.cpChipRemove;
        trial.care_path_ids = (trial.care_path_ids || []).filter(x => x !== id);
        markTrialEdited(trial);
        rerender();
      });
    });
    editor.querySelector("[data-cp-add]")?.addEventListener("change", e => {
      const id = e.target.value;
      if (!id) return;
      trial.care_path_ids = normalizeCarePathIds([...(trial.care_path_ids || []), id]);
      markTrialEdited(trial);
      rerender();
    });
  };
  wire();
}

// Wire up the per-trial manual copy/paste panel.
function bindManualPanel(host, it, i) {
  const userPrompt = buildUserPrompt(it.raw);
  const fullPrompt = formatPromptForManualLLM(buildSystemPrompt(), userPrompt);
  const copyStatus = host.querySelector("[data-copy-status]");
  const flash = (msg) => {
    if (!copyStatus) return;
    copyStatus.textContent = msg;
    setTimeout(() => { copyStatus.textContent = ""; }, 1800);
  };
  const copyText = async (txt, label) => {
    const copied = await copyToClipboard(txt);
    flash(copied ? `${label} copied` : "Copy failed - select and copy manually");
  };
  host.querySelector('[data-act="copy-prompt"]')?.addEventListener("click", () => copyText(fullPrompt, "Prompt"));

  host.querySelector('[data-act="apply-paste"]')?.addEventListener("click", () => {
    const ta = host.querySelector("[data-paste]");
    const status = host.querySelector("[data-paste-status]");
    let txt = (ta?.value || "").trim();
    if (!txt) { status.textContent = "Nothing to apply."; status.className = "text-[11px] text-rose-600"; return; }
    // Strip ``` fences if user pasted markdown
    txt = txt.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "");
    try {
      const parsed = JSON.parse(txt);
      const clean = applySourceFields(sanitizeTrial(parsed), it.raw);
      if (!clean.trial_id || clean.trial_id === "string") clean.trial_id = it.preview.id;
      if (it.archived && clean.trial_id !== it.preview.id) {
        setArchivedTrialId(it.preview.id, false);
        setArchivedTrialId(clean.trial_id, true);
      }
      markTrialAI(clean, "manual-paste");
      it.result = clean;
      it.status = "done";
      it.error = null;
      state.results[i] = clean;
      state.resultsById[clean.trial_id] = clean;
      status.textContent = "Applied ✓";
      status.className = "text-[11px] text-emerald-600";
      renderRow(it, i);
      applyTrialFilters();
      updateStats(trialItems);
    } catch (e) {
      status.textContent = `Invalid JSON: ${e.message}`;
      status.className = "text-[11px] text-rose-600";
    }
  });
}

// Status is now a simple binary toggle: active or inactive.
const STATUS_CYCLE = [
  { id: "active",   label: "Active",   cls: "bg-emerald-500 text-white border-emerald-500 hover:bg-emerald-600" },
  { id: "inactive", label: "Inactive", cls: "bg-white text-slate-400 border-slate-300 hover:border-slate-400" },
];

// --------------------------- Guidance history ---------------------------
// Persistent local history of free-text criterion guidance so users get
// datalist suggestions that prefill from prior similar criteria. Stored as
// { categoryKey: [recent, ..., oldest] } in localStorage.
const GUIDANCE_STORAGE = "trialschema.guidance.history";
const GUIDANCE_MAX_PER_KEY = 8;

function loadGuidanceHistory() {
  try { return JSON.parse(localStorage.getItem(GUIDANCE_STORAGE) || "{}"); }
  catch { return {}; }
}
function saveGuidanceHistory(h) {
  try { localStorage.setItem(GUIDANCE_STORAGE, JSON.stringify(h)); } catch {}
}
function recordGuidance(category, value) {
  if (!value) return;
  const h = loadGuidanceHistory();
  const key = (category || "_general").toLowerCase();
  const list = (h[key] || []).filter(v => v !== value);
  list.unshift(value);
  h[key] = list.slice(0, GUIDANCE_MAX_PER_KEY);
  // Also keep a global pool for cross-category fallback suggestions.
  const all = (h._all || []).filter(v => v !== value);
  all.unshift(value);
  h._all = all.slice(0, GUIDANCE_MAX_PER_KEY * 3);
  saveGuidanceHistory(h);
}
function refreshGuidanceSuggestions(dlist, criterion) {
  const h = loadGuidanceHistory();
  const key = (criterion.category || "_general").toLowerCase();
  const seen = new Set();
  const pool = [...(h[key] || []), ...(h._all || [])].filter(v => {
    if (seen.has(v)) return false;
    seen.add(v); return true;
  }).slice(0, 12);
  dlist.innerHTML = pool.map(v => `<option value="${escapeHtml(v)}"></option>`).join("");
}

// --------------------------- Care Paths (clinical-domain enum) ---------------------------
// A normalized enum derived from a sample of input trials, then editable across
// the full dataset. Used downstream so a patient-matching prompt can reliably
// place a patient into one of these buckets (e.g. "breast_cancer", "heart_failure",
// "type_2_diabetes") regardless of source language or phrasing.
const CAREPATHS_STORAGE = "trialschema.carepaths";
const DEFAULT_CARE_PATHS = Object.freeze([
  {
    id: "cross_care_path",
    label: "Cross-Care Path",
    aliases: [
      "Zorglijn overstijgend",
      "Zorglijn-overstijgend",
      "Zorgoverstijgend",
      "Zorglijn overstijgende studies",
      "Cross-domain",
      "Cross-care path",
      "Not tied to one disease area",
    ],
  },
]);

function loadCarePaths() {
  try {
    const arr = JSON.parse(localStorage.getItem(CAREPATHS_STORAGE) || "[]");
    state.carePaths = Array.isArray(arr) ? arr.map(normalizeCarePathEntry).filter(Boolean) : [];
  } catch { state.carePaths = []; }
  ensureDefaultCarePaths();
}
function saveCarePaths() {
  try { localStorage.setItem(CAREPATHS_STORAGE, JSON.stringify(state.carePaths)); } catch {}
}

function selectedCarePathIds() {
  const known = new Set((state.carePaths || []).map(cp => cp.id));
  state.selectedCarePathIds = (state.selectedCarePathIds || []).filter(id => known.has(id));
  return state.selectedCarePathIds.slice();
}

function setCarePathSelected(id, selected) {
  const exists = (state.carePaths || []).some(cp => cp.id === id);
  if (!exists) return;
  const current = selectedCarePathIds().filter(x => x !== id);
  state.selectedCarePathIds = selected ? [...current, id] : current;
}

function clearCarePathSelection() {
  state.selectedCarePathIds = [];
}

function slugifyCarePath(label) {
  return String(label)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_{2,}/g, "_")
    .slice(0, 40) || "carepath";
}
function uniqueCarePathId(base) {
  let id = base, n = 2;
  const taken = new Set(state.carePaths.map(c => c.id));
  while (taken.has(id)) { id = `${base}_${n++}`; }
  return id;
}

function cleanCarePathAlias(value) {
  return String(value || "").trim().replace(/\s+/g, " ");
}

function carePathAliasKey(value) {
  return cleanCarePathAlias(value)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function uniqueCarePathAliases(values) {
  const seen = new Set();
  return (values || []).map(cleanCarePathAlias).filter(v => {
    const key = carePathAliasKey(v);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeCarePathEntry(cp) {
  if (!cp || typeof cp !== "object") return null;
  const id = slugifyCarePath(cp.id || cp.label || "");
  const label = String(cp.label || carePathLabelFromHint(id)).trim();
  if (!id || !label) return null;
  const aliases = uniqueCarePathAliases(Array.isArray(cp.aliases) ? cp.aliases : []);
  const out = { id, label, aliases };
  if (cp._provisional === true) out._provisional = true;
  if (cp._normalized === true) out._normalized = true;
  return out;
}

function defaultCarePathEntries() {
  return DEFAULT_CARE_PATHS.map(cp => normalizeCarePathEntry({ ...cp, _normalized: true })).filter(Boolean);
}

function isDefaultCarePathId(id) {
  return DEFAULT_CARE_PATHS.some(cp => slugifyCarePath(cp.id) === slugifyCarePath(id));
}

function carePathLabelFromHint(value) {
  const s = String(value || "").trim().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!s) return "";
  return s.replace(/\b\w/g, c => c.toUpperCase());
}

function carePathHintsFromValue(value) {
  return String(value || "")
    .split(/[,;|\n]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function rawCarePathValue(row) {
  const r = row?.__raw || row || {};
  return r.care_path ?? r.carePath ?? r.metadata?.care_path ?? r.metadata?.carePath ?? "";
}

function carePathHintsFromRows(rawRows) {
  const seen = new Set();
  const out = [];
  (rawRows || []).forEach(row => {
    carePathHintsFromValue(rawCarePathValue(row)).forEach(hint => {
      const key = carePathAliasKey(hint);
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push(hint);
    });
  });
  return out;
}

function findCarePathFromHint(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const label = carePathLabelFromHint(raw);
  const id = slugifyCarePath(raw);
  const alias = carePathAliasKey(raw);
  return state.carePaths.find(c =>
    c.id === id ||
    c.id === raw.toLowerCase() ||
    String(c.label || "").toLowerCase() === label.toLowerCase() ||
    (c.aliases || []).some(a => carePathAliasKey(a) === alias)
  ) || null;
}

function carePathEntryKeys(cp) {
  return uniqueCarePathAliases([cp?.id, cp?.label, ...((cp?.aliases || []))])
    .map(carePathAliasKey)
    .filter(Boolean);
}

function carePathEntryMatchesKeys(cp, keys) {
  if (!keys?.size) return false;
  return carePathEntryKeys(cp).some(k => keys.has(k));
}

function canonicalizeCarePathEntry(cp) {
  if (!cp) return cp;
  const match = defaultCarePathEntries().find(def => {
    const defKeys = new Set(carePathEntryKeys(def));
    return cp.id === def.id || carePathEntryMatchesKeys(cp, defKeys);
  });
  if (!match) return cp;
  return mergeCarePathEntryData(
    { ...match, aliases: [...(match.aliases || [])], _normalized: true },
    cp,
    { preferSourceLabel: false },
  );
}

function mergeCarePathEntryData(target, src, { preferSourceLabel = false } = {}) {
  if (!target || !src) return target;
  if (preferSourceLabel && src.label) target.label = src.label;
  target.aliases = uniqueCarePathAliases([
    ...(target.aliases || []),
    target.id,
    target.label,
    src.id,
    src.label,
    ...(src.aliases || []),
  ]);
  if (src._normalized) target._normalized = true;
  if (target._normalized) delete target._provisional;
  return target;
}

function dedupeCarePathEntries(entries) {
  const out = [];
  (entries || []).forEach(cp => {
    const keys = new Set(carePathEntryKeys(cp));
    const existing = out.find(item => carePathEntryMatchesKeys(item, keys));
    if (existing) {
      mergeCarePathEntryData(existing, cp, { preferSourceLabel: false });
    } else {
      out.push({ ...cp, aliases: uniqueCarePathAliases(cp.aliases || []) });
    }
  });
  return out;
}

function ensureDefaultCarePaths() {
  const before = JSON.stringify(state.carePaths || []);
  state.carePaths = dedupeCarePathEntries((state.carePaths || []).map(canonicalizeCarePathEntry).filter(Boolean));
  defaultCarePathEntries().forEach(def => {
    const defKeys = new Set(carePathEntryKeys(def));
    const existing = state.carePaths.find(cp => cp.id === def.id || carePathEntryMatchesKeys(cp, defKeys));
    if (existing) {
      mergeCarePathEntryData(existing, def, { preferSourceLabel: false });
    } else {
      state.carePaths.unshift(def);
    }
  });
  return JSON.stringify(state.carePaths || []) !== before;
}

function carePathIdsUsedByStructuredTrials() {
  const used = new Set();
  const addTrial = (t) => {
    (Array.isArray(t?.care_path_ids) ? t.care_path_ids : [])
      .map(slugifyCarePath)
      .filter(Boolean)
      .forEach(id => used.add(id));
  };
  (state.results || []).forEach(addTrial);
  Object.values(state.resultsById || {}).forEach(addTrial);
  const prior = state.existingExport
    ? (Array.isArray(state.existingExport) ? state.existingExport : (state.existingExport.trials || []))
    : [];
  prior.forEach(addTrial);
  return used;
}

function upsertCarePathFromHint(value, { allowCreate = true, provisional = true } = {}) {
  const raw = String(value || "").trim();
  const label = carePathLabelFromHint(raw);
  if (!label) return "";
  const id = slugifyCarePath(raw);
  const alias = cleanCarePathAlias(raw);
  let cp = findCarePathFromHint(raw);
  if (!cp && !allowCreate) return "";
  if (!cp) {
    cp = {
      id: state.carePaths.some(c => c.id === id) ? uniqueCarePathId(id) : id,
      label,
      aliases: alias ? [alias] : [],
      _provisional: !!provisional,
    };
    state.carePaths.push(cp);
  } else if (alias && !(cp.aliases || []).some(a => carePathAliasKey(a) === carePathAliasKey(alias))) {
    cp.aliases = [...(cp.aliases || []), alias];
  }
  return cp.id;
}

function ensureCarePathsFromRawRows(rawRows) {
  if (hasLLMCredentials()) return false;
  const before = JSON.stringify(state.carePaths);
  carePathHintsFromRows(rawRows).forEach(hint => upsertCarePathFromHint(hint, { provisional: true }));
  if (JSON.stringify(state.carePaths) !== before) {
    saveCarePaths();
    return true;
  }
  return false;
}

function carePathIdsFromRaw(row) {
  const rawValue = rawCarePathValue(row);
  if (!rawValue) return [];
  const ids = carePathHintsFromValue(rawValue)
    .map(hint => upsertCarePathFromHint(hint, { allowCreate: !hasLLMCredentials(), provisional: !hasLLMCredentials() }))
    .filter(Boolean);
  if (ids.length) saveCarePaths();
  return normalizeCarePathIds(ids);
}

function ensureCarePathsFromTrial(trial) {
  if (hasLLMCredentials()) return [];
  if (!trial?.metadata?.conditions?.length) return [];
  const ids = trial.metadata.conditions.slice(0, 3).map(upsertCarePathFromHint).filter(Boolean);
  if (ids.length) saveCarePaths();
  return normalizeCarePathIds(ids);
}

// Normalize an arbitrary list of care-path ids: lowercase, dedupe, and (when an
// enum is defined) keep only ids that exist in it. When the enum is still empty
// the raw ids are preserved so an LLM-supplied assignment survives until detection.
function normalizeCarePathIds(ids) {
  const out = [];
  const known = state.carePaths.length ? new Set(state.carePaths.map(c => c.id)) : null;
  (Array.isArray(ids) ? ids : []).forEach(raw => {
    const s = String(raw || "").trim();
    let id = slugifyCarePath(s);
    if (!id) return;
    if (known && !known.has(id)) {
      const cp = findCarePathFromHint(s);
      if (!cp) return;
      id = cp.id;
    }
    if (!out.includes(id)) out.push(id);
  });
  return out;
}

// Best-effort auto-assignment: lowercase alias match against the trial's
// title + conditions + first-N criterion texts. Returns ALL matching care-path
// ids (a trial can map to several), strongest match first. Empty when none.
function inferCarePathIds(trial) {
  if (!state.carePaths.length || !trial) return [];
  const m = trial.metadata || {};
  const hay = [
    m.brief_title || "",
    (m.conditions || []).join(" "),
    (trial.criteria || []).slice(0, 6).map(c => c.original_text || "").join(" "),
  ].join(" ").toLowerCase();
  const scored = [];
  for (const cp of state.carePaths) {
    const aliases = [cp.label, ...(cp.aliases || [])].map(a => String(a).toLowerCase().trim()).filter(Boolean);
    let score = 0;
    for (const a of aliases) {
      if (!a || a.length < 3) continue;
      if (hay.includes(a)) score += a.length;
    }
    if (score > 0) scored.push({ id: cp.id, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map(s => s.id);
}

function reassignAllCarePaths() {
  let changed = 0;
  (state.results || []).forEach(t => {
    if (!t) return;
    const inferred = inferCarePathIds(t);
    if (!inferred.length) return;
    const next = normalizeCarePathIds([...(t.care_path_ids || []), ...inferred]);
    if (next.join("|") !== (t.care_path_ids || []).join("|")) { t.care_path_ids = next; changed++; }
  });
  return changed;
}

function mergeSelectedCarePaths() {
  const ids = selectedCarePathIds();
  if (ids.length < 2) return null;
  const byId = Object.fromEntries((state.carePaths || []).map(cp => [cp.id, cp]));
  const selected = ids.map(id => byId[id]).filter(Boolean);
  if (selected.length < 2) return null;
  if (selected.slice(1).some(cp => isDefaultCarePathId(cp.id))) return null;

  const target = selected[0];
  const mergedIds = new Set(selected.slice(1).map(cp => cp.id));
  target.aliases = uniqueCarePathAliases([
    ...(target.aliases || []),
    ...selected.slice(1).flatMap(cp => [
      cp.id,
      cp.label,
      ...(cp.aliases || []),
    ]),
  ]);
  if (selected.some(cp => cp._normalized)) target._normalized = true;
  if (selected.every(cp => cp._provisional) && !target._normalized) target._provisional = true;
  else delete target._provisional;

  state.carePaths = (state.carePaths || []).filter(cp => cp && !mergedIds.has(cp.id));
  let updatedTrials = 0;
  const seenTrials = new Set();
  [
    ...(state.results || []),
    ...Object.values(state.resultsById || {}),
  ].forEach(t => {
    if (!t || seenTrials.has(t)) return;
    seenTrials.add(t);
    const current = Array.isArray(t.care_path_ids) ? t.care_path_ids : [];
    const next = normalizeCarePathIds(current.map(id => mergedIds.has(id) ? target.id : id));
    if (next.join("|") !== current.join("|")) {
      t.care_path_ids = next;
      updatedTrials++;
    }
  });
  clearCarePathSelection();
  saveCarePaths();
  return { target, merged: selected.length - 1, updatedTrials };
}

function normalizeDetectedCarePath(cp) {
  if (!cp || typeof cp !== "object") return null;
  const id = slugifyCarePath(cp.id || cp.label || "");
  const label = String(cp.label || carePathLabelFromHint(id)).trim();
  if (!id || !label) return null;
  return canonicalizeCarePathEntry({
    id,
    label,
    aliases: uniqueCarePathAliases(Array.isArray(cp.aliases) ? cp.aliases : []),
    _normalized: true,
  });
}

function mergeDetectedCarePaths(list, { sourceHints = [], pruneStale = false } = {}) {
  const detected = dedupeCarePathEntries((Array.isArray(list) ? list : []).map(normalizeDetectedCarePath).filter(Boolean));
  if (!detected.length) return;
  (state.carePaths || []).forEach(existing => {
    if (!existing) return;
    const existingKeys = new Set(carePathEntryKeys(existing));
    const target = detected.find(cp => carePathEntryMatchesKeys(cp, existingKeys));
    if (target) mergeCarePathEntryData(target, existing, { preferSourceLabel: false });
  });
  const detectedIds = new Set(detected.map(cp => cp.id));
  const detectedAliases = new Set(detected.flatMap(carePathEntryKeys).filter(Boolean));
  const sourceKeys = new Set((sourceHints || []).map(carePathAliasKey).filter(Boolean));
  const usedIds = carePathIdsUsedByStructuredTrials();
  const keep = (state.carePaths || []).filter(cp => {
    if (!cp || cp._provisional) return false;
    if (isDefaultCarePathId(cp.id)) return true;
    if (detectedIds.has(cp.id)) return true;
    const keys = carePathEntryKeys(cp);
    const overlapsDetected = keys.some(k => detectedAliases.has(k));
    if (overlapsDetected) return false;
    const matchesCurrentSource = keys.some(k => sourceKeys.has(k));
    if (pruneStale && sourceKeys.size && !matchesCurrentSource && !usedIds.has(cp.id)) return false;
    return true;
  });
  const byId = Object.fromEntries(keep.map(cp => [cp.id, { ...cp, aliases: uniqueCarePathAliases(cp.aliases || []) }]));
  detected.forEach(cp => {
    if (byId[cp.id]) {
      mergeCarePathEntryData(byId[cp.id], cp, { preferSourceLabel: true });
    } else {
      byId[cp.id] = cp;
    }
  });
  state.carePaths = Object.values(byId);
  ensureDefaultCarePaths();
}

async function detectCarePathsFromSample({ silent = false, fromPipeline = false } = {}) {
  const statusEl = document.getElementById("carePathsStatus");
  const setStatus = (html) => { if (statusEl) statusEl.innerHTML = html; };
  if (state.carePathDetecting) return;
  if (!hasLLMCredentials()) {
    if (!silent) setStatus(`<span class="text-rose-600">${escapeHtml(missingCredentialText())}</span>`);
    return;
  }
  const sample = (state.rawRows || []).slice(0, 12);
  if (!sample.length) {
    if (!silent) setStatus(`<span class="text-rose-600">Load trials first (upload a source file).</span>`);
    return;
  }
  const sourceHints = carePathHintsFromRows(state.rawRows);
  const detectBtn = document.getElementById("detectCarePathsBtn");
  const addBtn = document.getElementById("addCarePathBtn");
  const mergeBtn = document.getElementById("mergeCarePathsBtn");
  const reassignBtn = document.getElementById("reassignCarePathsBtn");
  const originalDetectHtml = detectBtn?.innerHTML || "";
  state.carePathDetecting = true;
  if (detectBtn) {
    detectBtn.disabled = true;
    detectBtn.innerHTML = `<span class="ts-spinner h-3.5 w-3.5 rounded-full border-2 border-white/40 border-t-white"></span> Detecting...`;
  }
  [addBtn, mergeBtn, reassignBtn].forEach(btn => {
    if (!btn) return;
    btn.disabled = true;
    btn.classList.add("opacity-50", "cursor-not-allowed");
  });
  const stopBusy = startBusyTicker({
    statusEl,
    progressStart: fromPipeline ? 2 : 0,
    progressEnd: fromPipeline ? 24 : 90,
    statusTitle: () => "Detecting care paths",
    detail: (elapsed) => {
      if (elapsed < 1200) return `Sampling ${sample.length} trial${sample.length === 1 ? "" : "s"}`;
      if (elapsed < 8000) return `Calling ${activeModelLabel()} with ${sourceHints.length || "no"} source hint${sourceHints.length === 1 ? "" : "s"}`;
      if (elapsed < 20000) return "Waiting for normalized JSON";
      return "Still waiting; this can happen on larger models";
    },
    progressText: (_elapsed, stage) => `Detecting care paths from sample: ${stage}`,
  });
  const sys = `You normalize clinical trials from any field of medicine into a compact enum of CARE PATHS: clinical-domain buckets used downstream for patient matching. Infer the English clinical meaning from the supplied source values and trial context. Return STRICT JSON: {"care_paths":[{"id":"english_snake_case","label":"English display name","aliases":["original source value"]}]}. Requirements: id MUST be English snake_case; label MUST be an English display name; aliases MUST preserve the original source care_path values and source-language spellings as written. Do not copy a non-English source value into id or label. Build the enum primarily from the distinct source care_path values; do not invent extra care paths merely from trial titles, conditions, or eligibility text when source care_path values are present. Merge only true synonyms, translations, spelling variants, or historical labels into one entry. If a source value means the trial is not tied to one disease area or care path (for example Dutch "Zorglijn overstijgend"), create ONE English cross-domain/cross-care-path bucket for that value and keep the original phrase as an alias; do not expand it into all disease-specific buckets. Choose specificity that matches the source values. No prose.`;
  const condensed = sample.map((r, i) => {
    const title = r.__raw?.metadata?.brief_title || r.__raw?.brief_title || r.__raw?.trial || r.__raw?.Studietitel || r.__raw?.Titel || "";
    const conditions = r.__raw?.metadata?.conditions || r.__raw?.condition || r.__raw?.indication || "";
    const carePath = rawCarePathValue(r);
    return `${i+1}. title="${String(title).slice(0,160)}" care_path="${String(carePath).slice(0,120)}" conditions="${Array.isArray(conditions)?conditions.join(", "):String(conditions).slice(0,120)}"`;
  }).join("\n");
  const currentCatalog = state.carePaths.length
    ? JSON.stringify(state.carePaths.map(cp => ({ id: cp.id, label: cp.label, aliases: cp.aliases || [] })), null, 2)
    : "[]";
  try {
    const parsed = await callLLMJson({
      system: sys,
      user: [
        "Original source care_path values. Preserve these as aliases; map their ids/labels to English:",
        sourceHints.length ? sourceHints.map(v => `- ${v}`).join("\n") : "(none supplied)",
        sourceHints.length ? `There are ${sourceHints.length} distinct source care_path value(s). Return a compact normalized enum that covers these values; the output should normally have the same count unless multiple source values are true synonyms.` : "",
        "",
        "Current care_path catalog, if any. Normalize provisional/source-language entries into English ids and labels:",
        currentCatalog,
        "",
        "Sample trials:",
        condensed,
      ].join("\n"),
      signal: state._abortController?.signal,
    });
    const list = Array.isArray(parsed.care_paths) ? parsed.care_paths : [];
    mergeDetectedCarePaths(list, { sourceHints, pruneStale: true });
    saveCarePaths();
    (state.results || []).forEach(t => { if (t) t.care_path_ids = normalizeCarePathIds(t.care_path_ids); });
    const changed = reassignAllCarePaths();
    renderCarePathsPanel();
    // Refresh visible trial bodies so their dropdowns reflect new ids.
    trialItems.forEach((it, i) => { if (it.result) renderRow(it, i); });
    setStatus(`<span class="text-emerald-700">Detected ${list.length} care path(s). Auto-assigned ${changed} trial(s).</span>`);
    setProgress(fromPipeline ? 24 : 100, `Detected ${list.length} care path(s). Auto-assigned ${changed} trial(s).`);
  } catch (e) {
    if (e.name === "AbortError" || state.abort) {
      setStatus(`<span class="text-slate-500">Care-path detection stopped.</span>`);
    } else {
      setStatus(`<span class="text-rose-600">Detection failed: ${escapeHtml(e.message)}</span>`);
      if (!fromPipeline) setProgress(100, `Care-path detection failed: ${e.message}`);
    }
  } finally {
    stopBusy();
    state.carePathDetecting = false;
    if (detectBtn) {
      detectBtn.disabled = false;
      detectBtn.innerHTML = originalDetectHtml;
    }
    [addBtn, reassignBtn].forEach(btn => {
      if (!btn) return;
      btn.disabled = false;
      btn.classList.remove("opacity-50", "cursor-not-allowed");
    });
    mergeBtn?.classList.remove("opacity-50", "cursor-not-allowed");
    updateCarePathMergeControls();
  }
}

// Multi-select care-path editor for a trial: removable chips for each assigned
// id plus an "add" dropdown of the remaining enum entries.
function carePathChipsHtml(selectedIds) {
  const ids = Array.isArray(selectedIds) ? selectedIds : [];
  const byId = Object.fromEntries(state.carePaths.map(c => [c.id, c]));
  const chips = ids.map(id => {
    const label = byId[id]?.label || id;
    return `<span class="badge bg-blue-50 text-blue-700 border border-blue-200 inline-flex items-center gap-1" data-cp-chip="${escapeHtml(id)}">
      ${escapeHtml(label)}
      <button type="button" data-cp-chip-remove="${escapeHtml(id)}" title="Remove" class="text-blue-400 hover:text-rose-600 leading-none">×</button>
    </span>`;
  }).join("");
  const remaining = state.carePaths.filter(cp => !ids.includes(cp.id));
  const addSelect = remaining.length
    ? `<select data-cp-add class="meta-input text-[11px] py-0.5">
         <option value="">+ add care path…</option>
         ${remaining.map(cp => `<option value="${escapeHtml(cp.id)}">${escapeHtml(cp.label)}</option>`).join("")}
       </select>`
    : (state.carePaths.length ? `<span class="text-[10px] text-slate-400 italic">all assigned</span>` : `<span class="text-[10px] text-slate-400 italic">no care paths defined</span>`);
  return `<div class="flex flex-wrap items-center gap-1" data-cp-chips>${chips}${addSelect}</div>`;
}

function renderCarePathsPanel() {
  const section = document.getElementById("carePathsSection");
  if (!section) return;
  const hasAnyTrials = (state.rawRows || []).length > 0 || (state.results || []).length > 0;
  if (!hasAnyTrials && !state.carePaths.length) {
    section.classList.add("hidden");
    updateCarePathMergeControls();
    return;
  }
  section.classList.remove("hidden");
  const list = document.getElementById("carePathsList");
  if (!state.carePaths.length) {
    list.innerHTML = `<div class="col-span-full text-xs text-slate-500 italic p-3 border border-dashed border-slate-200 rounded-lg text-center">No care paths defined yet. Click <strong>Detect from sample</strong> to derive them with the LLM, or <strong>+ Add</strong> to create manually.</div>`;
    updateCarePathMergeControls();
    return;
  }
  // Per-care-path count of currently-assigned trials.
  const counts = {};
  (state.results || []).forEach(t => (t?.care_path_ids || []).forEach(id => { counts[id] = (counts[id] || 0) + 1; }));
  const mergeSelection = selectedCarePathIds();
  list.innerHTML = state.carePaths.map(cp => {
    const selected = mergeSelection.includes(cp.id);
    const primary = mergeSelection.length > 1 && mergeSelection[0] === cp.id;
    const builtin = isDefaultCarePathId(cp.id);
    return `
      <div class="border rounded-lg p-2.5 ${selected ? "border-blue-200 bg-blue-50/50" : "border-slate-200 bg-slate-50/50"}" data-cp="${escapeHtml(cp.id)}">
        <div class="flex flex-wrap items-center gap-2">
          <label class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border cursor-pointer transition ${selected ? "border-blue-300 bg-blue-100" : "border-slate-200 bg-white hover:border-blue-200"}" title="Include this care path in the next merge">
            <input data-cp-select type="checkbox" ${selected ? "checked" : ""}
              aria-label="Include ${escapeHtml(cp.label)} in merge"
              class="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"/>
          </label>
          <input data-cp-label ${builtin ? "readonly title=\"Built-in care path\"" : ""} class="flex-1 text-sm font-semibold text-slate-900 bg-transparent border-b border-transparent hover:border-slate-200 focus:border-blue-400 focus:outline-none px-0 py-0.5 ${builtin ? "cursor-default" : ""}" value="${escapeHtml(cp.label)}"/>
          <span class="text-[10px] font-mono text-slate-400">${escapeHtml(cp.id)}</span>
          ${builtin ? `<span class="badge bg-slate-100 text-slate-600 border border-slate-200">built-in</span>` : ""}
          ${primary ? `<span class="badge bg-emerald-50 text-emerald-700 border border-emerald-200">kept</span>` : ""}
          <span class="badge bg-blue-50 text-blue-700 border border-blue-200">${counts[cp.id] || 0}</span>
          <button data-cp-delete title="${builtin ? "Built-in care path" : "Delete care path"}" class="${builtin ? "hidden" : ""} text-slate-400 hover:text-rose-600 text-sm leading-none px-1">×</button>
        </div>
        <input data-cp-aliases placeholder="original source values / aliases, comma-separated"
          ${builtin ? "readonly title=\"Built-in aliases\"" : ""}
          class="mt-1.5 w-full text-[11px] font-mono rounded border border-slate-200 bg-white focus:border-blue-400 focus:outline-none px-2 py-1 ${builtin ? "cursor-default text-slate-500" : ""}"
          value="${escapeHtml((cp.aliases || []).join(", "))}"/>
      </div>
    `;
	  }).join("");

  list.querySelectorAll("[data-cp]").forEach(card => {
    const id = card.dataset.cp;
    const cp = state.carePaths.find(c => c.id === id);
    if (!cp) return;
    card.querySelector("[data-cp-select]").addEventListener("change", e => {
      setCarePathSelected(id, e.target.checked);
      renderCarePathsPanel();
    });
    card.querySelector("[data-cp-label]").addEventListener("input", e => {
      if (isDefaultCarePathId(id)) return;
      cp.label = e.target.value;
      saveCarePaths();
    });
    card.querySelector("[data-cp-aliases]").addEventListener("input", e => {
      if (isDefaultCarePathId(id)) return;
      cp.aliases = uniqueCarePathAliases(e.target.value.split(","));
      saveCarePaths();
    });
    card.querySelector("[data-cp-delete]").addEventListener("click", () => {
      if (isDefaultCarePathId(id)) return;
      if (!confirm(`Delete care path "${cp.label}"? Trials currently assigned to it will become unassigned.`)) return;
      state.carePaths = state.carePaths.filter(c => c.id !== id);
      setCarePathSelected(id, false);
      (state.results || []).forEach(t => { if (t && Array.isArray(t.care_path_ids)) t.care_path_ids = t.care_path_ids.filter(x => x !== id); });
      saveCarePaths();
      renderCarePathsPanel();
      trialItems.forEach((it, i) => { if (it.result) renderRow(it, i); });
    });
  });
  updateCarePathMergeControls();
}

function updateCarePathMergeControls() {
  const btn = document.getElementById("mergeCarePathsBtn");
  if (!btn) return;
  const ids = selectedCarePathIds();
  const target = state.carePaths.find(cp => cp.id === ids[0]);
  const wouldRemoveBuiltin = ids.slice(1).some(isDefaultCarePathId);
  btn.disabled = ids.length < 2 || state.carePathDetecting || wouldRemoveBuiltin;
  btn.textContent = ids.length > 1 ? `Merge selected (${ids.length})` : "Merge selected";
  btn.title = wouldRemoveBuiltin
    ? "Cross-Care Path is built in. Select it first if you want to merge another care path into it."
    : ids.length > 1 && target
    ? `Merge ${ids.length - 1} selected care path(s) into "${target.label}".`
    : "Select two or more care paths to merge.";
}

function bindCarePathControls() {
  document.getElementById("detectCarePathsBtn")?.addEventListener("click", () => detectCarePathsFromSample());
  document.getElementById("addCarePathBtn")?.addEventListener("click", () => {
    const label = prompt("New care path label:");
    if (!label) return;
    const id = uniqueCarePathId(slugifyCarePath(label));
    state.carePaths.push({ id, label: label.trim(), aliases: [label.trim().toLowerCase()] });
    saveCarePaths();
    renderCarePathsPanel();
  });
  document.getElementById("mergeCarePathsBtn")?.addEventListener("click", () => {
    const ids = selectedCarePathIds();
    const selected = ids
      .map(id => state.carePaths.find(cp => cp.id === id))
      .filter(Boolean);
    if (selected.length < 2) {
      updateCarePathMergeControls();
      return;
    }
    const target = selected[0];
    const mergedLabels = selected.slice(1).map(cp => cp.label).join(", ");
    if (!confirm(`Merge ${selected.length - 1} care path(s) into "${target.label}"?\n\nMerged away: ${mergedLabels}\n\nTrial assignments will be rewritten to the kept care path.`)) return;
    const result = mergeSelectedCarePaths();
    if (!result) return;
    document.getElementById("carePathsStatus").innerHTML =
      `<span class="text-emerald-700">Merged ${result.merged} care path(s) into "${escapeHtml(result.target.label)}". Updated ${result.updatedTrials} trial(s).</span>`;
    renderCarePathsPanel();
    trialItems.forEach((it, i) => { if (it.result) renderRow(it, i); });
  });
  document.getElementById("reassignCarePathsBtn")?.addEventListener("click", () => {
    const n = reassignAllCarePaths();
    document.getElementById("carePathsStatus").innerHTML =
      `<span class="text-emerald-700">Re-assigned ${n} trial(s) based on current aliases.</span>`;
    renderCarePathsPanel();
    trialItems.forEach((it, i) => { if (it.result) renderRow(it, i); });
  });
}

// --------------------------- Stage expansion ---------------------------
// Detect a likely cancer-staging reference in free text. We surface a
// dedicated "Expand" affordance because LLMs can hallucinate stage groupings
// at evaluation time; this freezes the explicit set into the trial JSON.
function detectStageRange(text) {
  if (!text) return null;
  const t = text;
  if (/\bFIGO\b[^.]{0,80}\b(?:I{1,3}V?|IV)[A-D]?\d?\b/i.test(t)) return { system: "FIGO" };
  if (/\bAJCC\b|\bTNM\b/i.test(t) && /\b(?:I{1,3}V?|IV)[A-D]?\b/i.test(t))   return { system: "AJCC/TNM" };
  if (/\bstage\s+(?:I{1,3}V?|IV|0)[A-D]?\b/i.test(t))                       return { system: "Stage" };
  if (/\b[Tt][0-4](?:[a-d])?(?:\s*[-–]\s*[Tt][0-4][a-d]?)?\s*[Nn][0-3](?:[a-d])?(?:\s*[-–]\s*[Nn][0-3][a-d]?)?\b/.test(t)) return { system: "TNM" };
  return null;
}

async function expandStagesForCriterion(criterion, stageMatch, host, trial) {
  if (!hasLLMCredentials()) {
    host.innerHTML = `<span class="text-[10px] text-rose-600">${escapeHtml(missingCredentialText())}</span>`;
    return;
  }
  host.innerHTML = `<span class="text-[10px] text-slate-500 italic">Expanding ${escapeHtml(stageMatch.system)} stages…</span>`;
  const sys = `You are a clinical staging expert. Given a free-text criterion that references a cancer staging range, enumerate every explicit stage in that range and provide its TNM-8 mapping when applicable. Return STRICT JSON: {"system":"FIGO|AJCC|TNM|Stage","values":[{"stage":"IB2","tnm":"T1b2 N0 M0"}, ...]}. No prose. If the text doesn't actually specify a stage range, return {"system":"","values":[]}.`;
  const usr = `Criterion text:\n${criterion.original_text}\n\nDetected staging system: ${stageMatch.system}\n\nEnumerate every individual stage in the range, inclusive. Use the condition context implied by the criterion to pick the correct TNM-8 mapping; if ambiguous, omit the tnm field.`;
  try {
    const parsed = await callLLMJson({ system: sys, user: usr });
    const values = Array.isArray(parsed.values) ? parsed.values.filter(v => v && v.stage) : [];
    if (!values.length) {
      host.innerHTML = `<span class="text-[10px] text-amber-700">No stages enumerated.</span>`;
      return;
    }
    criterion.stage_expansion = { system: parsed.system || stageMatch.system, values };
    markTrialAI(trial, activeAIByline());
    host.innerHTML = `<span class="text-[10px] text-slate-500 font-semibold uppercase tracking-wider">${escapeHtml(parsed.system || stageMatch.system)}:</span>` +
      values.map(v => `<span class="badge bg-violet-50 text-violet-700 border border-violet-200">${escapeHtml(v.stage)}${v.tnm ? ` <span class="text-violet-400 font-normal">${escapeHtml(v.tnm)}</span>` : ""}</span>`).join("");
  } catch (e) {
    host.innerHTML = `<span class="text-[10px] text-rose-600">Failed to expand: ${escapeHtml(e.message)}</span>`;
  }
}

function timingSuggestionSnapshot(trial) {
  return (trial.criteria || []).filter(c => c.timing === undefined && !c.timing_reviewed)
    .map(c => ({ criterion: c, id: c.criterion_id, text: c.original_text, raw: c.original_text_raw }));
}

function buildTimingSuggestionPrompt(snapshot) {
  const system = `Suggest only evidence timing for the supplied existing criteria. Do not rewrite criteria or change constraints, assertions, or routing.
${timingPromptRules()}
Return STRICT JSON: {"criteria":[{"criterion_id":"INC-01","timing":{"scope":"ever","description":"history of"}}]}.
Use only supplied criterion_id values, once each. Omit criteria whose timing is unclear; an empty criteria array is valid.`;
  const user = JSON.stringify(snapshot.map(s => ({ criterion_id: s.id, source_text: s.raw || s.text, clarified_text: s.text })));
  return { system, user, manual: formatPromptForManualLLM(system, user) };
}

function applyTimingSuggestions(trial, snapshot, response) {
  if (!response || !Array.isArray(response.criteria)) throw new Error('Expected {"criteria": [...]} timing suggestions.');
  const seen = new Set();
  // Validate the whole response before mutating any criterion.
  const suggestions = response.criteria.map(s => {
    if (!s || seen.has(s.criterion_id)) throw new Error("Invalid or duplicate timing suggestion.");
    seen.add(s.criterion_id);
    const matches = snapshot.filter(item => item.id === s.criterion_id);
    if (matches.length !== 1 || s.timing === undefined) throw new Error("Unknown/ambiguous criterion or missing timing in suggestion.");
    return { saved: matches[0], timing: validateTiming(s.timing) };
  });
  let applied = 0;
  for (const { saved, timing } of suggestions) {
    const c = saved.criterion;
    // Guard against edits, removals, or replacement while the model/paste is pending.
    if (!trial.criteria.includes(c) || c.criterion_id !== saved.id || c.timing !== undefined || c.timing_reviewed
      || c.original_text !== saved.text || c.original_text_raw !== saved.raw) continue;
    c.timing = timing;
    applied++;
  }
  return applied;
}

function bindTimingSuggestions(host, trial, rerender) {
  const panel = host.querySelector("[data-timing-suggestions]");
  const status = host.querySelector("[data-timing-status]");
  let snapshot = null;
  host.querySelector("[data-timing-suggest]").addEventListener("click", () => {
    panel.classList.toggle("hidden");
    if (!panel.classList.contains("hidden") && !snapshot) snapshot = timingSuggestionSnapshot(trial);
  });
  const prepare = () => {
    snapshot = timingSuggestionSnapshot(trial);
    if (!snapshot.length) throw new Error("No missing, unreviewed timing to suggest.");
    return buildTimingSuggestionPrompt(snapshot);
  };
  const apply = (response, saved, by) => {
    const count = applyTimingSuggestions(trial, saved, response);
    if (count) {
      markTrialAI(trial, by);
      state.criteriaStep = "clarify";
      rerender();
      host.querySelector("[data-timing-suggestions]").classList.remove("hidden");
    }
    host.querySelector("[data-timing-status]").textContent = `${count} timing suggestions applied. Existing or edited criteria were preserved; unclear timing may remain unspecified.`;
  };
  host.querySelector("[data-timing-copy]").addEventListener("click", async () => {
    try {
      const prompt = prepare();
      status.textContent = await copyToClipboard(prompt.manual) ? "Prompt copied. Paste the JSON response, then apply." : "Could not copy prompt.";
    } catch (e) { status.textContent = e.message; }
  });
  host.querySelector("[data-timing-apply]").addEventListener("click", () => {
    try {
      if (!snapshot) throw new Error("Copy a timing prompt first.");
      apply(parseModelJson(host.querySelector("[data-timing-response]").value), snapshot, "manual-llm-timing");
    } catch (e) { status.textContent = e.message; }
  });
  host.querySelector("[data-timing-run]").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    try {
      if (!hasLLMCredentials()) throw new Error(missingCredentialText());
      const prompt = prepare();
      const saved = snapshot;
      const by = activeAIByline();
      button.disabled = true;
      status.textContent = "Suggesting timing…";
      const response = await callLLMJson({ system: prompt.system, user: prompt.user });
      apply(response, saved, by);
    } catch (e) { status.textContent = e.message; }
    finally { button.disabled = false; }
  });
}

function setCriterionTiming(trial, criterion, timing) {
  const validated = validateTiming(timing);
  if (validated === undefined) delete criterion.timing;
  else criterion.timing = validated;
  criterion.timing_reviewed = true;
  markTrialEdited(trial);
}

function timingEditorHtml(c) {
  const timing = c.timing;
  return `<div class="mt-3 pt-3 border-t border-slate-100 space-y-2" data-timing-editor>
    <div class="text-[11px] font-semibold text-slate-600">Evidence timing</div>
    <div class="flex flex-wrap items-center gap-2 text-xs">
      <label>Scope <select data-timing-scope class="rounded border border-slate-200 p-1.5">
        ${[["", "Unspecified"], ["current", "Current at screening"], ["ever", "Any history"], ["window", "Before screening (window)"]].map(([value, label]) => `<option value="${value}" ${value === (timing?.scope || "") ? "selected" : ""}>${label}</option>`).join("")}
      </select></label>
      <div data-timing-window class="${timing?.scope === "window" ? "" : "hidden"}">
        <label>Lookback <input data-timing-value type="number" min="0" step="any" value="${timing?.lookback?.value ?? ""}" class="w-20 rounded border border-slate-200 p-1.5"/></label>
        <label>Unit <select data-timing-unit class="rounded border border-slate-200 p-1.5">
          ${Object.keys(TIMING_UNITS).map(unit => `<option ${unit === (timing?.lookback?.unit || "days") ? "selected" : ""}>${unit}</option>`).join("")}
        </select></label>
      </div>
      <button type="button" data-timing-save class="font-semibold text-blue-700">Save timing</button>
    </div>
    <label class="block text-xs text-slate-500">Timing wording <input data-timing-description value="${escapeHtml(timing?.description || "")}" placeholder="e.g. in de afgelopen 5 jaar" class="mt-1 w-full rounded border border-slate-200 p-1.5"/></label>
    <p class="text-[11px] text-slate-500">Windows count back from screening. Unspecified keeps timing in the criterion text. Save your choice to protect it from suggestions.</p>
    <p data-timing-error role="status" class="text-xs text-slate-600"></p>
  </div>`;
}

// Time-frame chip on a criterion card: one text and one look, at render and after saving.
function timingSummaryText(timing) {
  if (!timing) return "No time frame";
  return `Timing: ${timing.scope}${timing.lookback ? ` (${timing.lookback.value} ${timing.lookback.unit})` : ""}`;
}
function timingSummaryClass(timing) {
  return timing
    ? "inline-flex items-center rounded-md border border-amber-100 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800"
    : "text-[11px] text-slate-400";
}

// Order step: the first card cannot move up, the last cannot move down (also after a drag).
function paintOrderButtons(host) {
  const cards = Array.from(host.querySelectorAll(".criterion-card"));
  cards.forEach((card, i) => {
    const up = card.querySelector('[data-order-move="-1"]'), down = card.querySelector('[data-order-move="1"]');
    if (up) up.disabled = i === 0;
    if (down) down.disabled = i === cards.length - 1;
  });
}

function buildCriterionRow(trial, c, ci, mode = currentCriteriaStep()) {
  const step = CRITERIA_STEPS.some(s => s.id === mode) ? mode : currentCriteriaStep();
  const showClarify = step === "clarify";
  const showDocs = step === "documents";
  const showOrder = step === "order";
  const showActivate = step === "activate";
  const card = document.createElement("div");
  card.className = `criterion-card bg-white border border-slate-200 rounded-xl ${showClarify || showDocs ? "px-4 py-3" : "px-4 py-2.5"} hover:border-blue-200 hover:shadow-sm transition`;
  card.draggable = showOrder;
  card.dataset.cid = c.criterion_id;

  const typeColor = c.type === "exclusion"
    ? "bg-rose-50 text-rose-700 border-rose-200"
    : "bg-emerald-50 text-emerald-700 border-emerald-200";

  // Quantitative pill (boolean is implicit when omitted; less visual noise).
  const evalPill = c.evaluation_type === "quantitative" && c.structured_target
    ? `<span class="inline-flex items-center gap-1 text-[11px] font-medium rounded-md bg-indigo-50 text-indigo-700 border border-indigo-100 px-2 py-0.5">
         ${escapeHtml(c.structured_target.metric)} ${escapeHtml(c.structured_target.operator)} ${c.structured_target.value}${c.structured_target.upper_value!==undefined?`–${c.structured_target.upper_value}`:""}${c.structured_target.unit?` ${escapeHtml(c.structured_target.unit)}`:""}
       </span>`
    : "";
  const codePill = c.structured_target?.standard_code
    ? `<span class="text-[10px] font-mono text-slate-400" title="Ontology code used by the matching engine to align with patient EHR fields">${escapeHtml(c.structured_target.standard_code)}</span>`
    : "";

  // Category label (informational pill, not an interactive control).
  const categoryNorm = (c.category || "").toLowerCase().trim();
  const categoryDoc = docById(categoryNorm);
  const isOtherCategory = categoryNorm === "other" || !categoryDoc;
  const categoryLabel = isOtherCategory ? "other" : (categoryDoc.short || categoryNorm);

  // Guidance datalist for the 'other' textarea.
  const guidanceListId = `guidance-list-${trial.trial_id}-${c.criterion_id}`.replace(/[^a-z0-9_-]/gi, "_");

  // Render-time helpers ----------------------------------------------------
  const otherActiveNow = () => docRoutingState(c, "other") !== "off";
  const rankCell = showOrder
    ? `<button type="button" data-handle title="Drag to reorder"
          class="text-slate-300 hover:text-slate-500 cursor-grab select-none">
          <svg viewBox="0 0 24 24" class="w-4 h-4" fill="currentColor"><circle cx="9" cy="6" r="1.4"/><circle cx="15" cy="6" r="1.4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/><circle cx="9" cy="18" r="1.4"/><circle cx="15" cy="18" r="1.4"/></svg>
        </button>`
    : "";
  const arrowBtn = "p-1.5 text-slate-500 hover:bg-slate-50 hover:text-slate-900 disabled:text-slate-300 disabled:hover:bg-white disabled:cursor-not-allowed";
  const arrowSvg = d => `<svg viewBox="0 0 24 24" class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const lastVisible = visibleCriteriaForStep(trial, "order").length - 1;
  const orderControls = showOrder ? `
    <div class="inline-flex shrink-0 overflow-hidden rounded-lg border border-slate-200 bg-white divide-x divide-slate-200">
      <button type="button" data-order-move="-1" title="Move up" aria-label="Move up" ${ci === 0 ? "disabled" : ""} class="${arrowBtn}">${arrowSvg('<path d="M12 19V5"/><path d="M6 11l6-6 6 6"/>')}</button>
      <button type="button" data-order-move="1" title="Move down" aria-label="Move down" ${ci >= lastVisible ? "disabled" : ""} class="${arrowBtn}">${arrowSvg('<path d="M12 5v14"/><path d="M6 13l6 6 6-6"/>')}</button>
    </div>
  ` : "";
  const statusSummary = !showActivate && c.status === "inactive"
    ? `<span class="inline-flex items-center text-[10px] font-semibold rounded-md bg-slate-100 text-slate-500 border border-slate-200 px-2 py-0.5">Inactive</span>`
    : "";
  const clarifyAction = showClarify ? `
    <div class="mt-2 flex flex-wrap items-center gap-2">
      <button type="button" data-clarify-toggle title="Manually rewrite this criterion, or ask the LLM for an editable draft"
        class="inline-flex items-center gap-1.5 text-[11px] font-semibold rounded-md border border-slate-200 bg-white text-slate-700 px-2.5 py-1.5 hover:border-blue-200 hover:bg-blue-50 hover:text-blue-700">
        <svg viewBox="0 0 24 24" class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20l9-9-4-4-9 9-1 5 5-1z" stroke-linejoin="round"/></svg>
        Clarify / rewrite
      </button>
    </div>
  ` : "";
  const clarifyPanelHtml = showClarify ? `
    <!-- Rewrite panel: manual first, LLM as an editable draft assist -->
    <div data-clarify-panel class="hidden mt-3 rounded-lg border border-blue-200 bg-blue-50/60 p-3">
      <div class="flex items-start justify-between gap-3">
        <div>
          <div class="text-[11px] font-semibold text-blue-800">Clarify criterion text</div>
          <div class="text-[10.5px] text-blue-700/80 mt-0.5">Edit directly, or generate an LLM draft and review it before applying.</div>
        </div>
        <button type="button" data-clarify-cancel
          class="text-[11px] font-medium text-slate-500 hover:text-slate-700 px-1">Close</button>
      </div>
      <div class="mt-3 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(240px,0.48fr)] gap-3">
        <label class="block">
          <span class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Reviewed criterion text</span>
          <textarea data-clarify-manual rows="3"
            class="mt-1 w-full text-[12px] rounded-md border border-blue-200 bg-white focus:border-blue-400 focus:outline-none px-2.5 py-1.5 resize-y">${escapeHtml(c.original_text)}</textarea>
        </label>
        <label class="block">
          <span class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Optional LLM guidance</span>
          <textarea data-clarify-input rows="3"
            placeholder="Example: HER2-low means IHC 1+ or 2+ ISH-negative."
            class="mt-1 w-full text-[12px] rounded-md border border-blue-200 bg-white focus:border-blue-400 focus:outline-none px-2.5 py-1.5 resize-y"></textarea>
        </label>
      </div>
      <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span data-clarify-status class="text-[10.5px]"></span>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" data-clarify-copy title="Copy the same prompt used by Draft with LLM"
            class="text-[11px] font-semibold rounded-md bg-white text-slate-700 border border-slate-200 px-3 py-1.5 hover:bg-slate-50">Copy prompt</button>
          <button type="button" data-clarify-run
            class="text-[11px] font-semibold rounded-md bg-white text-blue-700 border border-blue-200 px-3 py-1.5 hover:bg-blue-50 disabled:opacity-50">Draft with LLM</button>
          <button type="button" data-clarify-apply
            class="text-[11px] font-semibold rounded-md bg-blue-600 text-white px-3 py-1.5 hover:bg-blue-700">Apply manual rewrite</button>
        </div>
      </div>
    </div>
  ` : "";
  const routingStrip = showDocs ? `
    <!-- Routing strip -->
    <div class="mt-3 pt-3 border-t border-slate-100">
      <div class="flex flex-wrap items-center gap-2 mb-2">
        <span class="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">Where to find this in patient docs</span>
        <span class="text-[10px] text-slate-400">click to cycle:
          <span class="inline-flex items-center gap-1 ml-1"><span class="inline-block w-2 h-2 rounded-full bg-blue-600"></span>primary</span>
          <span class="inline-flex items-center gap-1 ml-1"><span class="inline-block w-2 h-2 rounded-full bg-amber-300"></span>fallback</span>
          <span class="inline-flex items-center gap-1 ml-1"><span class="inline-block w-2 h-2 rounded-full bg-slate-200"></span>off</span>
        </span>
      </div>
      <div class="flex flex-wrap gap-1.5" data-routing></div>
      <div data-other-guidance class="${otherActiveNow() || String(c.guidance || "").trim() ? "" : "hidden"} mt-2">
        <textarea data-guidance list="${guidanceListId}" rows="2"
          placeholder="Free-text guidance for the matching agent (e.g. 'check signed consent form is on file')"
          class="w-full text-[12px] rounded-md border border-amber-200 bg-amber-50/40 focus:bg-white focus:border-amber-400 focus:outline-none px-2.5 py-1.5 resize-y">${escapeHtml(c.guidance||"")}</textarea>
        <datalist id="${guidanceListId}" data-guidance-list></datalist>
      </div>
    </div>
  ` : "";

  card.innerHTML = `
    <!-- Header row: rank | criterion text | step-specific action -->
    <div class="grid grid-cols-[auto_minmax(0,1fr)] lg:grid-cols-[auto_minmax(0,1fr)_auto] ${showOrder ? "items-center" : "items-start"} gap-3">
      <div class="shrink-0 flex items-center gap-2">
        ${rankCell}
        <span data-rank title="Run-order position (lower = run earlier)"
          class="w-7 h-7 grid place-items-center rounded-full bg-slate-100 text-slate-700 text-[12px] font-bold">${ci+1}</span>
      </div>

      <div class="flex-1 min-w-0">
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
          <span class="inline-flex items-center text-[11px] font-semibold rounded-md border ${typeColor} px-2 py-0.5">${escapeHtml(c.criterion_id)}</span>
          <span title="Document type where this is looked up first"
            class="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600">${escapeHtml(categoryLabel)}</span>
          ${evalPill}
          ${codePill}
          ${statusSummary}
          <span data-timing-summary class="${timingSummaryClass(c.timing)}">${escapeHtml(timingSummaryText(c.timing))}</span>
        </div>
        <div data-text class="${showClarify || showDocs ? "mt-2 text-[13px] leading-relaxed" : "mt-1.5 text-[13px] leading-snug criteria-compact-text"} text-slate-800">${escapeHtml(c.original_text)}</div>
        <div data-original-line></div>
        ${clarifyAction}
      </div>

      <div class="col-start-2 justify-self-start lg:col-start-auto lg:justify-self-auto flex shrink-0 items-center gap-2">
        ${orderControls}
        ${showActivate ? `<button type="button" data-status-toggle
          class="shrink-0 text-[11px] font-semibold rounded-full px-3 py-1 border transition w-24 mt-0.5"></button>` : ""}
      </div>
    </div>

    ${clarifyPanelHtml}
    ${showClarify ? timingEditorHtml(c) : ""}
    ${routingStrip}
  `;

  const timingScope = card.querySelector("[data-timing-scope]");
  timingScope?.addEventListener("change", () => {
    card.querySelector("[data-timing-window]").classList.toggle("hidden", timingScope.value !== "window");
  });
  card.querySelector("[data-timing-save]")?.addEventListener("click", () => {
    const status = card.querySelector("[data-timing-error]");
    try {
      const scope = timingScope.value;
      const description = card.querySelector("[data-timing-description]").value.trim();
      const timing = scope ? { scope, ...(description ? { description } : {}) } : undefined;
      if (scope === "window") {
        const unit = card.querySelector("[data-timing-unit]").value;
        timing.lookback = { value: Number(card.querySelector("[data-timing-value]").value), unit, code: TIMING_UNITS[unit] };
      }
      setCriterionTiming(trial, c, timing);
      const chip = card.querySelector("[data-timing-summary]");
      chip.textContent = timingSummaryText(timing);
      chip.className = timingSummaryClass(timing);
      status.textContent = "Timing saved.";
    } catch (e) { status.textContent = e.message; }
  });

  // ---------- Render the routing chips ----------
  const routingHost = card.querySelector("[data-routing]");
  const otherGuidance = card.querySelector("[data-other-guidance]");
  if (routingHost) {
    matrixDocs().forEach(d => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.dataset.doc = d.id;
      routingHost.appendChild(chip);
      renderMatrixCell(chip, c, d, () => {
        markTrialEdited(trial);
        if (d.id === "other" && otherGuidance) {
          otherGuidance.classList.toggle("hidden", !otherActiveNow() && !String(c.guidance || "").trim());
          if (otherActiveNow()) {
            refreshGuidanceSuggestions(card.querySelector("[data-guidance-list]"), c);
            card.querySelector("[data-guidance]")?.focus();
          }
        }
      });
    });
  }

  // ---------- Inline original-text "was: ... revert" line ----------
  const textEl = card.querySelector("[data-text]");
  const originalLine = card.querySelector("[data-original-line]");
  const clarifyManual = card.querySelector("[data-clarify-manual]");
  const setClarifyStatus = (message, className = "text-[10.5px] text-slate-500") => {
    const el = card.querySelector("[data-clarify-status]");
    if (!el) return;
    el.textContent = message;
    el.className = className;
  };
  const syncCriterionText = () => {
    textEl.textContent = c.original_text;
    if (clarifyManual) clarifyManual.value = c.original_text;
  };
  const applyCriterionRewrite = (nextText, { aiDraft = false } = {}) => {
    const next = normalizeCriterionRewriteText(nextText);
    if (!next) {
      setClarifyStatus("Criterion text cannot be empty.", "text-[10.5px] text-rose-600");
      return false;
    }
    if (next === c.original_text) {
      setClarifyStatus("No change to apply.", "text-[10.5px] text-slate-500");
      return false;
    }
    if (!c.original_text_raw) c.original_text_raw = c.original_text;
    c.original_text = next;
    if (c.original_text_raw === c.original_text) delete c.original_text_raw;
    syncCriterionText();
    refreshOriginalLine();
    markTrialEdited(trial);
    if (aiDraft) markTrialAI(trial, activeAIByline());
    setClarifyStatus("Applied.", "text-[10.5px] text-emerald-600");
    return true;
  };
	  const refreshOriginalLine = () => {
	    originalLine.innerHTML = "";
	    if (!showClarify) return;
	    if (c.original_text_raw && c.original_text_raw !== c.original_text) {
      const div = document.createElement("div");
      div.className = "mt-1 text-[10px] text-slate-400 italic";
      div.innerHTML = `was: "${escapeHtml(c.original_text_raw)}" <button type="button" data-clarify-revert class="ml-1 text-blue-600 hover:underline not-italic font-semibold">revert</button>`;
      originalLine.appendChild(div);
      div.querySelector("[data-clarify-revert]").addEventListener("click", () => {
        c.original_text = c.original_text_raw;
        delete c.original_text_raw;
        syncCriterionText();
        markTrialEdited(trial);
        refreshOriginalLine();
      });
    }
  };
  refreshOriginalLine();

  // ---------- Stage expansion (inline below criterion text) ----------
  const stageMatch = detectStageRange(c.original_text);
  if (showClarify && stageMatch) {
    const stageBar = document.createElement("div");
    stageBar.className = "mt-2 flex flex-wrap items-center gap-1.5";
    const expanded = c.stage_expansion?.values || [];
    if (expanded.length) {
      stageBar.innerHTML = `<span class="text-[10px] text-slate-500 font-semibold uppercase tracking-wider">${escapeHtml(stageMatch.system)}:</span>` +
        expanded.map(v => `<span class="inline-flex items-center text-[11px] rounded-md bg-violet-50 text-violet-700 border border-violet-100 px-2 py-0.5">${escapeHtml(v.stage)}${v.tnm ? ` <span class="text-violet-400 font-normal ml-1">${escapeHtml(v.tnm)}</span>` : ""}</span>`).join("");
    } else {
      const btn = document.createElement("button");
      btn.className = "inline-flex items-center gap-1 text-[10px] font-semibold rounded-md bg-violet-50 text-violet-700 border border-violet-200 px-2 py-0.5 hover:bg-violet-100";
      btn.innerHTML = `<svg viewBox="0 0 24 24" class="w-3 h-3" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14" stroke-linecap="round"/></svg> Expand ${escapeHtml(stageMatch.system)} stages`;
      btn.title = "Use the LLM to enumerate explicit stages with TNM-8 mappings.";
      btn.addEventListener("click", () => expandStagesForCriterion(c, stageMatch, stageBar, trial));
      stageBar.appendChild(btn);
    }
    originalLine.after(stageBar);
  }

  // ---------- Status toggle (active / inactive) ----------
  const statusBtn = card.querySelector("[data-status-toggle]");
  const paintStatus = () => {
    if (!statusBtn) return;
    const cur = STATUS_CYCLE.find(s => s.id === c.status) || STATUS_CYCLE[0];
    statusBtn.className = `shrink-0 text-[11px] font-semibold rounded-full px-3 py-1 border transition w-24 mt-0.5 ${cur.cls}`;
    statusBtn.textContent = cur.label;
    statusBtn.title = `Click to ${c.status === "active" ? "deactivate" : "activate"} this criterion`;
    card.classList.toggle("opacity-60", c.status === "inactive");
  };
  paintStatus();
  statusBtn?.addEventListener("click", () => {
    c.status = c.status === "active" ? "inactive" : "active";
    markTrialEdited(trial);
    paintStatus();
  });

	  card.querySelectorAll("[data-order-move]").forEach(btn => {
	    btn.addEventListener("click", () => {
	      const moved = moveCriterion(trial, c.criterion_id, Number(btn.dataset.orderMove || 0), { activeOnly: true });
	      if (moved) renderTrialCardForTrial(trial);
	    });
	  });

  // ---------- Guidance textarea ----------
  const guidance = card.querySelector("[data-guidance]");
  const dlist    = card.querySelector("[data-guidance-list]");
  if (guidance) {
    refreshGuidanceSuggestions(dlist, c);
    guidance.addEventListener("input", () => { c.guidance = guidance.value; markTrialEdited(trial); });
    guidance.addEventListener("blur", () => {
      const v = guidance.value.trim();
      if (v) recordGuidance(c.category, v);
    });
  }

  // ---------- Clarify panel wiring ----------
  const clarifyToggle = card.querySelector("[data-clarify-toggle]");
  const clarifyPanel  = card.querySelector("[data-clarify-panel]");
  const clarifyInput  = card.querySelector("[data-clarify-input]");
  const clarifyApply  = card.querySelector("[data-clarify-apply]");
  const clarifyRun    = card.querySelector("[data-clarify-run]");
  const clarifyCopy   = card.querySelector("[data-clarify-copy]");
  const clarifyCancel = card.querySelector("[data-clarify-cancel]");
  let clarifyDraftText = "";
  let clarifyDraftIsAI = false;
  clarifyToggle?.addEventListener("click", () => {
    const open = !clarifyPanel.classList.contains("hidden");
    clarifyPanel.classList.toggle("hidden", open);
    if (!open) {
      syncCriterionText();
      setClarifyStatus("");
      clarifyDraftText = "";
      clarifyDraftIsAI = false;
      clarifyManual?.focus();
    }
  });
  clarifyManual?.addEventListener("input", () => {
    if (clarifyManual.value !== clarifyDraftText) clarifyDraftIsAI = false;
    setClarifyStatus("");
  });
  clarifyCancel?.addEventListener("click", () => {
    clarifyPanel.classList.add("hidden");
    syncCriterionText();
    setClarifyStatus("");
  });
  clarifyApply?.addEventListener("click", () => {
    const applied = applyCriterionRewrite(clarifyManual?.value || "", { aiDraft: clarifyDraftIsAI });
    if (applied) {
      clarifyDraftText = "";
      clarifyDraftIsAI = false;
      setTimeout(() => { clarifyPanel.classList.add("hidden"); setClarifyStatus(""); }, 700);
    }
  });
  clarifyCopy?.addEventListener("click", async () => {
    const userHint = (clarifyInput?.value || "").trim();
    const prompt = buildCriterionClarifyPrompt(trial, c, userHint);
    const copied = await copyToClipboard(prompt.manual);
    setClarifyStatus(
      copied ? "Prompt copied. Paste returned JSON above and apply." : "Copy failed - select and copy manually.",
      copied ? "text-[10.5px] text-emerald-600" : "text-[10.5px] text-rose-600",
    );
  });
  clarifyRun?.addEventListener("click", async () => {
    if (!hasLLMCredentials()) {
      setClarifyStatus(missingCredentialText(), "text-[10.5px] text-rose-600");
      return;
    }
    const userHint = (clarifyInput?.value || "").trim();
    clarifyRun.disabled = true;
    setClarifyStatus("Drafting...", "text-[10.5px] text-slate-500 italic");
    try {
      const newText = await clarifyCriterionWithLLM(trial, c, userHint);
      if (newText && newText !== c.original_text) {
        if (clarifyManual) clarifyManual.value = newText;
        clarifyDraftText = newText;
        clarifyDraftIsAI = true;
        setClarifyStatus("Draft inserted. Review, edit if needed, then apply.", "text-[10.5px] text-emerald-600");
      } else {
        setClarifyStatus("No change suggested.", "text-[10.5px] text-slate-500");
      }
    } catch (e) {
      setClarifyStatus(`Error: ${e.message}`, "text-[10.5px] text-rose-600");
    } finally {
      clarifyRun.disabled = false;
    }
  });

  return card;
}

// Call the LLM to rewrite a single criterion so it is unambiguous and
// self-contained. The prompt teaches the model to bake in the background
// knowledge a downstream matcher would otherwise need to invent.
function buildCriterionClarifyPrompt(trial, criterion, userHint) {
  const system = `You rewrite a SINGLE clinical-trial eligibility criterion so it is fully explicit, unambiguous, self-contained, and faithful to the TrialSchema constraint used by a downstream patient-matching agent.

Rules:
- Preserve the original meaning exactly. NEVER make the criterion more or less restrictive.
- Preserve quantitative operator strictness exactly: ">" stays strictly greater than, ">=" stays greater than or equal to, "<" stays strictly less than, "<=" stays less than or equal to.
- If a boundary case matters, state it explicitly (e.g. "exactly 18 years old does not satisfy" for age > 18; "18 years old satisfies" for age >= 18).
- Mirror the supplied structured_target when present: metric, operator, value, upper_value, and unit must match the wording.
- Preserve supplied timing and its scope/lookback exactly; do not turn historical requirements into current-only checks.
- Include the evaluation timepoint when present in the source, supplied timing, or structured target context (e.g. at eligibility assessment, at enrollment, at inclusion, before eligibility assessment). If no timepoint is given, leave it unspecified; do not invent a current-only requirement or protocol-specific dates.
- Resolve abbreviations only when clinically safe and keep the abbreviation when useful (e.g. "WHO performance status", "PSMA scan", "HPV/p16").
- For composite AND/OR criteria, keep all logical alternatives explicit; do not simplify away branches.
- Keep it one sentence, or two short sentences when a boundary case needs a second sentence.
Return STRICT JSON: {"rewritten":"...string..."}. No prose.`;
  const m = trial.metadata || {};
  const structured = criterion.evaluation_type === "quantitative" && criterion.structured_target
    ? JSON.stringify(criterion.structured_target)
    : "";
  const user = [
    m.brief_title ? `Trial title: ${m.brief_title}` : "",
    m.conditions?.length ? `Conditions: ${m.conditions.join(", ")}` : "",
    `Criterion type: ${criterion.type}`,
    `Criterion category: ${criterion.category}`,
    criterion.original_text_raw ? `Verbatim source text: ${criterion.original_text_raw}` : "",
    `Original text: ${criterion.original_text}`,
    structured ? `Structured target to preserve: ${structured}` : "",
    criterion.timing ? `Evidence timing to preserve: ${JSON.stringify(criterion.timing)}` : "",
    userHint ? `\nUser guidance (apply this when rewriting): ${userHint}` : "",
  ].filter(Boolean).join("\n");
  return { system, user, manual: formatPromptForManualLLM(system, user) };
}

function normalizeCriterionRewriteText(input) {
  let text = String(input || "").trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
  if (text.startsWith("{") || text.startsWith("\"")) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "string") return parsed.trim();
      if (parsed && typeof parsed.rewritten === "string") return parsed.rewritten.trim();
    } catch (_) {
      // Keep the pasted text as-is when it is not parseable JSON.
    }
  }
  return text;
}

async function clarifyCriterionWithLLM(trial, criterion, userHint) {
  const prompt = buildCriterionClarifyPrompt(trial, criterion, userHint);
  const parsed = await callLLMJson({ system: prompt.system, user: prompt.user });
  return String(parsed.rewritten || "").trim();
}

function docRoutingState(criterion, docId) {
  if (criterion.routing.primary_docs.includes(docId)) return "primary";
  if (criterion.routing.fallback_docs.includes(docId)) return "fallback";
  return "off";
}

function setDocRouting(criterion, docId, next) {
  // Strip from both arrays first, then add to the chosen one.
  criterion.routing.primary_docs  = criterion.routing.primary_docs.filter(x => x !== docId);
  criterion.routing.fallback_docs = criterion.routing.fallback_docs.filter(x => x !== docId);
  if (next === "primary")  criterion.routing.primary_docs.push(docId);
  if (next === "fallback") criterion.routing.fallback_docs.push(docId);
}

function renderMatrixCell(btn, criterion, doc, onAfterChange) {
  const paint = () => {
    const state = docRoutingState(criterion, doc.id);
    btn.title = `${doc.label} — ${doc.hint}\n(current: ${state})`;
    const base = "inline-flex items-center gap-1 text-[11px] font-semibold rounded-md px-2.5 py-1 border transition";
    const isOther = doc.id === "other";
    if (state === "primary") {
      btn.className = `${base} bg-blue-600 text-white border-blue-600 hover:bg-blue-700`;
    } else if (state === "fallback") {
      btn.className = `${base} bg-amber-100 text-amber-700 border-amber-300 hover:bg-amber-200`;
    } else {
      btn.className = `${base} bg-white text-slate-400 border-slate-200 hover:border-blue-300 hover:text-blue-600${isOther ? " border-dashed" : ""}`;
    }
    btn.innerHTML = `<span>${escapeHtml(doc.short)}</span>`;
  };
  paint();
  btn.addEventListener("click", () => {
    const cycle = { off: "primary", primary: "fallback", fallback: "off" };
    setDocRouting(criterion, doc.id, cycle[docRoutingState(criterion, doc.id)]);
    paint();
    onAfterChange?.();
  });
}

// HTML5 drag-and-drop reordering. After every drop we re-emit
// priority_level = 1..N based on the new visual position so the displayed
// rank badge always matches the order in the list.
function enableCriterionDrag(host, trial) {
  let dragSrc = null;
  const cards = () => Array.from(host.querySelectorAll(".criterion-card"));
  const repaintRanks = () => {
    cards().forEach((card, i) => {
      const badge = card.querySelector("[data-rank]");
      if (badge) badge.textContent = String(i + 1);
    });
  };
  cards().forEach(card => {
    card.addEventListener("dragstart", (e) => {
      dragSrc = card;
      card.classList.add("opacity-50");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", card.dataset.cid || "");
    });
    card.addEventListener("dragend", () => card.classList.remove("opacity-50"));
    card.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (!dragSrc || dragSrc === card) return;
      const rect = card.getBoundingClientRect();
      const before = (e.clientY - rect.top) < rect.height / 2;
      host.insertBefore(dragSrc, before ? card : card.nextSibling);
    });
    card.addEventListener("drop", (e) => {
      e.preventDefault();
      const order = cards().map(r => r.dataset.cid);
      applyVisibleCriteriaOrder(trial, order);
      markTrialEdited(trial);
      repaintRanks();
      paintOrderButtons(host);
    });
  });
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

async function copyToClipboard(text) {
  const txt = String(text ?? "");
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(txt);
      return true;
    } catch (_) {
      // Fall through to the legacy selection path.
    }
  }
  const ta = document.createElement("textarea");
  ta.value = txt;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "-1000px";
  ta.style.left = "-1000px";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  try {
    return document.execCommand("copy");
  } catch (_) {
    return false;
  } finally {
    document.body.removeChild(ta);
  }
}


/* ============================== 9. EXPORT ============================== */
//
// External wire format: TrialSchema v1.
// Source of truth: docs/schemas/trialschema.v1.schema.json
//                  ($id https://trialschema.org/v1/export.schema.json)
//
// The internal app data model is an implementation detail; everything that
// crosses the app boundary (download, re-import) flows through these two
// transforms. End users never hand-curate ontology codes — the LLM populates
// best-effort hints during extraction, and free-text fallbacks remain valid.

const TS_V1 = {
  FORMAT: "trialschema",
  VERSION: "1.1",
  GENERATOR: { name: "trialschema-ui", version: "1.1.0" },
  DOC_TYPE_MAP: {
    intake_notes:      "intake-notes",
    referral_letters:  "referral-letters",
    mdt_notes:         "mdt-notes",
    pathology:         "pathology",
    imaging_radiology: "imaging",
    treatment_history: "treatment-history",
    molecular_genomic: "molecular-genomic",
    core_lab:          "core-lab",
    other:             "other",
    unknown:           null,
  },
  DOC_TYPE_INVERSE: {
    "intake-notes":      "intake_notes",
    "referral-letters":  "referral_letters",
    "mdt-notes":         "mdt_notes",
    "pathology":         "pathology",
    "imaging":           "imaging_radiology",
    "treatment-history": "treatment_history",
    "molecular-genomic": "molecular_genomic",
    "core-lab":          "core_lab",
    "other":             "other",
  },
  TERMINOLOGY_SYSTEMS: {
    LOINC:       "http://loinc.org",
    SNOMED:      "http://snomed.info/sct",
    "SNOMED-CT": "http://snomed.info/sct",
    SCT:         "http://snomed.info/sct",
    RXNORM:      "http://www.nlm.nih.gov/research/umls/rxnorm",
    ICD10:       "http://hl7.org/fhir/sid/icd-10",
    "ICD-10":    "http://hl7.org/fhir/sid/icd-10",
    ICD11:       "http://id.who.int/icd11",
    HGNC:        "http://www.genenames.org",
    ATC:         "http://www.whocc.no/atc",
  },
  DOMAIN_FOR_CATEGORY: {
    intake_notes:      "demographics",
    referral_letters:  "condition",
    mdt_notes:         "procedure",
    pathology:         "observation",
    imaging_radiology: "observation",
    treatment_history: "medication",
    molecular_genomic: "genomic",
    core_lab:          "observation",
    other:             "other",
  },
};

function tsv1WireDocId(id) {
  const k = normalizeDocId(id);
  return TS_V1.DOC_TYPE_MAP[k] || k.replace(/_/g, "-");
}

function tsv1InternalDocId(id) {
  const s = String(id || "").trim().toLowerCase();
  return TS_V1.DOC_TYPE_INVERSE[s] || normalizeDocId(s);
}

function tsv1RoutingProfile() {
  const docs = matrixDocs().map((d, i) => ({
    id: tsv1WireDocId(d.id),
    label: String(d.label || ""),
    hint: String(d.hint || ""),
  }));
  return {
    id: tsv1WireDocId(state.routingProfile.id || "default_clinical"),
    label: String(state.routingProfile.label || ""),
    document_type_system: "https://trialschema.org/v1/document-types",
    default_scan_set: defaultScanDocIds().map(tsv1WireDocId),
    default_visit_order: docs.map(d => d.id),
    document_types: docs,
  };
}

function fromV1RoutingProfile(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  let docs = Array.isArray(src.document_types) ? src.document_types.map(d => ({
    id: tsv1InternalDocId(d.id),
    label: d.label,
    short: d.short,
    group: d.group,
    hint: d.hint,
    concept_domain: d.concept_domain,
    rank: Number.isFinite(+d.rank) ? +d.rank : 999,
  })) : cloneRoutingProfile(DEFAULT_ROUTING_PROFILE).document_types;
  const order = Array.isArray(src.default_visit_order) ? src.default_visit_order.map(tsv1InternalDocId) : [];
  if (order.length) {
    docs.sort((a, b) => {
      const ai = order.indexOf(a.id), bi = order.indexOf(b.id);
      return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
    });
  } else {
    docs.sort((a, b) => a.rank - b.rank);
  }
  return normalizeRoutingProfile({
    id: tsv1InternalDocId(src.id || "default-clinical"),
    label: src.label || "Imported routing profile",
    document_types: docs,
    default_scan_set: Array.isArray(src.default_scan_set) ? src.default_scan_set.map(tsv1InternalDocId) : undefined,
  });
}

function tsv1ParseCode(raw) {
  // "LOINC:2160-0" -> { system, code }; bare "X" -> { code }; empty -> null
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const uri = s.match(/^(https?:\/\/[^|\s]+)\s*\|\s*(.+)$/);
  if (uri) return { system: uri[1], code: uri[2].trim() };
  const m = s.match(/^([A-Za-z][A-Za-z0-9.-]*)\s*[:|]\s*(.+)$/);
  if (m) {
    const key = m[1].toUpperCase().replace(/\.(ORG|INFO|COM)$/, "").replace(/^SNOMED\.INFO\/SCT$/, "SNOMED");
    const sys = TS_V1.TERMINOLOGY_SYSTEMS[key]
      || Object.values(TS_V1.TERMINOLOGY_SYSTEMS).find(u => u.replace(/^https?:\/\/(www\.)?/, "").toUpperCase() === m[1].toUpperCase());
    if (sys) return { system: sys, code: m[2].trim() };
  }
  // A code without a known system is not a valid Coding on its own (schema anyOf); keep it as text.
  return { text: s };
}

function tsv1SystemShortName(system) {
  const hit = Object.entries(TS_V1.TERMINOLOGY_SYSTEMS).find(([, u]) => u === system);
  return hit ? hit[0] : String(system || "").split("/").pop();
}

function tsv1Coding(parts) {
  if (!parts) return null;
  const out = {};
  if (parts.system)  out.system  = parts.system;
  if (parts.code)    out.code    = parts.code;
  if (parts.display) out.display = parts.display;
  if (parts.text)    out.text    = parts.text;
  return Object.keys(out).length ? out : null;
}

function tsv1UcumForUnit(unit) {
  if (!unit) return null;
  const u = String(unit).trim();
  const map = {
    "%": "%", "years": "a", "year": "a", "yr": "a",
    "months": "mo", "month": "mo", "mo": "mo",
    "weeks": "wk", "week": "wk", "wk": "wk",
    "days": "d", "day": "d", "d": "d",
    "hours": "h", "hour": "h", "h": "h",
    "minutes": "min", "minute": "min", "min": "min",
    "mmHg": "mm[Hg]", "mm Hg": "mm[Hg]",
    "ml/min": "mL/min", "mL/min": "mL/min",
  };
  return map[u] || u;
}

function tsv1Quantity(value, unit) {
  if (!Number.isFinite(+value)) return null;
  const q = { value: +value };
  if (unit) {
    q.unit = String(unit);
    q.system = "http://unitsofmeasure.org";
    q.code = tsv1UcumForUnit(unit);
  }
  return q;
}

function tsv1Constraint(c) {
  // Build a v1 tagged-union constraint from the internal criterion shape.
  // Always-valid fallback: { kind: "text", description: source_text }.
  const fallback = () => ({ kind: "text", description: String(c.original_text || "") });
  if (c.evaluation_type !== "quantitative" || !c.structured_target) return fallback();
  const st = c.structured_target;
  const op = st.operator;
  if (op === "between" && Number.isFinite(+st.value) && Number.isFinite(+st.upper_value)) {
    return {
      kind: "range",
      low:  tsv1Quantity(st.value, st.unit),
      high: tsv1Quantity(st.upper_value, st.unit),
    };
  }
  const q = tsv1Quantity(st.value, st.unit);
  if (!q || !["<", "<=", "=", ">=", ">", "!="].includes(op)) return fallback();
  return { kind: "comparison", operator: op, quantity: q };
}

function tsv1Criterion(c, idx) {
  const doc = docById(c.category);
  const imp = c.imported && typeof c.imported === "object" ? c.imported : null;
  const unchanged = !!imp && imp.sig === criterionEvalSignature(c);
  let concept;
  if (imp?.concept && typeof imp.concept === "object" && (unchanged || !c.structured_target)) {
    concept = JSON.parse(JSON.stringify(imp.concept));
  } else {
    concept = { domain: imp?.concept?.domain || doc?.concept_domain || TS_V1.DOMAIN_FOR_CATEGORY[c.category] || "other" };
    const code = tsv1ParseCode(c.structured_target?.standard_code);
    if (code) concept.code = tsv1Coding(code);
    if (c.structured_target?.metric) concept.text = String(c.structured_target.metric);
  }
  const constraint = unchanged && imp.constraint && typeof imp.constraint === "object"
    ? JSON.parse(JSON.stringify(imp.constraint)) : tsv1Constraint(c);
  return {
    id: c.criterion_id,
    kind: c.type === "exclusion" ? "exclusion" : "inclusion",
    enabled: c.status !== "inactive",
    rank: Number.isFinite(+c.priority_level) ? +c.priority_level : (idx + 1),
    source_text: String(c.original_text_raw || c.original_text || ""),
    clarified_text: c.original_text_raw && c.original_text_raw !== c.original_text
      ? String(c.original_text) : null,
    concept,
    assertion: ["present", "absent", "unknown"].includes(c.assertion) ? c.assertion : "present",
    constraint,
    ...(c.timing !== undefined ? { timing: validateTiming(c.timing) } : {}),
    ...(tsv1CriterionExtensions(c) ? { extensions: tsv1CriterionExtensions(c) } : {}),
    routing: {
      primary:  (c.routing?.primary_docs  || []).map(d => coerceDocIdToProfile(d)).filter(Boolean).map(tsv1WireDocId),
      fallback: (c.routing?.fallback_docs || []).map(d => coerceDocIdToProfile(d)).filter(Boolean).map(tsv1WireDocId),
    },
    guidance: typeof c.guidance === "string" ? c.guidance : "",
    // Keep imported provenance; only criteria without one are stamped with the current provider.
    provenance: c.provenance && typeof c.provenance === "object" && Object.keys(c.provenance).length
      ? { ...c.provenance }
      : { extracted_at: new Date().toISOString(), extracted_by: activeAIByline() },
  };
}

function tsv1CriterionExtensions(c) {
  const out = { ...(c.foreign_extensions || {}) };
  if (c.timing_reviewed) out[WORKSPACE_EXT_KEY] = { timing_reviewed: true };
  return Object.keys(out).length ? out : null;
}

function tsv1Trial(t) {
  const m = t.metadata || {};
  const conditions = (m.conditions || []).map(d => tsv1Coding({ text: String(d) })).filter(Boolean);
  const interventions = normalizeMetadataInterventions(m)
    .map(iv => ({ type: normalizeInterventionType(iv.type), label: String(iv.label) }))
    .filter(iv => iv.label);
  const ld = m.lifecycle_dates || {};

  const out = {
    id: String(t.trial_id || ""),
    kind: "trial",
    enabled: t.enabled !== false,
    title: String(m.brief_title || ""),
    conditions,
    interventions,
  };
  const identifiers = normalizeIdentifiers(t.identifiers);
  if (identifiers.length) out.identifiers = identifiers;
  if (t.sponsor && typeof t.sponsor === "object") out.sponsor = t.sponsor;
  const lifecycle = {};
  if (ld.start_date) lifecycle.start_date = ld.start_date;
  if (ld.completion_date) lifecycle.completion_date = ld.completion_date;
  if (Object.keys(lifecycle).length) out.lifecycle = lifecycle;

  // Normalized clinical-domain care-path assignment (multi-valued). Persisted
  // so manual edits survive a re-import of a previous export.
  const carePathIds = normalizeCarePathIds(t.care_path_ids);
  if (carePathIds.length) out.care_path_ids = carePathIds;

  out.criteria = (t.criteria || []).map((c, i) => tsv1Criterion(c, i));

  // Trial-level provenance: which edits (AI / manual) the trial carries. Kept
  // in the wire format so a re-import restores the badges and, crucially, lets
  // the resume/merge flow know this trial already holds reviewed manual work.
  const es = normalizeEditState(t.edit_state);
  if (es.ai || es.manual) {
    out.provenance = { ai_processed: es.ai, manually_edited: es.manual };
    if (es.ai_at)     out.provenance.ai_at = es.ai_at;
    if (es.ai_by)     out.provenance.ai_by = es.ai_by;
    if (es.manual_at) out.provenance.edited_at = es.manual_at;
  }
  const foreign = foreignExtensions(t.foreign_extensions);
  if (foreign) out.extensions = foreign;
  return out;
}

function tsv1WorkspaceExtension(workspace) {
  const normalized = normalizeWorkspaceExtension(workspace);
  const out = { version: normalized.version };
  if (normalized.pending_trials.length) {
    out.pending_trials = normalized.pending_trials.map(p => {
      const row = {
        id: p.id,
        title: p.title,
        source_format: p.source_format,
        raw: p.raw,
      };
      if (p.meta) row.meta = p.meta;
      if (typeof p.user_enabled === "boolean") row.user_enabled = p.user_enabled;
      if (p.archived) row.archived = true;
      return row;
    });
  }
  if (normalized.archived_trial_ids.length) out.archived_trial_ids = normalized.archived_trial_ids;
  const siteNames = normalizeSiteNames(state.siteNames);
  if (siteNames.length) out.site_names = siteNames;
  return (out.pending_trials?.length || out.archived_trial_ids?.length || out.site_names) ? out : null;
}

function toV1Envelope(trials, workspace = null) {
  const out = {
    format:         TS_V1.FORMAT,
    format_version: TS_V1.VERSION,
    generated_at:   new Date().toISOString(),
    generator:      TS_V1.GENERATOR,
    routing_profile: tsv1RoutingProfile(),
    care_path_catalog: tsv1CarePathCatalog(),
    trial_count:    trials.length,
    trials:         trials.map(tsv1Trial),
  };
  const workspaceExt = tsv1WorkspaceExtension(workspace);
  const envelopeExt = { ...(foreignExtensions(state.foreignEnvelopeExtensions) || {}) };
  if (workspaceExt) envelopeExt[WORKSPACE_EXT_KEY] = workspaceExt;
  if (Object.keys(envelopeExt).length) out.extensions = envelopeExt;
  return out;
}

// The normalized care-path enum (id, label, aliases) active at export time.
// Round-trips so re-importing restores the buckets and their aliases.
function tsv1CarePathCatalog() {
  return dedupeCarePathEntries([
    ...defaultCarePathEntries(),
    ...(state.carePaths || []).map(normalizeCarePathEntry).filter(Boolean).map(canonicalizeCarePathEntry),
  ]).map(cp => ({
    id: cp.id,
    label: cp.label,
    aliases: cp.aliases,
  }));
}

// Reverse transform: TrialSchema v1 envelope -> internal model. Used when the
// user re-imports a previously exported file.
function fromV1Trial(v) {
  const m = {
    brief_title: v.title || "",
    drugs: (v.interventions || []).filter(i => normalizeInterventionType(i.type) === "drug").map(i => i.label).filter(Boolean),
    interventions: (v.interventions || []).map(i => ({
      type: normalizeInterventionType(i.type),
      label: String(i.label || "").trim(),
    })).filter(i => i.label),
    conditions: (v.conditions || []).map(c => c.display || c.text || c.code || "").filter(Boolean),
    lifecycle_dates: {
      start_date:      v.lifecycle?.start_date || "",
      completion_date: v.lifecycle?.completion_date || "",
    },
  };
  const criteria = (v.criteria || []).map((c, i) => {
    const cat = (c.routing?.primary || []).map(tsv1InternalDocId).map(coerceDocIdToProfile).filter(Boolean)[0] || "other";
    let st = null, evalType = "boolean";
    if (c.constraint?.kind === "comparison") {
      evalType = "quantitative";
      const sysShort = (c.concept?.code?.system || "").split("/").pop();
      st = {
        metric: c.concept?.text || "",
        standard_code: c.concept?.code?.code
          ? (sysShort ? `${tsv1SystemShortName(c.concept.code.system)}:${c.concept.code.code}` : c.concept.code.code)
          : (c.concept?.code?.text || ""),
        operator: c.constraint.operator,
        value: c.constraint.quantity?.value ?? 0,
        unit: c.constraint.quantity?.unit || "",
      };
    } else if (c.constraint?.kind === "range") {
      evalType = "quantitative";
      st = {
        metric: c.concept?.text || "",
        standard_code: "",
        operator: "between",
        value: c.constraint.low?.value ?? 0,
        upper_value: c.constraint.high?.value ?? 0,
        unit: c.constraint.low?.unit || c.constraint.high?.unit || "",
      };
    }
    return {
      criterion_id: c.id || `${c.kind === "exclusion" ? "EXC" : "INC"}-${String(i + 1).padStart(2, "0")}`,
      type: c.kind === "exclusion" ? "exclusion" : "inclusion",
      original_text: c.clarified_text || c.source_text || "",
      original_text_raw: c.clarified_text ? c.source_text : "",
      category: cat,
      priority_level: c.rank || (i + 1),
      status: c.enabled === false ? "inactive" : "active",
      assertion: ["present", "absent", "unknown"].includes(c.assertion) ? c.assertion : "present",
      ...(c.timing !== undefined ? { timing: validateTiming(c.timing) } : {}),
      timing_reviewed: c.extensions?.[WORKSPACE_EXT_KEY]?.timing_reviewed === true,
      ...(foreignExtensions(c.extensions) ? { foreign_extensions: foreignExtensions(c.extensions) } : {}),
      ...(c.provenance && typeof c.provenance === "object" ? { provenance: c.provenance } : {}),
      imported: { concept: c.concept, constraint: c.constraint },
      routing: {
        primary_docs:  (c.routing?.primary  || []).map(tsv1InternalDocId).map(coerceDocIdToProfile).filter(Boolean),
        fallback_docs: (c.routing?.fallback || []).map(tsv1InternalDocId).map(coerceDocIdToProfile).filter(Boolean),
      },
      evaluation_type: evalType,
      structured_target: st,
      guidance: c.guidance || "",
      other_active: cat === "other",
    };
  });
  return sanitizeTrial({
    trial_id: v.id,
    enabled: v.enabled !== false,
    metadata: m,
    care_path_ids: Array.isArray(v.care_path_ids) ? v.care_path_ids : [],
    criteria,
    identifiers: v.identifiers,
    sponsor: v.sponsor,
    foreign_extensions: v.extensions,
    edit_state: v.provenance ? {
      ai: !!v.provenance.ai_processed,
      manual: !!v.provenance.manually_edited,
      ai_at: v.provenance.ai_at || "",
      ai_by: v.provenance.ai_by || "",
      manual_at: v.provenance.edited_at || "",
    } : undefined,
  });
}

function fromV1Envelope(parsed) {
  if (!parsed || parsed.format !== TS_V1.FORMAT) return null;
  const workspace = normalizeWorkspaceExtension(parsed.extensions?.[WORKSPACE_EXT_KEY]);
  state.foreignEnvelopeExtensions = foreignExtensions(parsed.extensions);
  const importedSites = normalizeSiteNames(parsed.extensions?.[WORKSPACE_EXT_KEY]?.site_names || []);
  if (importedSites.length) setSiteNames(importedSites);
  state.archivedTrialIds = workspace.archived_trial_ids.slice();
  state.routingProfile = fromV1RoutingProfile(parsed.routing_profile);
  saveRoutingProfile();
  renderRoutingProfileEditor();
  // Restore the normalized care-path enum so manual assignments resolve and
  // survive editing a previously exported file.
  if (Array.isArray(parsed.care_path_catalog) && parsed.care_path_catalog.length) {
    const byId = Object.fromEntries(state.carePaths.map(c => [c.id, c]));
    parsed.care_path_catalog.map(cp => normalizeCarePathEntry({ ...cp, _normalized: true })).filter(Boolean).map(canonicalizeCarePathEntry).forEach(cp => {
      if (byId[cp.id]) {
        byId[cp.id].label = cp.label || byId[cp.id].label;
        byId[cp.id].aliases = uniqueCarePathAliases([...(byId[cp.id].aliases || []), ...(cp.aliases || [])]);
        byId[cp.id]._normalized = true;
        delete byId[cp.id]._provisional;
      } else {
        byId[cp.id] = cp;
      }
    });
    state.carePaths = Object.values(byId);
  }
  if (ensureDefaultCarePaths() || (Array.isArray(parsed.care_path_catalog) && parsed.care_path_catalog.length)) {
    saveCarePaths();
    renderCarePathsPanel();
  }
  const trials = Array.isArray(parsed.trials) ? parsed.trials.map(fromV1Trial) : [];
  return { trials, workspace };
}

function exportUnified() {
  const out = buildExportEnvelope();
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "trialschema_export.json";
  a.click();
  URL.revokeObjectURL(url);
}

// The TrialSchema v1 export of the current workspace (also used by Assess & test, assess-ui.js).
function buildExportEnvelope() {
  // Merge: start from existing export (preserving any non-matching trials),
  // then override with current results (newly processed + edits).
  const merged = {};
  const priorTrials = state.existingExport
    ? (Array.isArray(state.existingExport) ? state.existingExport : (state.existingExport.trials || []))
    : [];
  for (const t of priorTrials) {
    if (t && t.trial_id) merged[t.trial_id] = t;
  }
  for (const t of state.results) {
    if (t && t.trial_id) merged[t.trial_id] = t;
  }
  const processedIds = new Set(Object.keys(merged));
  const workspace = currentWorkspaceExtension(processedIds);
  return toV1Envelope(Object.values(merged), workspace);
}


/* =========================== 10. WIRE-UP =========================== */

function applyTrialFilters() {
  const search = document.getElementById("searchInput");
  const filter = document.getElementById("filterStatus");
  if (!search || !filter) return;
  const q = search.value.trim().toLowerCase();
  const f = filter.value;
  const showOnlyArchived = f === "archived";
  let anyArchivedVisible = false;
  document.querySelectorAll("#trialsList details, #archivedTrialsList details").forEach(el => {
    const idx = +el.dataset.idx;
    const it = trialItems[idx];
    if (!it) return;
    const text = `${it.preview.id} ${it.preview.title} ${it.preview.meta||""}`.toLowerCase();
    const okQ = !q || text.includes(q);
    const okF = showOnlyArchived ? it.archived : (!f || it.status === f);
    const visible = okQ && okF;
    el.style.display = visible ? "" : "none";
    if (visible && it.archived) anyArchivedVisible = true;
  });
  // Auto-expand the archived section when a search or archived filter reveals matches there.
  const archivedDetails = document.querySelector("#trialsSection > details");
  if (archivedDetails && anyArchivedVisible && (q || showOnlyArchived)) {
    archivedDetails.open = true;
  }
}

function archiveAll() {
  const q = (document.getElementById("searchInput")?.value || "").trim().toLowerCase();
  let changed = false;
  trialItems.forEach(it => {
    if (it.archived) return;
    if (q) {
      const text = `${it.preview.id} ${it.preview.title} ${it.preview.meta||""}`.toLowerCase();
      if (!text.includes(q)) return;
    }
    it.archived = true;
    setArchivedTrialId(trialItemId(it), true);
    changed = true;
  });
  if (changed) { renderTrials(trialItems.slice()); updateStats(trialItems); }
}

function restoreAll() {
  const q = (document.getElementById("searchInput")?.value || "").trim().toLowerCase();
  let changed = false;
  trialItems.forEach(it => {
    if (!it.archived) return;
    if (q) {
      const text = `${it.preview.id} ${it.preview.title} ${it.preview.meta||""}`.toLowerCase();
      if (!text.includes(q)) return;
    }
    it.archived = false;
    setArchivedTrialId(trialItemId(it), false);
    changed = true;
  });
  if (changed) { renderTrials(trialItems.slice()); updateStats(trialItems); }
}

function bindFilters() {
  document.getElementById("searchInput")?.addEventListener("input", applyTrialFilters);
  document.getElementById("filterStatus")?.addEventListener("change", applyTrialFilters);
  document.getElementById("archiveAllBtn")?.addEventListener("click", archiveAll);
  document.getElementById("restoreAllBtn")?.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    restoreAll();
  });
}

document.addEventListener("DOMContentLoaded", () => {
  loadApiKey();
  loadRoutingProfile();
  loadCarePaths();
  bindManualUploads();
  bindFilters();
  bindSourceInfoModal();
  bindCopilotTokenHelpModal();
  loadSiteNames();
  bindRoutingProfileControls();
  bindCarePathControls();
  renderRoutingProfileEditor();
  renderCarePathsPanel();
  updateSourceAuxiliaryUi();

  document.getElementById("saveKeyBtn").addEventListener("click", saveApiKey);
  document.getElementById("testConnBtn")?.addEventListener("click", testConnection);
  document.getElementById("msSignInBtn")?.addEventListener("click", toggleMsSignIn);
  // Copilot token: pasting saves it at once (no Save click); the header counts down to its expiry.
  document.getElementById("apiKeyInput")?.addEventListener("paste", () => {
    if (state.llmProvider === "copilot") setTimeout(saveApiKey, 0);
  });
  setInterval(() => {
    if (state.llmProvider !== "copilot" || msSession()) return;
    const status = document.getElementById("keyStatus");
    if (!status) return;
    const st = copilotTokenStatus();
    status.textContent = st.text;
    status.className = `text-[11px] ${st.cls}`;
    updateApiKeyDependentUi();
  }, 30000);
  document.getElementById("apiKeyInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") saveApiKey();
  });
  document.getElementById("llmProviderSelect")?.addEventListener("change", (e) => {
    setLLMProvider(e.target.value);
  });
  document.getElementById("modelSelect").addEventListener("change", (e) => {
    state.model = e.target.value;
    localStorage.setItem(MODEL_STORAGE, state.model);
  });
  document.querySelectorAll(".tpl-btn").forEach(btn => {
    btn.addEventListener("click", () => downloadTemplate(btn.dataset.tpl));
  });
  document.getElementById("loadDemoBtn").addEventListener("click", loadDemoCorpus);
  document.getElementById("ctgovSourceToggle")?.addEventListener("click", () => {
    const panel = document.getElementById("ctgovSourcePanel");
    const toggle = document.getElementById("ctgovSourceToggle");
    const willShow = panel?.classList.contains("hidden");
    panel?.classList.toggle("hidden", !willShow);
    toggle?.classList.toggle("ring-2", !!willShow);
    toggle?.classList.toggle("ring-cyan-200", !!willShow);
    toggle?.classList.toggle("bg-cyan-50", !!willShow);
    if (willShow) document.getElementById("ctgovNctInput")?.focus();
  });
  document.querySelectorAll("[data-process-mode]").forEach(btn => {
    btn.addEventListener("click", () => {
      state.processMode = btn.dataset.processMode === "all" ? "all" : "single";
      updateProcessButtonLabel();
    });
  });
  updateProcessButtonLabel();
  document.getElementById("processBtn").addEventListener("click", runQueue);
  document.getElementById("stopBtn").addEventListener("click", () => {
    if (!state.running) return;
    state.abort = true;
    const stopBtn = document.getElementById("stopBtn");
    stopBtn.disabled = true;
    stopBtn.textContent = "Stopping…";
    setProgress(100, "Stopping…");
    if (state._abortController) state._abortController.abort();
    if (state._sleepCancel) state._sleepCancel();
  });
  document.getElementById("exportBtn").addEventListener("click", exportUnified);
});

// Load the bundled SIGIR demo corpus so the user can try the pipeline without
// hunting for a sample file. Mimics a manual upload by populating state.newFile.
async function loadDemoCorpus() {
  const url = "ingestion/corpus-sigir-snippet.jsonl";
  const btn = document.getElementById("loadDemoBtn");
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = "Loading sample…";
  setCtgovRunHint("");
  try {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    const file = new File([text], "corpus-sigir-snippet.jsonl", { type: "application/x-ndjson" });
    state.newFile = file;
    document.getElementById("newFileName").textContent = `${file.name} (${formatBytes(file.size)}) · sample`;
    updateSourceAuxiliaryUi();
    await previewAndDetectFormat(file);
    clearPreparedTrials("Sample source ready. Load trial rows to review before processing.");
  } catch (e) {
    setFormatBanner("error", `Could not load sample: ${e.message}. Make sure ingestion/corpus-sigir-snippet.jsonl is served alongside index.html.`);
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

function bindSourceInfoModal() {
  const open  = document.getElementById("sourceInfoBtn");
  const modal = document.getElementById("sourceInfoModal");
  const close = document.getElementById("sourceInfoClose");
  if (!open || !modal) return;
  open.addEventListener("click", () => modal.classList.remove("hidden"));
  close.addEventListener("click", () => modal.classList.add("hidden"));
  modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.add("hidden"); });
}

function bindCopilotTokenHelpModal() {
  const open  = document.getElementById("copilotTokenHelpBtn");
  const modal = document.getElementById("copilotTokenHelpModal");
  const close = document.getElementById("copilotTokenHelpClose");
  if (!open || !modal) return;
  open.addEventListener("click", () => modal.classList.remove("hidden"));
  close?.addEventListener("click", () => modal.classList.add("hidden"));
  modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.add("hidden"); });
}
