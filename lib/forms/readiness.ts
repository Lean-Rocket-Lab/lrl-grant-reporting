// lib/forms/readiness.ts — a client's Readiness Check on leanrocketlab.org/readiness-check.
//
// The client opens a personal link (contact id + company id) and reviews the scoring answers on
// file for their company. Before this module the website read and wrote the company in GHL itself
// and then called /api/company-changed. Now the website calls /api/forms/readiness and this is the
// only thing that writes, the same as intake:
//
//   read  check the pair (the contact's primary company must be that company; the GHL token only
//         reaches this location) and
//         return the company's answers and current scores
//   save  check the pair again, validate every answer against the live catalog, write ONLY what
//         changed onto the company, record it in the change log, then rescore (applyCompanyChange)
//
// A blank never replaces an answer: clearing a scoring input is not something this page does.

import type { GhlClient } from '../ghl/client';
import { ghl } from '../ghl/client';
import { getCatalog } from '../ghl/catalogCache';
import { getContact } from '../ghl/contacts';
import { readRecordFields, type RecordFields } from '../ghl/records';
import { writeRecordFields } from '../ghl/writeRecord';
import { logChange } from '../audit/log';
import { applyCompanyChange, type CompanyChangedResult } from '../sync/companyChanged';
import { validateCompanyAnswers, type FieldError } from './intake';

export const READINESS_ACTOR = 'readiness-check';

/** The company fields the Readiness Check asks about (src/lib/readiness-fields.ts on the website). */
export const READINESS_COMPANY_FIELDS: ReadonlySet<string> = new Set([
  'description', 'where_are_you_today', 'business_model', 'annual_revenue', 'paying_customers',
  'fte_current', 'fte_hiring_next_12mo',
  // tech path
  'tech_product_state', 'patents', 'independent_validation_company', 'mfg_method', 'mfg_partner_status',
  'selling_stage', 'product_market_fit',
  // service path
  'msrl_owner_path', 'msrl_owner_goals', 'owner_involvement', 'management_team', 'cash_flow_today',
  'financial_statements_access', 'physical_footprint', 'locations_sites',
]);

const SCORE_FIELDS = ['trl_current', 'mrl_current', 'crl_current', 'msrl_current'] as const;

const str = (v: unknown) => (v == null ? '' : String(v).trim());

export interface ReadinessCompany {
  /** The company the answers belong to: the contact's primary company. */
  companyId: string;
  companyName: string;
  firstName: string;
  /** Stored values for READINESS_COMPANY_FIELDS: option key(s), numbers, text. Missing = unanswered. */
  answers: Record<string, unknown>;
  scores: { trl: string; mrl: string; crl: string; msrl: string };
  /** The latest scoring rationale (written for the client), shown on the intake welcome page. */
  rationale: string;
}

/**
 * The contact's primary company. With `companyId` (the older two-id link) it must be that company;
 * without it (a `#c={{contact.id}}` link from a GHL email) the company is taken from the contact.
 */
export async function loadLinked(
  contactId: string,
  companyId: string | null | undefined,
  client: GhlClient,
): Promise<{ firstName: string; companyId: string; record: RecordFields } | null> {
  const contact: any = await getContact(contactId, client).catch(() => null);
  const primary = str(contact?.businessId);
  if (!contact || !primary || (companyId && primary !== companyId)) return null;
  const record = await readRecordFields('business', primary, client).catch(() => null);
  if (!record || record.get('name') === undefined) return null;
  return { firstName: str(contact.firstName), companyId: primary, record };
}

function answersOf(record: RecordFields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Array.from(READINESS_COMPANY_FIELDS)) {
    const v = record.get(k);
    if (v != null && v !== '') out[k] = v;
  }
  return out;
}

export async function readReadiness(contactId: string, companyId: string | null | undefined, client: GhlClient = ghl()): Promise<ReadinessCompany | null> {
  const linked = await loadLinked(contactId, companyId, client);
  if (!linked) return null;
  const r = linked.record;
  return {
    companyId: linked.companyId,
    companyName: str(r.get('name')),
    firstName: linked.firstName,
    answers: answersOf(r),
    scores: {
      trl: str(r.get('trl_current')),
      mrl: str(r.get('mrl_current')),
      crl: str(r.get('crl_current')),
      msrl: str(r.get('msrl_current')),
    },
    rationale: str(r.get('latest_tech_stage_rationale')),
  };
}

/** Pure: is a validated value the same as what GHL holds? Lists compare as sets, numbers as numbers. */
export function sameStored(stored: unknown, next: unknown): boolean {
  if (Array.isArray(next)) {
    const have = Array.isArray(stored) ? stored.map(String) : stored == null || stored === '' ? [] : [String(stored)];
    return have.length === next.length && next.every((k) => have.includes(String(k)));
  }
  if (typeof next === 'number') return stored !== '' && stored != null && Number(stored) === next;
  return str(stored) === str(next);
}

export interface ReadinessSaveResult {
  ok: boolean;
  /** Why the save was refused: the link didn't check out, or answers failed validation. */
  reason?: 'not-linked' | 'invalid';
  errors?: FieldError[];
  changed?: string[];
  skipped?: Array<{ key: string; reason: string }>;
  rescoring?: boolean;
  followUp?: CompanyChangedResult | { error: string };
}

export async function saveReadiness(
  contactId: string,
  linkCompanyId: string | null | undefined,
  answers: Record<string, unknown>,
  opts: { apply: boolean; client?: GhlClient },
): Promise<ReadinessSaveResult> {
  const client = opts.client ?? ghl();
  const linked = await loadLinked(contactId, linkCompanyId, client);
  if (!linked) return { ok: false, reason: 'not-linked' };
  const companyId = linked.companyId;

  const catalog = await getCatalog('business', { client });
  const { values, errors } = validateCompanyAnswers(answers ?? {}, READINESS_COMPANY_FIELDS, catalog);
  if (errors.length) return { ok: false, reason: 'invalid', errors };

  const r = linked.record;
  // A multi-select the client emptied arrives as [] and is skipped by validation; a page that wants
  // to clear one would need an explicit "none" option, which the scoring fields already have.
  const diff = Object.entries(values).filter(([k, v]) => !sameStored(r.get(k), v));
  if (!diff.length) return { ok: true, changed: [], rescoring: false };
  if (!opts.apply) return { ok: true, changed: diff.map(([k]) => k), rescoring: false };

  const changes = Object.fromEntries(diff.map(([k, v]) => [`business.${k}`, v]));
  const res = await writeRecordFields('business', companyId, changes, catalog, client);
  const changed = res.written.map((k) => k.replace(/^business\./, ''));
  const skipped = res.skipped.map((s) => ({ key: s.key.replace(/^business\./, ''), reason: s.reason }));

  await logChange({
    objectType: 'business', recordId: companyId, recordLabel: str(r.get('name')), actorKind: 'staff',
    actorName: `${READINESS_ACTOR}:contact:${contactId}`, action: 'update',
    changes: changed.map((field) => ({ field, from: r.get(field), to: values[field] })),
    method: 'client-form',
    applied: true,
  }).catch((e) => console.error('readiness: change log write failed', e));

  if (!changed.length) return { ok: true, changed, skipped, rescoring: false };

  let followUp: ReadinessSaveResult['followUp'];
  try {
    followUp = await applyCompanyChange(companyId, { apply: true, client });
  } catch (e: any) {
    followUp = { error: e?.message ?? 'follow-up failed' };
  }
  return { ok: true, changed, skipped, rescoring: !('error' in (followUp ?? {})), followUp };
}
