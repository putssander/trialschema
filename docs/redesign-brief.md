# Brief: redesign the TrialSchema app around a guided, schema-faithful flow

You are asked to think through a redesign before anyone builds it. Read the context, check the schema and the code,
then answer the questions at the end with a concrete design. Do not write code yet.

## 1. The two systems

**TrialSchema** (this repository, live at sanderputs.com/trialschema) is a static browser app with no backend. Trial
officers use it to turn the eligibility criteria of their hospital's trials into explicit, agent-ready criteria, and
export one JSON file (format: `docs/schemas/trialschema.v1.schema.json`). It is the only place criteria are edited.
The AI used inside it is the officer's own: an OpenAI key or Microsoft 365 Copilot (token or sign-in), kept in
localStorage. Without a key, each trial offers "copy prompt / paste JSON" for any AI tool.

**MaasTrials** (separate repository) reads that export and matches patients to trials with a small local model
(~12B) on hospital hardware; trial officers only see its PDF report. It never edits criteria. It computes some
arithmetic in code when a criterion is written in a recognised form (EQD2/BED with alpha/beta and a limit in Gy;
"the number of … must be at most N"; time windows in the `timing` field).

**Sources of trials:**
- the hospital's trial system: an export as a spreadsheet or JSON (generic; do not name a vendor);
- online registries: ClinicalTrials.gov (read verbatim in the browser), the Dutch register and EU CTIS (via Copilot
  web search, "to be checked"), and protocol publications.

## 2. What the user wants

Their words, condensed:
- "Really more simplified, not all in your face; guide the user more. More help, fewer options at once, more overview."
- Flow: first load a trial file or the example → an overview of the trials → click a trial → its criteria as a
  list (as in the raw source, but visualised as a list) → click a criterion → its details, including where to look
  in the patient record (visit order: default or specific to this criterion).
- Per criterion a status such as raw / synced / edited, and a **History** button that shows the effect of each change
  on the synthetic tests.
- Show that a trial was synced with an online source, with a link for more information.
- There are settings at three levels (general, per trial, per criterion); "we have to think how to solve" that.
- "Before changing these things, first think if this is really OK and fits the schema."

## 3. Current state

Read `index.html`, `app.js` (~6,000 lines, all logic), `assess.js`/`assess-ui.js` (Assess & test), and `README.md`.

- **The live page shows everything at once:**
  - in the header, provider, key field, Save, Test, status, account and minutes left, token help and model;
  - in the left column, upload, reuse previous export, example, registries, templates, and processing mode (one by
    one / batch) with "Load Trial Rows";
  - in the right column, setup (document types and visit order, care paths), six counters, the trial worklist
    (expandable rows with a large editor), and the Assess & test and export buttons.
- **Already built (uncommitted, local):** a first restructure.
  - A stepper: Load trials → Review → Test & improve → Export.
  - The AI connection behind a header chip that opens a dialog.
  - Document types and care paths behind a settings gear.
  - Step 1 reduced to one card. This is in `index.html` plus a new `guide.js`; all element ids `app.js` uses are kept.
  Treat it as a draft you may keep or replace.
- **Assess & test** (committed): a four-step wizard.
  - Choose risky criteria → generate synthetic tests with the frontier model → results → proposed fixes.
  - Each test run and each accepted change is recorded per criterion in `extensions["org.trialschema.history"]`,
    with the effect of the latest change (wrong before → after); a markdown change log can be downloaded.
- **Re-uploading a newer file:**
  - Trials whose id matches an earlier export are reused as they were (`classifyRows`); only source fields such as
    dates are refreshed.
  - Nothing detects that the criteria text in the new file differs from what was reviewed.

## 4. Schema facts that constrain the design

Check these in `docs/schemas/trialschema.v1.schema.json`:
- **Export level.**
  - `routing_profile`: the document types, `default_scan_set` and `default_visit_order`.
  - `care_path_catalog`.
  - `trials`.
  - `extensions`.
- **Trial.**
  - Required: `id`, `kind`, `enabled`, `criteria`.
  - Optional: `title`, `identifiers` (registry ids), `sponsor`, `conditions`, `interventions`, `lifecycle`,
    `care_path_ids`, `provenance` (`ai_processed`, `manually_edited`, `ai_at`, `ai_by`, `edited_at`), `extensions`.
  - Registry provenance lives in `extensions["org.trialschema.source"]`: `source`, `source_id`, `source_url`,
    `retrieved_at`, `retrieved_by`, `verified`, `status`, `own_site`, `sites_nl`, `protocol_publications`, `notes`.
- **Criterion.**
  - Required: `id`, `kind`, `enabled`, `rank`, `source_text`, `concept`, `assertion`, `constraint`, `routing`.
  - Optional: `clarified_text`, `timing`, `guidance`, `provenance`, `extensions`.
  - `source_text` is verbatim and immutable after extraction.
  - `provenance` allows only `extracted_at`, `extracted_by`, `clarified_at` and `clarified_by` (no extra fields).
- **Routing.** `routing.primary` / `routing.fallback` are lists of document types. Empty means "no criterion-specific
  preference: use the default scan set in the default visit order". The visit order itself exists only at export level.
- **Extensions** are namespaced and open: the place for anything the schema lacks.

**Gaps already found:**
- There is no per-criterion record of a sync with the hospital file or a registry.
- There is no change detection on re-upload.
- Per-criterion "edited by a person" can only be expressed through `provenance.clarified_by`/`clarified_at` or the
  history extension.
- **Boundaries and minimum intervals** (measured 3 Dec, synthetic tests on Gemma 4 12B): the remaining errors are
  dates exactly at a time boundary.
  - `lookback` cannot say whether the boundary counts ("less than 3 weeks" vs "within 3 weeks"), so MaasTrials must
    leave such dates to the model. It got them wrong: 21 days was called "less than 3 weeks", and 61 days "within
    60 days".
  - A minimum elapsed time ("no evidence of disease for at least 5 years") cannot be expressed at all, since the
    schema says not to encode washouts as a lookback. 4 years 364 days was called "more than 5 years".
  - Consider an optional boundary flag on `lookback` and a minimum-interval construct, as an extension first or in
    schema v1.2.

## 5. Constraints

- **Convention over configuration:** end users configure nothing that a default or the site profile can decide;
  every setting needs a reason.
- **Data stays in the browser:** no backend, no patient data, no telemetry.
- **Language:** the UI is in English; Dutch appears only in data.
- **Editing:** criteria are edited only in TrialSchema. A newer source must never silently overwrite a person's edits.
- **Implementation:** plain HTML, Tailwind from the CDN, vanilla JS, `node --test` tests (`tests/*.test.mjs`). Prefer
  small increments that keep `app.js` working over a rewrite.
- **Users:** the main users are trial officers, not developers. Site administrators set site-wide things once.

## 6. Questions to answer

1. **Settings at three levels.** Which settings belong where?
   - General: per site or per browser, for example the AI connection, document types and visit order, care paths and
     own-site names.
   - Per trial: for example active, care paths, registry links, archived.
   - Per criterion: for example text, where to look, time frame, guidance, active, rank and the advanced fields.
   Where does each live in the UI, and who sets it? What should disappear entirely?
2. **Statuses and sync.** What should a trial and a criterion show about where their content came from and its
   state? Cover not structured / structured by AI / edited by a person / source changed since review / checked
   against an online registry (with a link and date). For each status: is it stored (in which schema field or
   extension key, with a proposed shape) or computed on load? Do we need a new extension, for example a per-trial or
   per-criterion sync record with the source and a hash of the text it was reviewed against?
3. **Re-upload and merge.** How do we detect that the hospital file or a registry changed a reviewed trial or
   criterion? How do we show it and let the officer accept or keep their version, never losing edits? Note that the
   source arrives as text blocks per trial, not per criterion.
4. **Screens.** Give each screen: start, trials overview, trial page, criterion panel, Test & improve, export, and
   settings. For each: its purpose, what is visible by default, what is folded away, the one-line help text, the
   summary or overview it shows, and the single suggested next action. Include empty, loading and error states, and
   the no-AI-key path.
5. **History.** How does the History view present changes and their measured effect on the synthetic tests
   simply? (Data: `org.trialschema.history` entries of type "test" and "change", see `assess.js`.) Where do Assess
   & test results surface on the trial and criterion views?
6. **Schema fit.** List every place the design needs something the schema does not have, and propose the minimal
   extension (key, shape, example). Say whether any of it should become a core schema field in a later version.
7. **Build order.** Give increments that each leave the app working and testable, and say what to test for each.
8. **Risks and open questions** for the user, kept short.

Answer concretely: field names, labels, help texts and an ASCII sketch per screen. Keep the officer's view simple; put
technical detail where an administrator or developer will look for it.
