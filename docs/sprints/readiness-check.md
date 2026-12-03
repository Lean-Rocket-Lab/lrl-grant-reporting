# Readiness Check — client rescoring form on the website (built 2026-12-03, NOT deployed)

**Decision (Zach, 2026-12-03):** clients update their scoring answers on a website page that writes
straight to the COMPANY. The company is the truth; the ops app keeps contacts matching it. The intake
survey and the GHL "Client Stage Re-Scoring" form are unchanged and keep using the contact route.

## Flow
1. Client opens `leanrocketlab.org/readiness-check#c={contactId}&b={companyId}` (ids in the fragment).
   The website (repo `lrl-website`, `src/lib/readiness-check.server.ts`) accepts the pair only when
   `contact.businessId === companyId`, and shows the company's current answers pre-selected.
2. Save: the website diffs against the company, writes only changed fields to
   `PUT /objects/business/records/{id}` (single choice = label, multiple choice = `{add,remove}` keys,
   number = number), reads the record back, then POSTs `/api/company-changed`.
3. `/api/company-changed` (this repo, self-enforcing receiver, `x-webhook-secret` =
   `COMPANY_CHANGED_WEBHOOK_SECRET`) → `lib/sync/companyChanged.ts`:
   - logs the client's edits to `change_log` (actor `readiness-check:contact:<id>`),
   - **rescores first** (`runStageScoreTrigger`), which records the input fingerprint,
   - **then** runs `company-to-contacts` for that one company. The contact writes fire Contact
     Changed webhooks; those find the company equal and the fingerprint unchanged, so no second AI call.

## Why the down-push exists
`contact-to-company` copies differing fields up on any contact change, so a contact holding old
answers would undo the client's save before the nightly reconcile. Every scoring answer that syncs up
also has a down row (checked 2026-12-03). `msrl_owner_path`, `msrl_owner_goals`,
`financial_statements_access`, `physical_footprint` have no rows either way — company-only, safe.

## To go live
- Vercel (ops app): set `COMPANY_CHANGED_WEBHOOK_SECRET`.
- AI Studio (website): set `COMPANY_CHANGED_WEBHOOK_SECRET` (same value) and `LRL_OPS_URL`
  (ops app origin). Without them a save still lands on the company but is not rescored until a
  contact changes; the page tells the client their coach will rescore.
- Website `GHL_ACCESS_TOKEN` needs custom-object record WRITE. Read is confirmed; write is untested.
- Not yet tested: a real save end to end. Do it on a test company first.

## Verified 2026-12-03
- Receiver dry-run on Veriti Intelligence: 2 contacts, 46 fields unchanged, scorer skipped (inputs unchanged).
- Page loads Veriti with all answers pre-selected (local dev, read only).
- Scorer preview with `paying_customers` 1-5 → 6-25: TRL 7 / MRL 1 / CRL 3, no change (selling stage
  "LOIs or design partners, no paid usage" outranks the customer count).

## Live test, 2026-12-03 (test company, since deleted)

Saved from leanrocketlab.org/readiness-check on a service-path test company:

- 15 answers landed on the company with the right keys, numbers and multi-select values.
- Change log has the client edit (`readiness-check:contact:<id>`, trigger `webhook:company-changed`).
- `company-to-contacts` brought the contact up to date about a minute later.
- **The rescore produced nothing at first** ("scorer returned no result"). Cause: `scoreCompany` capped
  output at 5000 tokens, and Sonnet 5's thinking counts against that cap. The service-path input used
  11,774 tokens, so the model ran out before writing any JSON. Default raised to 20000 and
  `classifyJson` now warns when a call stops on `max_tokens`. With the fix, run locally against live:
  stage record created (MSRL 1-G, D1/M3/O3), rationale written to the company and pushed to the contact.
- **Not deployed until this fix is pushed.** Until then service-path rescores can silently drop.

Still open: `msrl` / `msrl_label` on the stage record have no mapping to `msrl_current` /
`msrl_label_current` on the company, so a service-path client sees no score at the top of the page.
