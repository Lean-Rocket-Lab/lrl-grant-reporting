// lib/stage/trigger.ts — real-time dispatch for the Client Stage scorer.
//
// The scorer is company-scoped but the triggering event is a CONTACT change: a contact edits an
// intake field → the up-sync pushes it to the company → THIS runs and (re)scores the company,
// upserting today's stage record. Wired into /api/sync/up.ts alongside the field enrichers.
//
// Unlike the field enrichers it is NOT an Enricher (it creates/updates a record, not company fields),
// so it can't live in defaultEnrichers. It still participates in the enricher UI + config system via
// STAGE_SCORER_META + a DEFAULT_ENRICHER_CONFIGS entry, so it shows on /enrichment and is toggleable.
//
// Cost guard: a scoring run is one Sonnet call, so we only fire when a field that actually feeds the
// score changed on the company (SCORE_TRIGGER_KEYS) — not on every unrelated contact edit.

import type { GhlClient } from '../ghl/client';
import { ghl } from '../ghl/client';
import type { CustomFieldCatalog } from '../ghl/types';
import { getCatalog } from '../ghl/catalogCache';
import { readRecordFields } from '../ghl/records';
import { resolveEnricherConfig } from '../enrichment/configStore';
import { evaluateGate } from '../enrichment/gate';
import { routePath, scoreCompany } from './scoreCompany';
import { buildInputBlob, labelResolvingAccessor, PATH_DIMENSIONS, SCORING_INPUT_KEYS } from './companyInputs';
import { getCompanyStageContext, getStageAssociationId, STAGE_OBJECT } from './priorAssessment';
import { createStageRecord, updateStageRecord } from './writeStageRecord';
import { claimStageDay, publishStageDay, abandonStageDay, todayStageRecordId } from './stageDayClaim';
import { updateCompanyScoreSummary, type SummaryResult } from './companySummary';
import { fingerprint, getEnricherState, setEnricherState } from '../enrichment/stateStore';
import { logChange } from '../audit/log';
import type { ChangeLogFieldChange } from '../audit/types';

/** Registry meta for the enricher UI (the scorer isn't an Enricher object, so this is its stand-in). */
export const STAGE_SCORER_NAME = 'client-stage-scorer';
export const STAGE_SCORER_META = {
  name: STAGE_SCORER_NAME,
  description:
    'Score a company on TRL/MRL/CRL and/or MSRL (routed by business model) with one Claude call, ' +
    'appending a Client Stage Tracking record per scoring event. Runs when a scoring input changes.',
  produces: ['trl', 'mrl', 'crl', 'msrl', 'msrl_demand', 'msrl_model', 'msrl_operations', 'msrl_path', 'msrl_lens', 'msrl_open_flags', 'msrl_label', 'msrl_next_milestone', 'stage_rationale'],
  target: 'company' as const,
  sourceObject: 'business',
  gateWired: true,
};

/** Bare company keys that feed the score — a change to any of these (re)triggers scoring. */
export const SCORE_TRIGGER_KEYS: Set<string> = new Set(
  ['business.business_model', ...SCORING_INPUT_KEYS].map((k) => (k.includes('.') ? k.split('.').slice(1).join('.') : k)),
);

/** True when any changed (bare) company field feeds the score. */
export function scoringInputChanged(changedBareKeys: string[]): boolean {
  return changedBareKeys.some((k) => SCORE_TRIGGER_KEYS.has(k));
}

export interface StageTriggerResult {
  ran: boolean;
  /** Why it didn't run / what happened. */
  reason?: string;
  path?: string;
  action?: 'created' | 'updated' | 'would-create' | 'would-update';
  recordId?: string;
  scores?: { trl?: number; mrl?: number; crl?: number; msrl?: number; msrlLabel?: string };
  /** Result of pushing the new scores up to the company's *_current fields (apply path only). */
  /** The company score summary written after the stage record (current/initial/advancement). */
  summary?: SummaryResult | { error: string };
}

export interface StageTriggerOptions {
  apply: boolean;
  client?: GhlClient;
  /** Reuse the business catalog if the caller already loaded it. */
  businessCatalog?: CustomFieldCatalog;
  today?: string; // YYYY-MM-DD (default now)
  /** Bypass the input-fingerprint gate and (re)score regardless (manual/preview/backfill). */
  force?: boolean;
}

/**
 * Score one company and upsert its stage record for today. Safe to call on EVERY webhook: it gates on
 * the record's STATE, not the app's up-sync diff. It (re)scores when the company has never been scored
 * (create) or when a scoring input changed since the last score (input fingerprint differs), and skips
 * — with no Claude call — when the inputs are unchanged. Honors the enricher's enabled/gate config.
 * Never throws to the caller's critical path — returns a structured result the webhook can log.
 */
export async function runStageScoreTrigger(companyId: string, opts: StageTriggerOptions): Promise<StageTriggerResult> {
  const client = opts.client ?? ghl();

  // Config: enabled + optional gate (evaluated against the company's fields).
  const config = await resolveEnricherConfig(STAGE_SCORER_NAME, 'business');
  if (config.enabled === false) return { ran: false, reason: 'disabled' };

  const businessCatalog = opts.businessCatalog ?? (await getCatalog('business', { client }));
  const rf = await readRecordFields('business', companyId, client);
  const field = labelResolvingAccessor(rf.get, businessCatalog);

  const gate = evaluateGate((k) => field(k), config);
  if (!gate.run) return { ran: false, reason: gate.reason ?? 'gated out' };

  const path = routePath(field('business.business_model'));
  if (!path) return { ran: false, reason: 'no business model — cannot route' };

  // Nothing to score from → skip (don't create an empty record).
  const blob = buildInputBlob(field, PATH_DIMENSIONS[path]);
  if (!blob.trim()) return { ran: false, reason: 'no scoring inputs populated' };

  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const assocId = await getStageAssociationId(client);
  const ctx = await getCompanyStageContext(companyId, today, { client, assocId });

  // Fingerprint gate: (re)score on create (never scored) or when the inputs changed; skip an
  // unchanged re-fire with NO Claude call. State-based, so it's correct even when GHL native sync
  // populated the company (an empty app diff would otherwise have hidden the change).
  const inputHash = fingerprint(blob);
  // ⚠️ `ctx.todayRecordId` comes from the GHL records SEARCH, which is ~12s behind a create, so it
  // cannot answer "have we scored today?" during exactly the window that matters. Ask Postgres too:
  // the (company, day) claim is written when the record is created and is immediately consistent.
  //
  // Without this the gate was BYPASSED on every delivery inside the lag window. Measured on Aiden
  // Brunin's intake 2026-09-09: four AI calls in 21 seconds, MRL flip-flopping 7 → 6 → 7 → 7 and
  // Churchill 3 → 3 → 2 → 2, leaving the record, the company and the client's email each holding a
  // different score. The claim already prevented duplicate RECORDS; it ran after the AI call, so it
  // never prevented duplicate SCORING.
  const claimedToday = await todayStageRecordId(companyId, today);
  const hasRecord = Boolean(ctx.todayRecordId) || Boolean(claimedToday) || ctx.prior?.source === 'record';
  if (!opts.force && hasRecord) {
    const state = await getEnricherState(companyId);
    if (state?.scoreInputHash === inputHash) return { ran: false, reason: 'inputs unchanged since last score' };
  }

  const score = await scoreCompany({ field, path, prior: ctx.prior });
  if (!score) return { ran: false, reason: 'scorer returned no result' };

  const scores = { trl: score.trl, mrl: score.mrl, crl: score.crl, msrl: score.msrl, msrlLabel: score.msrlLabel };
  const nameRf = rf.get('business.name') ?? rf.get('name');
  const name = (nameRf ? String(nameRf) : '') || companyId;
  const willOverwrite = Boolean(ctx.todayRecordId);

  if (!opts.apply) {
    return { ran: true, path, action: willOverwrite ? 'would-update' : 'would-create', recordId: ctx.todayRecordId ?? undefined, scores };
  }
  if (!assocId && !ctx.todayRecordId) return { ran: false, reason: 'company_business_stage association not found' };

  // Change-log entry: the scored fields + the combined rationale (the "why").
  const logFields: ChangeLogFieldChange[] = [];
  if (score.trl != null) logFields.push({ field: 'trl', to: score.trl });
  if (score.mrl != null) logFields.push({ field: 'mrl', to: score.mrl });
  if (score.crl != null) logFields.push({ field: 'crl', to: score.crl });
  if (score.msrl != null) {
    logFields.push({ field: 'msrl', to: score.msrl });
    logFields.push({ field: 'msrl_demand', to: score.msrlDemand });
    logFields.push({ field: 'msrl_model', to: score.msrlModel });
    logFields.push({ field: 'msrl_operations', to: score.msrlOperations });
    logFields.push({ field: 'msrl_path', to: score.msrlPath });
    if (score.msrlCappedBy) logFields.push({ field: 'msrl_capped_by', to: score.msrlCappedBy });
  }
  const rationale = [score.techRationale, score.serviceRationale].filter(Boolean).join('\n\n---\n\n');
  const logScore = (recordId: string, action: 'create' | 'update') =>
    logChange({ objectType: STAGE_OBJECT, recordId, recordLabel: name, actorKind: 'scorer', actorName: STAGE_SCORER_NAME, action, changes: logFields, method: 'ai', rationale, applied: true });

  // Recompute the company's score summary (*_current, *_initial, *_advancement, dates) from its whole
  // stage history. Best-effort: a summary failure must never fail the score write. Contacts are never
  // written; GHL reads scores off the contact's associated company. `justWritten` covers the ~12s
  // relation-index lag on a brand-new record.
  const summarize = async (recordId: string, properties: Record<string, unknown>): Promise<SummaryResult | { error: string }> => {
    try {
      return await updateCompanyScoreSummary(companyId, {
        apply: true, client, assocId,
        justWritten: { id: recordId, createdAt: new Date().toISOString(), properties },
      });
    } catch (e: any) {
      return { error: e?.message ?? 'company score summary failed' };
    }
  };

  const propsInput = { score, name, rescoreDate: today };

  // ── ONE RECORD PER COMPANY PER DAY, enforced in Postgres ─────────────────────────────────────────
  // `ctx.todayRecordId` comes from the GHL records SEARCH, which lags a create by ~12s. This webhook
  // fires on every company/contact change, so a burst of edits to one company delivered several
  // scoring events inside that window and each one read `null` and created — 8 company+day pairs
  // ended up with duplicates between 08-11 and 08-27. The claim closes the window; see stageDayClaim.
  const claim = await claimStageDay(companyId, today, ctx.todayRecordId);
  if (claim.action === 'update' && claim.recordId) {
    const upd = await updateStageRecord(claim.recordId, propsInput, { catalog: await getCatalog(STAGE_OBJECT, { client }), client });
    await setEnricherState(companyId, { scoreInputHash: inputHash });
    await logScore(claim.recordId, 'update');
    const summary = await summarize(claim.recordId, upd.properties);
    return { ran: true, path, action: 'updated', recordId: claim.recordId, scores, summary };
  }
  if (!assocId) return { ran: false, reason: 'company_business_stage association not found' };
  let res: { recordId: string; properties: Record<string, unknown> };
  try {
    res = await createStageRecord(propsInput, { catalog: await getCatalog(STAGE_OBJECT, { client }), assocId, companyId, client });
  } catch (e) {
    // Hand the claim back, or this company's day stays claimed by a create that never happened and
    // every later delivery waits out the window before taking it over anyway.
    await abandonStageDay(companyId, today).catch(() => {});
    throw e;
  }
  await publishStageDay(companyId, today, res.recordId).catch(() => {});
  await setEnricherState(companyId, { scoreInputHash: inputHash });
  await logScore(res.recordId, 'create');
  const summary = await summarize(res.recordId, res.properties);
  return { ran: true, path, action: 'created', recordId: res.recordId, scores, summary };
}
