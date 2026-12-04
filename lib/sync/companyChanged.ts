// lib/sync/companyChanged.ts — a COMPANY's scoring answers were edited directly (not via a contact).
//
// The website's Readiness Check page writes a client's updated answers straight onto the company
// record, then calls /api/company-changed. Nothing else would notice that write: the scorer and the
// syncs are all triggered by CONTACT changes. So this does the two things a contact-driven change
// gets for free:
//
//   0. Run the company enrichers (county, geo zone, NAICS, LARA); see lib/enrichment/onCompanyChange.
//   1. Rescore the company (new/updated Client Stage Tracking record + *_current on the company).
//   2. Push the company's state DOWN to its contacts right away, instead of waiting for the nightly
//      company-to-contacts reconcile.
//
// WHY STEP 2 IS NOT OPTIONAL. `contact-to-company` copies every differing mapped field UP whenever a
// contact changes. A contact still holding the old answers would therefore overwrite the client's
// save if anything on that contact changed before the nightly reconcile ran. Every scoring answer
// that syncs up also has a `company-to-contacts` row (checked 2026-12-03), so running that one
// connection for this one company closes the window.
//
// ORDER MATTERS: score first, push down second. The down-push changes contacts, each of which fires
// the Contact Changed webhook -> /api/sync/up -> runStageScoreTrigger. Scoring first records the
// input fingerprint, so those follow-up deliveries find "inputs unchanged" and make no AI call.

import type { GhlClient } from '../ghl/client';
import { ghl } from '../ghl/client';
import { syncConnection, type ApplyResult } from './apply';
import { COMPANY_TO_CONTACTS_SLUG, loadPushConnection } from './orchestrate';
import { runStageScoreTrigger, type StageTriggerResult } from '../stage/trigger';
import { enrichCompanyOnChange, type CompanyEnrichSummary } from '../enrichment/onCompanyChange';

export interface CompanyChangedResult {
  companyId: string;
  /** County, geo zone, NAICS, LARA. Before 2026-12-04 these only ran from the contact sync, so an
   *  intake or Readiness Check save left a new company without them. */
  enrich: CompanyEnrichSummary | null;
  stageScore: StageTriggerResult | { error: string };
  down: { contacts: number; contactsChanged: number; fieldsWritten: number; blocked: number } | { error: string };
}

export async function applyCompanyChange(
  companyId: string,
  opts: { apply: boolean; client?: GhlClient },
): Promise<CompanyChangedResult> {
  const client = opts.client ?? ghl();

  // Enrich first: cheap, and it fills fields (county, NAICS) before anything reads the company.
  let enrich: CompanyChangedResult['enrich'];
  try {
    enrich = await enrichCompanyOnChange(companyId, { apply: opts.apply, client });
  } catch (e: any) {
    enrich = { error: e?.message ?? 'enrichment failed' };
  }

  let stageScore: CompanyChangedResult['stageScore'];
  try {
    stageScore = await runStageScoreTrigger(companyId, { apply: opts.apply, client });
  } catch (e: any) {
    stageScore = { error: e?.message ?? 'stage scoring failed' };
  }

  let down: CompanyChangedResult['down'];
  try {
    const co2c = await loadPushConnection(COMPANY_TO_CONTACTS_SLUG);
    if (!co2c) throw new Error(`${COMPANY_TO_CONTACTS_SLUG} connection is not configured`);
    const res: ApplyResult = await syncConnection(co2c, companyId, { apply: opts.apply }, undefined, client);
    const count = (f: ApplyResult['forward'][number]) => (opts.apply ? f.written.length : f.changes.length);
    down = {
      contacts: res.counterpartCount,
      contactsChanged: res.forward.filter((f) => count(f) > 0).length,
      fieldsWritten: res.forward.reduce((n, f) => n + count(f), 0),
      blocked: res.forward.filter((f) => f.blocked).length,
    };
  } catch (e: any) {
    down = { error: e?.message ?? 'down-push failed' };
  }

  return { companyId, enrich, stageScore, down };
}
