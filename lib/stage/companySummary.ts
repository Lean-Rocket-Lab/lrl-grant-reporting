// lib/stage/companySummary.ts — keep a company's score summary in step with its Client Stage Tracking
// records.
//
// The model (agreed with Zach 2026-12-03): scores LIVE on `custom_objects.business_stage` records, one
// per scoring event. The company carries a summary of that history so GHL emails, lists and reports can
// read it straight off the company (and, from a contact, off the contact's associated company):
//
//   *_current            newest value per scale (trl, mrl, crl, msrl + MSRL dimensions, path, label…)
//   *_initial            oldest value per scale (trl, mrl, crl, msrl)
//   *_advancement        current − initial, only when both ends exist
//   date_of_initial_assessment / latest_rescore_date
//
// This replaces `propagateScoring.ts`, which copied ONE record's fields up through the generic sync
// engine (the `company-current-scoring` connection). That could only ever do *_current, and it tied
// scoring to the sync engine we are retiring. Here the summary is recomputed from the whole history
// every time, so it is correct after a create, an update, a staff correction or a deleted record.
//
// Contacts are never written. Initial/advancement were retired 2026-08 when they lived on contacts and
// were kept in sync by hand; they come back here as derived values the code owns.

import type { GhlClient } from '../ghl/client';
import { ghl } from '../ghl/client';
import { getCatalog } from '../ghl/catalogCache';
import { readRecordFields } from '../ghl/records';
import { writeRecordFields } from '../ghl/writeRecord';
import { logChange } from '../audit/log';
import { foldCompanyRecords } from './portfolio';
import { getStageAssociationId, stageRecordIds, STAGE_OBJECT } from './priorAssessment';

export const SUMMARY_ACTOR = 'company-score-summary';

/** A stage record in the raw objects-API shape: `{ id, createdAt?, properties }`. */
export interface RawStageRecord {
  id: string;
  createdAt?: string;
  properties: Record<string, unknown>;
}

/** Company field → value. Every key here is a BARE `business` field key. */
export type ScoreSummary = Record<string, string | number>;

/** Scale on the stage record → its company field stem. */
// The MSRL pillar scores (demand/model/operations) and path stay on the stage record only: Zach
// dropped them from the company on 2026-12-04 as too much to look at.
const CURRENT_SCALES: Array<[string, string]> = [
  ['trl', 'trl'], ['mrl', 'mrl'], ['crl', 'crl'], ['msrl', 'msrl'],
];
/** Scales that also get *_initial and *_advancement on the company. */
const HISTORY_SCALES = ['trl', 'mrl', 'crl', 'msrl'] as const;
/** Text values taken from the newest record that has one: stage field → company field. */
const LATEST_TEXT: Array<[string, string]> = [
  ['msrl_label', 'msrl_label_current'],
  ['msrl_next_milestone', 'msrl_next_milestone_current'],
  ['stage_rationale', 'latest_tech_stage_rationale'],
];

/** Every company field this module may write. The setup script creates the ones that are missing. */
export const SUMMARY_FIELDS: readonly string[] = [
  ...CURRENT_SCALES.map(([, stem]) => `${stem}_current`),
  ...LATEST_TEXT.map(([, key]) => key),
  ...HISTORY_SCALES.map((s) => `${s}_initial`),
  ...HISTORY_SCALES.map((s) => `${s}_advancement`),
  'date_of_initial_assessment',
  'latest_rescore_date',
];

const str = (v: unknown): string | null => {
  const s = v == null ? '' : String(v).trim();
  return s || null;
};
const day = (v: unknown): string | null => {
  const s = str(v);
  return s ? s.slice(0, 10) : null;
};
const sortKey = (r: RawStageRecord) => `${day(r.properties?.rescore_date) ?? ''}|${str(r.createdAt) ?? ''}`;

/**
 * Pure: fold a company's stage records into the company summary. Records may come in any order.
 * Values are resolved PER SCALE (a company that switched from the tech path to MSRL keeps its last
 * TRL/MRL/CRL), using the same fold as the portfolio dashboard so the two can never disagree.
 */
export function computeScoreSummary(records: RawStageRecord[]): ScoreSummary {
  const out: ScoreSummary = {};
  if (records.length === 0) return out;
  // Normalise dates to YYYY-MM-DD first: GHL returns `rescore_date` both as a day and as an ISO
  // timestamp depending on the read path, and mixed shapes would sort wrongly.
  const norm: RawStageRecord[] = records.map((r) => ({
    ...r,
    properties: { ...r.properties, rescore_date: day(r.properties?.rescore_date) ?? undefined },
  }));
  const row = foldCompanyRecords('', '', null, norm);

  for (const [scale, stem] of CURRENT_SCALES) {
    const cur = row.scores[scale as keyof typeof row.scores]?.current;
    if (cur != null) out[`${stem}_current`] = cur;
  }
  for (const scale of HISTORY_SCALES) {
    const { initial, current } = row.scores[scale];
    if (initial != null) out[`${scale}_initial`] = initial;
    if (initial != null && current != null) out[`${scale}_advancement`] = current - initial;
  }

  const sorted = norm.slice().sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  for (const [src, dest] of LATEST_TEXT) {
    for (let i = sorted.length - 1; i >= 0; i--) {
      const v = str(sorted[i].properties?.[src]);
      if (v) { out[dest] = v; break; }
    }
  }

  const dates = sorted.map((r) => day(r.properties?.rescore_date)).filter((d): d is string => !!d);
  if (dates.length) {
    out.date_of_initial_assessment = dates[0];
    out.latest_rescore_date = dates[dates.length - 1];
  }
  return out;
}

/** Loose equality between what GHL stores and what we would write (numbers, option keys vs labels, dates). */
export function sameValue(stored: unknown, next: string | number): boolean {
  if (stored == null || stored === '') return false;
  if (typeof next === 'number') return Number(stored) === next;
  const a = String(stored).trim();
  const b = String(next).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(b)) return a.slice(0, 10) === b.slice(0, 10);
  return a.toLowerCase() === b.toLowerCase();
}

export interface SummaryResult {
  ran: boolean;
  reason?: string;
  companyId: string;
  records?: number;
  /** Company fields that changed (written under apply, would-write under dry-run). */
  changes?: Array<{ field: string; from: unknown; to: unknown }>;
  written?: string[];
  skipped?: Array<{ key: string; reason: string }>;
}

export interface SummaryOptions {
  apply: boolean;
  client?: GhlClient;
  /**
   * The stage record the caller just wrote. GHL's relations/search index lags a create by ~12s, so a
   * brand-new record may not be listed yet; passing it here makes the summary include it regardless.
   * Replaces any listed record with the same id.
   */
  justWritten?: RawStageRecord;
  /** Reuse across a batch run. */
  assocId?: string | null;
}

/** Read every stage record linked to a company, raw. Unreadable records are skipped, not fatal. */
export async function loadCompanyStageRecords(companyId: string, assocId: string, client: GhlClient): Promise<RawStageRecord[]> {
  const ids = await stageRecordIds(companyId, assocId, client);
  const out: RawStageRecord[] = [];
  for (const id of ids) {
    try {
      const data = await client.request<any>({ path: `/objects/${STAGE_OBJECT}/records/${id}` });
      const rec = data.record ?? data;
      if (rec?.properties) out.push({ id, createdAt: rec.createdAt, properties: rec.properties });
    } catch { /* skip unreadable record */ }
  }
  return out;
}

/**
 * Recompute a company's score summary from its stage records and write what changed. Only changed
 * values are written; fields that don't exist on the company yet are reported as skipped so this can
 * ship before the new fields are created in GHL.
 */
export async function updateCompanyScoreSummary(companyId: string, opts: SummaryOptions): Promise<SummaryResult> {
  const client = opts.client ?? ghl();
  const assocId = opts.assocId !== undefined ? opts.assocId : await getStageAssociationId(client);
  if (!assocId) return { ran: false, reason: 'company_business_stage association not found', companyId };

  let records = await loadCompanyStageRecords(companyId, assocId, client);
  if (opts.justWritten) records = [...records.filter((r) => r.id !== opts.justWritten!.id), opts.justWritten];
  if (records.length === 0) return { ran: false, reason: 'no stage records', companyId, records: 0 };

  const summary = computeScoreSummary(records);
  const [company, catalog] = await Promise.all([
    readRecordFields('business', companyId, client),
    getCatalog('business', { client }),
  ]);

  const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
  const skipped: Array<{ key: string; reason: string }> = [];
  const toWrite: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(summary)) {
    if (!catalog.byKey[`business.${field}`]) { skipped.push({ key: field, reason: 'field not in GHL yet' }); continue; }
    const from = company.get(field);
    if (sameValue(from, value)) continue;
    changes.push({ field, from: from ?? null, to: value });
    toWrite[`business.${field}`] = value;
  }

  const name = String(company.get('name') ?? companyId);
  if (!opts.apply || changes.length === 0) {
    return { ran: true, companyId, records: records.length, changes, written: [], skipped };
  }

  const res = await writeRecordFields('business', companyId, toWrite, catalog, client);
  const written = res.written.map((k) => k.replace(/^business\./, ''));
  skipped.push(...res.skipped.map((s) => ({ key: s.key.replace(/^business\./, ''), reason: s.reason })));
  await logChange({
    objectType: 'business', recordId: companyId, recordLabel: name, actorKind: 'scorer', actorName: SUMMARY_ACTOR,
    action: 'update', changes: changes.filter((c) => written.includes(c.field)), applied: true,
  }).catch(() => {});
  return { ran: true, companyId, records: records.length, changes, written, skipped };
}
