# Plan: TrialSchema as the place to make trials agent-ready and tested

Status 2026-12-02: proposal. Context and evidence: MaasTrials `docs/25` (knowledge base), `docs/26` (prior art),
`docs/27` (roadmap), `docs/28` (flow with the fewest steps). Product statement: **TrialSchema turns any trial list into
agent-ready, tested eligibility criteria.** Trial management (enrolment, visits, finance) stays in the site's own
trial system.

## What the app already does well

Format detection on import, registry lookup by id or name (status, dates, sites, protocol papers), own-site check,
active/inactive, matching window, care paths with aliases, routing profile and matrix, timing suggestions, guidance
history, reuse on re-import, lossless round trip of extensions, review document and criteria checks (command line).

## Changes, in priority order

| # | change | why |
|---|---|---|
| **1** | **Field ownership.** Imported facts (recruitment status, open/close dates, participating sites) shown with their source and updated on re-import; not editable by hand (dates are editable today, `app.js` `lifecycle_dates`). The *active* switch stays the officer's matching decision. | a re-import never conflicts with an edit; no second trial-management system |
| **2** | **Worklist "needs you"** as the default view: ✓ ready · ● review (riskiest first, with the reason) · ! changed since the last import · ✕ a test failed. | people only look where needed |
| **3** | **Question category per criterion** (rules as in MaasTrials `tools/criteria_risk.py`, refined by the LLM), shown as a chip with a risk level. | the category predicts the errors (all 12B errors fell in 7 of 14 categories) |
| **4** | **Assess** (frontier LLM, criterion text only): failure modes, proposed clarified text and guidance, synthetic tests per failure mode; accept or edit per item. Guidance examples must differ from the tests. | be ahead of the errors; on 44 targeted tests, wording and a timing field fixed 7 of 13 12B errors (1 new error) |
| **5** | **Flag what wording cannot fix**: arithmetic (date differences, doses such as EQD2, counts, years since) and conditional windows → "needs a rule in MaasTrials", or a structured field (timing window) where one exists. | 12B computes numbers right and compares them wrong; a timing field fixed its case fully |
| **6** | **Risk record and tests stored with the trial** (criterion extension + test files in the workspace). | travels with the definitions; survives round trips |
| **7** | **Paste anything; discover by site name.** Registry ids extracted from any text, other columns mapped by the LLM; list every trial that names the site in the registries. | sites store trial lists everywhere |
| **8** | **Connect to GitHub; Publish** to the site repository (`published/`), generating the review document and validating on publish. Replaces export + upload. | one step instead of three; history for free |
| **9** | **Results back**: test results per model and reviewer flag rates per criterion (text-free, written by MaasTrials) shown next to each criterion; for a failed test the officer picks *model wrong* or *test wrong*. | the officer sees the effect of a change |
| **10** | **Shared catalog**: matched by registry id, *Use* (one click), update with a per-criterion difference, *Share improvement* (pull request). | other sites reuse tested criteria |

## Simplifications along the way

- One screen per step: import → worklist → publish; settings only where no default can work.
- The command-line checks (`tools/check-criteria.mjs`, `tools/review-docx.mjs`) run on Publish instead of by hand.
- Copy-paste mode stays for users without an API key or Copilot.
