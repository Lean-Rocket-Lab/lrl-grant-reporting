// lib/forms/intake.ts — a new-client intake submitted on leanrocketlab.org.
//
// The website posts the answers here and this is the only thing that writes them to GHL:
//
//   1. validate every answer against the live company field catalog (an option that doesn't match
//      is an error the page can show, never a silent drop)
//   2. find the contact BY EMAIL ONLY, or create it — name/phone/address go on the contact, nothing else
//   3. find the company: the contact's own company if its name or website is a close match, else any
//      company that is (lib/forms/companyMatch.ts), else create one
//   4. write the answers to the COMPANY and record them in the change log
//   5. link the contact to the company
//   6. open the intake opportunity, linked to the contact AND the company (lib/forms/intakeOpportunity.ts);
//      a program application opens it in its program's pipeline instead
//   7. rescore the company and bring its contacts up to date (applyCompanyChange)
//   8. add the intake tag; the GHL intake workflow triggers on it and its team email reads the
//      scores, so the tag waits for the rescore (a program application gets its program's tag
//      instead, see PROGRAM_TAGS)
//
// Why email only: a phone match once attached one client's business details to a stranger's
// contact. Company NAME matching is allowed but strict (Zach, 2026-12-18): equal once LLC/Inc and
// punctuation are dropped, or a single typo on a long name. A wrong match costs more than a duplicate.
//
// GHL forms can't do this: a GHL form with company fields creates a NEW company every time an
// existing contact submits it (tested 2026-10-13, docs/sprints/domain-switch-forms.md).

import type { GhlClient } from '../ghl/client';
import { ghl } from '../ghl/client';
import { GhlApiError } from '../ghl/errors';
import type { CustomFieldCatalog, CustomFieldDef } from '../ghl/types';
import { getCatalog } from '../ghl/catalogCache';
import { resolveOptionKey, resolveOptionKeys } from '../ghl/coerce';
import { createBusinessRecord } from '../ghl/businesses';
import { writeRecordFields } from '../ghl/writeRecord';
import { readRecordFields } from '../ghl/records';
import { addContactTags, setContactBusiness, setContactCustomFields, setContactScalars } from '../ghl/contacts';
import { logChange } from '../audit/log';
import { applyCompanyChange, type CompanyChangedResult } from '../sync/companyChanged';
import { reportSiteConversion, type SiteAttribution } from '../conversions/site';
import { ensureIntakeOpportunity, type IntakeOpportunityResult } from './intakeOpportunity';
import { closeMatch, type CloseMatch } from './companyMatch';

/** Tag the intake-meeting workflow triggers on. Override with INTAKE_TAG without a deploy-time code change. */
export const INTAKE_TAG = process.env.INTAKE_TAG || 'intake_submitted';
export const INTAKE_ACTOR = 'intake';

/**
 * Program applications built on the intake form (leanrocketlab.org, lib/intake-programs.ts there).
 * Each one tags the contact with its OWN tag instead of INTAKE_TAG, so the intake workflow (team
 * notification + "book your intake meeting" email) does not run for applicants, and opens its
 * opportunity in the program's pipeline instead of the intake pipeline. Explicit on purpose: an
 * unknown program is an error, never a silent general intake.
 */
/** Opportunity field "LOCAL Cohort" (single select: Jackson / Hillsdale / Lenawee & Hillsdale), created
 *  2026-12-17. Jackson and Hillsdale applicants share the LOCAL Fellows Bootcamp pipeline; this is how
 *  the board, filters and reports tell them apart (Zach, Dec 17). */
export const LOCAL_COHORT_FIELD_ID = 'HhS8bdVliFUkC4WbmbNg';

export const PROGRAMS: Readonly<Record<string, {
  tag: string; pipelineId: string; stageId: string; formName: string;
  /** Opportunity custom fields set when the application opens (or reuses) its opportunity. */
  opportunityFields?: Array<{ id: string; value: string }>;
}>> = {
  // LOCAL Fellows Bootcamp pipeline, first stage ("Application Submitted"), LOCAL Cohort = Hillsdale.
  // The pipeline was cut down to Application Submitted / Pitch Scheduled / Selected for Bootcamp /
  // Fellow Alumni / Closed lost on Dec 17; the stage ids below survived that.
  local_hillsdale_2027: {
    tag: 'local_hillsdale_applicant',
    // Its own label in GA4 (lrl_form), Meta (content_name), the dedupe key and the opportunity
    // source: an application is not a general intake (Zach, Dec 17).
    formName: 'LOCAL Hillsdale application',
    pipelineId: 'Ewioq7ycVmNpJ9oCM3JC',
    stageId: 'd2bb33ec-a3f1-4064-a8e6-f5f7cc18f7f1',
    opportunityFields: [{ id: LOCAL_COHORT_FIELD_ID, value: 'Hillsdale' }],
  },
};
export const PROGRAM_TAGS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(PROGRAMS).map(([k, v]) => [k, v.tag]),
);

export function tagFor(sub: Pick<IntakeSubmission, 'program'>): string {
  return sub.program ? PROGRAM_TAGS[sub.program] : INTAKE_TAG;
}
/** The form label GA4 gets (`lrl_form`) and the conversion's dedupe key uses. */
export const INTAKE_FORM_NAME = 'Website intake';

/** The submission's form label: the program's own, else the general intake's. */
export function formNameFor(sub: Pick<IntakeSubmission, 'program'>): string {
  return (sub.program && PROGRAMS[sub.program]?.formName) || INTAKE_FORM_NAME;
}

/**
 * The visitor's ad attribution as the website captured it (src/lib/attribution.ts there): the last
 * campaign touch's UTMs and click ids, its landing page, the external referrer, and the Meta and
 * LinkedIn first-party cookies. Contacts this app creates have no GHL attribution record, so this is
 * the only place the conversion reporters can learn where the visitor came from.
 */
export function siteAttributionFrom(a: Record<string, string> | undefined, clientIp?: string): SiteAttribution {
  const v = (k: string) => (typeof a?.[k] === 'string' && a[k].trim() ? a[k].trim() : undefined);
  const landed = v('landed_at') ? new Date(v('landed_at')!) : undefined;
  // Meta takes a click time up to 90 days back; an unreadable or future time is left out.
  const clickedAt = landed && !Number.isNaN(landed.getTime()) && landed.getTime() <= Date.now() && Date.now() - landed.getTime() < 90 * 86400_000 ? landed : undefined;
  return {
    landingUrl: v('landing_page'), referrer: v('referrer'),
    utmSource: v('utm_source'), utmMedium: v('utm_medium'), utmCampaign: v('utm_campaign'),
    gclid: v('gclid') ?? v('gbraid') ?? v('wbraid'), fbclid: v('fbclid'), fbc: v('fbc'), fbp: v('fbp'),
    liFatId: v('li_fat_id'), clickedAt, userAgent: v('user_agent'), clientIp,
  };
}

/** GHL contact fields (in the contact's Attribution folder) that the intake's UTMs fill. */
const CONTACT_ATTRIBUTION_FIELDS: ReadonlyArray<[string, string]> = [
  ['utm_source', 'contact.utm_source'], ['utm_medium', 'contact.utm_medium'], ['utm_campaign', 'contact.utm_campaign'],
  ['utm_term', 'contact.utm_term'], ['utm_content', 'contact.utm_content'], ['landing_page', 'contact.landing_page_url'],
];

/**
 * Pure: the contact field writes for a submission's attribution. Only values the visitor actually
 * arrived with; a visit with no campaign never blanks what an earlier campaign wrote.
 */
export function contactAttributionFields(a: Record<string, string> | undefined, catalog: CustomFieldCatalog): Array<{ id: string; value: string }> {
  const out: Array<{ id: string; value: string }> = [];
  for (const [k, key] of CONTACT_ATTRIBUTION_FIELDS) {
    const val = typeof a?.[k] === 'string' ? a[k].trim() : '';
    const def = catalog.byKey[key];
    if (val && def) out.push({ id: def.id, value: val.slice(0, 500) });
  }
  return out;
}

/**
 * Company fields an intake may write: the company basics plus everything in GHL's "Intake" folder,
 * minus what enrichers own (county, naics_code, geo_disadvantaged). Explicit on purpose: a new
 * field has to be added here before the public form can write it.
 */
export const INTAKE_COMPANY_FIELDS: ReadonlySet<string> = new Set([
  // basics
  'name', 'website', 'phone', 'email', 'address', 'city', 'state', 'postalcode', 'country', 'description',
  // Intake folder
  'where_are_you_today', 'business_model', 'date_of_incorporation', 'mi_registered_entity',
  'date_registered_in_michigan', 'lara_id', 'has_business_plan', 'fte_current', 'fte_hiring_next_12mo',
  'annual_revenue', 'owner_involvement', 'cash_flow_today', 'management_team', 'locations_sites',
  'success_next_12mo', 'biggest_challenge', 'supported_by_lrl_18mo', 'minority_owned', 'women_owned',
  'veteran_owned', 'disabled_owned', 'patents', 'tech_product_state', 'mfg_method', 'mfg_partner_status',
  'paying_customers', 'selling_stage', 'product_market_fit', 'independent_validation_company',
  // Readiness Check questions the intake page also asks
  'financial_statements_access', 'physical_footprint',
  // MSRL owner questions (company-only, no sync rows)
  'msrl_owner_path', 'msrl_owner_goals',
  // SBSH 2.0 unified intake (MEDC), added Dec 2026. fte_current is worked out from the two
  // headcounts when the form sends them instead (see fteFromHeadcount).
  'full_time_employees', 'part_time_employees', 'dba', 'sbsh_assistance_sought', 'sbsh_assistance_other',
  'sbsh_technology_use', 'sbsh_technology_other', 'disabled_veteran_owned', 'lgbtq_owned', 'owner_name',
]);

/**
 * FTE from SBSH headcounts: full-time plus half of part-time, to one decimal. The readiness scores
 * read fte_current, and the intake asks MEDC's two headcounts instead of an FTE number. Undefined
 * when neither count was given.
 */
export function fteFromHeadcount(values: Record<string, unknown>): number | undefined {
  const ft = values.full_time_employees;
  const pt = values.part_time_employees;
  if (typeof ft !== 'number' && typeof pt !== 'number') return undefined;
  const n = (typeof ft === 'number' ? ft : 0) + (typeof pt === 'number' ? pt : 0) / 2;
  return Math.round(n * 10) / 10;
}

export interface IntakeContact {
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
}

export interface IntakeSubmission {
  contact: IntakeContact;
  /** Bare `business` field key → answer (option label or key, number, YYYY-MM-DD, or array for multi-select). */
  company: Record<string, unknown>;
  /** Agreement accepted on the form: who typed their name, and when. Stored in the change log. */
  agreement?: { accepted: boolean; name: string; at?: string };
  /** Page URL and UTM parameters, kept with the change log entry. */
  attribution?: Record<string, string>;
  /** A program application (PROGRAM_TAGS key): tagged with the program's tag instead of INTAKE_TAG. */
  program?: string;
  /** The visitor's IP, as the website saw it. Meta matching only; never stored. */
  visitorIp?: string;
}

export interface FieldError { field: string; message: string }

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v: unknown) => (v == null ? '' : String(v).trim());

/**
 * Pure: check a submission against the allowlist and the live catalog. Returns the company values in
 * the form GHL stores them (option KEYS, numbers, YYYY-MM-DD) and every problem found.
 */
export function validateIntake(sub: IntakeSubmission, catalog: CustomFieldCatalog): { values: Record<string, unknown>; errors: FieldError[] } {
  const errors: FieldError[] = [];
  const c = sub?.contact ?? ({} as IntakeContact);
  if (!str(c.firstName)) errors.push({ field: 'contact.firstName', message: 'First name is required.' });
  if (!str(c.lastName)) errors.push({ field: 'contact.lastName', message: 'Last name is required.' });
  if (!EMAIL.test(str(c.email))) errors.push({ field: 'contact.email', message: 'A valid email is required.' });
  if (!sub?.agreement?.accepted || !str(sub.agreement.name)) errors.push({ field: 'agreement', message: 'Please accept the agreement and type your name.' });
  if (sub?.program != null && !Object.prototype.hasOwnProperty.call(PROGRAMS, sub.program)) errors.push({ field: 'program', message: 'Unknown program.' });

  const values: Record<string, unknown> = {};
  const company = sub?.company ?? {};
  if (!str(company.name)) errors.push({ field: 'company.name', message: 'Company name is required.' });

  const checked = validateCompanyAnswers(company, INTAKE_COMPANY_FIELDS, catalog);
  Object.assign(values, checked.values);
  errors.push(...checked.errors);
  if (values.fte_current === undefined) {
    const fte = fteFromHeadcount(values);
    if (fte !== undefined && catalog.byKey['business.fte_current']) values.fte_current = fte;
  }
  return { values, errors };
}

/**
 * Pure: check company answers (bare `business` field key → answer) against an allowlist and the live
 * catalog. Returns the values in the form GHL stores them (option KEYS, numbers, YYYY-MM-DD) and every
 * problem found, keyed `company.<field>`. Empty answers are skipped, never written as blanks.
 */
export function validateCompanyAnswers(
  company: Record<string, unknown>,
  allowlist: ReadonlySet<string>,
  catalog: CustomFieldCatalog,
): { values: Record<string, unknown>; errors: FieldError[] } {
  const values: Record<string, unknown> = {};
  const errors: FieldError[] = [];
  for (const [key, raw] of Object.entries(company)) {
    if (raw == null || raw === '' || (Array.isArray(raw) && raw.length === 0)) continue;
    if (!allowlist.has(key)) { errors.push({ field: `company.${key}`, message: 'Not a field this form can change.' }); continue; }
    const def: CustomFieldDef | undefined = catalog.byKey[`business.${key}`];
    if (!def) { errors.push({ field: `company.${key}`, message: 'Field not found in GHL.' }); continue; }
    const bad = (message: string) => errors.push({ field: `company.${key}`, message });
    switch (def.dataType) {
      case 'SINGLE_OPTIONS':
      case 'RADIO': {
        const k = resolveOptionKey(raw, def.options);
        if (k == null || (def.options?.length && !def.options.some((o) => o.key === k))) bad(`"${str(raw)}" is not one of the options.`);
        else values[key] = k;
        break;
      }
      case 'MULTIPLE_OPTIONS': {
        const arr = Array.isArray(raw) ? raw : [raw];
        const keys = resolveOptionKeys(arr, def.options);
        if (keys.length !== arr.length) bad('One or more choices are not valid options.');
        else values[key] = keys;
        break;
      }
      case 'NUMERICAL':
      case 'MONETORY': {
        const n = Number(String(raw).replace(/[$,\s]/g, ''));
        if (!Number.isFinite(n) || n < 0) bad('Must be a number.');
        else values[key] = n;
        break;
      }
      case 'DATE': {
        const d = str(raw).slice(0, 10);
        if (!DATE.test(d) || Number.isNaN(Date.parse(d))) bad('Must be a date (YYYY-MM-DD).');
        else values[key] = d;
        break;
      }
      default: {
        const s = str(raw);
        if (s.length > 5000) bad('Too long.');
        else values[key] = s;
      }
    }
  }
  return { values, errors };
}

export { domainOf } from './companyMatch';

// ── GHL lookups ───────────────────────────────────────────────────────────────────────────────────

/** The contact with this email, via GHL's duplicate check (exact email match, not fuzzy search). */
export async function findContactByEmail(email: string, client: GhlClient): Promise<{ id: string; businessId?: string | null } | null> {
  const data = await client.request<any>({ path: '/contacts/search/duplicate', params: { email: email.trim().toLowerCase() } });
  const c = data?.contact;
  return c?.id ? { id: c.id, businessId: c.businessId ?? null } : null;
}

/**
 * The contact GHL names when it refuses to create a duplicate. The location doesn't allow duplicate
 * contacts and matches on phone as well as email, so a person whose phone (or another of their
 * emails) is already in GHL isn't found by findContactByEmail, and creating them fails with
 * 400 "This location does not allow duplicated contacts", meta.contactId = the existing contact.
 */
export function duplicateContactId(e: unknown): string | null {
  if (!(e instanceof GhlApiError) || e.status !== 400) return null;
  const meta = (e.body as { meta?: { contactId?: unknown } } | null)?.meta;
  return typeof meta?.contactId === 'string' && meta.contactId ? meta.contactId : null;
}

interface ContactSummary { id: string; businessId?: string | null; firstName: string; lastName: string; email: string }

/** A contact's id, primary company, name and email, or null when GHL has no such contact. */
async function getContactSummary(id: string, client: GhlClient): Promise<ContactSummary | null> {
  const data = await client.request<any>({ path: `/contacts/${id}`, autoLocation: false });
  const c = data?.contact;
  return c?.id
    ? { id: c.id, businessId: c.businessId ?? null, firstName: str(c.firstName), lastName: str(c.lastName), email: str(c.email).toLowerCase() }
    : null;
}

const norm = (s: unknown) => str(s).toLowerCase().replace(/[^a-z]/g, '');

/**
 * Whether the contact GHL matched (on phone) is the person filling in the form. A contact with no
 * email yet (say one a phone call made) or with the same name is; a contact that has its own email
 * and another name is someone else who shares the phone (a spouse, a business line).
 */
export function isSamePerson(found: ContactSummary, c: IntakeContact): boolean {
  if (!found.email) return true;
  if (found.email === str(c.email).toLowerCase()) return true;
  const a = norm(found.firstName) + norm(found.lastName);
  return !!a && a === norm(c.firstName) + norm(c.lastName);
}

/**
 * The name and email the reused contact is missing, from the form. Nothing GHL already has is
 * overwritten. Without an email the intake workflow can't send the confirmation, and without a name
 * the team email and the opportunity show a blank contact.
 */
export function missingContactScalars(found: ContactSummary, c: IntakeContact): Record<string, string> {
  const out: Record<string, string> = {};
  if (!found.firstName && str(c.firstName)) out.firstName = str(c.firstName);
  if (!found.lastName && str(c.lastName)) out.lastName = str(c.lastName);
  if (!found.email && str(c.email)) out.email = str(c.email).toLowerCase();
  return out;
}

/**
 * Create the contact, or, when GHL says this person is already a contact (matched on phone or
 * another email), use that contact and fill in the name and email it's missing. When the match is
 * plainly someone else sharing the phone, create this person without the phone instead.
 */
export async function createOrReuseContact(
  c: IntakeContact, client: GhlClient, source: string = INTAKE_FORM_NAME,
): Promise<{ id: string; businessId?: string | null; reused: boolean }> {
  try {
    return { id: await createContact(c, client, source), reused: false };
  } catch (e) {
    const dupId = duplicateContactId(e);
    if (!dupId) throw e;
    const found = await getContactSummary(dupId, client).catch(() => null);
    if (found && !isSamePerson(found, c)) {
      console.warn(`intake: phone matches contact ${dupId}, another person; creating without the phone`);
      return { id: await createContact({ ...c, phone: '' }, client, source), reused: false };
    }
    if (found) {
      const fill = missingContactScalars(found, c);
      if (Object.keys(fill).length) {
        await setContactScalars(dupId, fill, client).catch((err) => console.error('intake: filling reused contact failed', err));
      }
    }
    return { id: dupId, businessId: found?.businessId ?? null, reused: true };
  }
}

async function createContact(c: IntakeContact, client: GhlClient, source: string = INTAKE_FORM_NAME): Promise<string> {
  const data = await client.request<any>({
    method: 'POST', path: '/contacts/', autoLocation: false,
    body: {
      locationId: client.locationId,
      firstName: str(c.firstName), lastName: str(c.lastName),
      email: str(c.email).toLowerCase(),
      ...(str(c.phone) ? { phone: str(c.phone) } : {}),
      source,
    },
  });
  const id = data?.contact?.id ?? data?.id;
  if (!id) throw new Error('GHL did not return a contact id');
  return id;
}

/**
 * The existing company that closely matches the intake's name or website (see companyMatch.ts),
 * scanning the company list (≈3 paged searches). A website match beats a name match; among equals
 * the first found wins.
 */
export async function findCloseCompany(
  form: { name?: unknown; website?: unknown }, client: GhlClient,
): Promise<{ id: string; by: Exclude<CloseMatch, null> } | null> {
  let byName: string | null = null;
  let searchAfter: unknown[] | undefined;
  for (let i = 0; i < 20; i++) {
    const data = await client.request<any>({
      method: 'POST', path: '/objects/business/records/search', autoLocation: false,
      body: { locationId: client.locationId, page: 1, pageLimit: 500, ...(searchAfter ? { searchAfter } : {}) },
    });
    const batch: any[] = data?.records ?? [];
    for (const r of batch) {
      const m = closeMatch(form, r?.properties ?? {});
      if (m === 'website') return { id: r.id, by: 'website' };
      if (m === 'name' && !byName) byName = r.id;
    }
    const next = batch[batch.length - 1]?.searchAfter;
    if (batch.length < 500 || !next) break;
    searchAfter = next;
  }
  return byName ? { id: byName, by: 'name' } : null;
}

/**
 * Which company the intake goes on. The contact's own company when it closely matches the form's
 * name or website; otherwise any company that does; otherwise none (a new one is made). So a client
 * who comes back with a slightly changed name or site updates their company, and one who now names
 * a different business gets a new company instead of overwriting the old one.
 */
export async function resolveIntakeCompany(
  linkedId: string | null | undefined, form: { name?: unknown; website?: unknown }, client: GhlClient,
): Promise<{ id: string | null; matchedBy?: 'contact' | 'website' | 'name'; linkedMismatch?: string }> {
  if (linkedId) {
    const rf = await readRecordFields('business', linkedId, client).catch(() => null);
    if (!rf) return { id: linkedId, matchedBy: 'contact' }; // can't read it: keep the old behaviour
    if (closeMatch(form, { name: rf.get('name'), website: rf.get('website'), domainname: rf.get('domainname') })) {
      return { id: linkedId, matchedBy: 'contact' };
    }
  }
  const found = await findCloseCompany(form, client);
  if (found && found.id !== linkedId) return { id: found.id, matchedBy: found.by, ...(linkedId ? { linkedMismatch: linkedId } : {}) };
  return { id: null, ...(linkedId ? { linkedMismatch: linkedId } : {}) };
}

// ── The whole submission ──────────────────────────────────────────────────────────────────────────

export interface IntakeResult {
  ok: boolean;
  errors?: FieldError[];
  contactId?: string;
  contactCreated?: boolean;
  companyId?: string;
  companyMatchedBy?: 'contact' | 'website' | 'name' | 'created';
  /** The contact's previous company, when the intake named a different business and got its own company. */
  previousCompanyId?: string;
  written?: string[];
  skipped?: Array<{ key: string; reason: string }>;
  tagged?: string;
  opportunity?: IntakeOpportunityResult | { error: string };
  followUp?: CompanyChangedResult | { error: string } | { deferred: true };
  /** The form_submitted key event (GA4 / LinkedIn / Meta), reported here because no GHL form or
   *  survey was submitted, so GHL's "Conversion – Form Submitted" workflow never fires. */
  conversion?: { status: string; key?: string } | { error: string } | { deferred: true };
}

/**
 * Runs work after the response has gone out (the API route passes Vercel's `waitUntil`). Used for
 * the slow tail of an intake: the rescore (an AI call) and the down-push take ~20s, and the visitor
 * was watching the submit button spin for all of it.
 */
export type DeferWork = (label: string, work: () => Promise<void>) => void;

export async function processIntake(sub: IntakeSubmission, opts: { apply: boolean; client?: GhlClient; defer?: DeferWork } ): Promise<IntakeResult> {
  const client = opts.client ?? ghl();
  const catalog = await getCatalog('business', { client });
  const { values, errors } = validateIntake(sub, catalog);
  if (errors.length) return { ok: false, errors };

  const email = str(sub.contact.email).toLowerCase();
  const existing = await findContactByEmail(email, client);

  if (!opts.apply) {
    const co = await resolveIntakeCompany(existing?.businessId, values, client);
    return { ok: true, contactId: existing?.id, contactCreated: !existing, companyId: co.id ?? undefined, companyMatchedBy: co.matchedBy ?? 'created', previousCompanyId: co.linkedMismatch, written: Object.keys(values), tagged: tagFor(sub) };
  }

  // A person already in GHL under their phone or another email isn't found above; GHL then refuses
  // to create them again and names the existing contact, which this uses (and its company, if any).
  let contactBusinessId: string | null | undefined = existing?.businessId;
  let contactId: string;
  if (existing) {
    contactId = existing.id;
  } else {
    const made = await createOrReuseContact(sub.contact, client, formNameFor(sub));
    contactId = made.id;
    if (made.reused) contactBusinessId = made.businessId ?? null;
  }

  // Company: the contact's own if it's a close match, else any close match, else new.
  const co = await resolveIntakeCompany(contactBusinessId, values, client);
  let companyId: string | null = co.id;
  let companyMatchedBy: IntakeResult['companyMatchedBy'] = co.matchedBy;
  const previousCompanyId = co.linkedMismatch;

  // Where the visitor came from, onto the contact's UTM fields, so GHL reports and workflows see the
  // campaign. Best-effort: attribution must never stop an intake.
  try {
    const attributionFields = contactAttributionFields(sub.attribution, await getCatalog('contact', { client }));
    if (attributionFields.length) await setContactCustomFields(contactId, attributionFields, client);
  } catch (e) {
    console.error('intake: attribution fields failed', e);
  }
  const today = new Date().toISOString().slice(0, 10);

  let written: string[] = [];
  let skipped: Array<{ key: string; reason: string }> = [];
  let before: Record<string, unknown> = {};
  if (companyId) {
    const rf = await readRecordFields('business', companyId, client);
    before = Object.fromEntries(Object.keys(values).map((k) => [k, rf.get(k)]));
    const changes: Record<string, unknown> = Object.fromEntries(Object.entries(values).map(([k, v]) => [`business.${k}`, v]));
    if (!rf.get('date_of_initial_intake') && catalog.byKey['business.date_of_initial_intake']) changes['business.date_of_initial_intake'] = today;
    const res = await writeRecordFields('business', companyId, changes, catalog, client);
    written = res.written.map((k) => k.replace(/^business\./, ''));
    skipped = res.skipped.map((s) => ({ key: s.key.replace(/^business\./, ''), reason: s.reason }));
  } else {
    const createValues: Record<string, unknown> = { ...values };
    if (catalog.byKey['business.date_of_initial_intake']) createValues.date_of_initial_intake = today;
    const created = await createBusinessRecord(createValues, catalog.byKey, client);
    companyId = created.id;
    companyMatchedBy = 'created';
    written = Object.keys(created.coerced.properties);
    skipped = created.coerced.skipped.map((s) => ({ key: s.key, reason: s.reason }));
  }
  if (!companyId) throw new Error('No company id after create');

  await logChange({
    objectType: 'business', recordId: companyId, recordLabel: str(values.name), actorKind: 'staff',
    actorName: `${INTAKE_ACTOR}:contact:${contactId}`, action: companyMatchedBy === 'created' ? 'create' : 'update',
    changes: written.map((field) => ({ field, from: before[field], to: field === 'date_of_initial_intake' ? today : values[field] })),
    method: 'client-form',
    rationale: JSON.stringify({ agreement: sub.agreement, attribution: sub.attribution ?? {} }).slice(0, 4000),
    applied: true,
  }).catch((e) => console.error('intake: change log write failed', e));

  if (contactBusinessId !== companyId) await setContactBusiness(contactId, companyId, client);

  // Before the tag, so the workflow the tag starts already finds the opportunity. Best-effort: a
  // failure here is reported but must not stop the tag (and with it the confirmation emails).
  let opportunity: IntakeResult['opportunity'];
  try {
    const contactName = `${str(sub.contact.firstName)} ${str(sub.contact.lastName)}`;
    opportunity = await ensureIntakeOpportunity(
      {
        contactId, companyId, contactName, companyName: str(values.name), source: formNameFor(sub),
        ...(sub.program ? { pipeline: { pipelineId: PROGRAMS[sub.program].pipelineId, stageId: PROGRAMS[sub.program].stageId } } : {}),
        ...(sub.program && PROGRAMS[sub.program].opportunityFields ? { customFields: PROGRAMS[sub.program].opportunityFields } : {}),
      },
      client,
    );
  } catch (e: any) {
    opportunity = { error: e?.message ?? 'opportunity failed' };
    console.error('intake: opportunity failed', e);
  }

  // Rescore and bring the company's contacts up to date, THEN add the intake tag, then report the
  // conversion. The tag starts the GHL workflow that sends the team notification email, and that
  // email reads TRL/MRL/CRL/MSRL and the rationale from the company: tagging before the rescore
  // sent the email with blank scores. The rescore is best-effort (the answers are already saved),
  // so a failed rescore still tags. With `defer` all of this runs after the response, so the
  // visitor isn't kept waiting on the AI rescore.
  let followUp: IntakeResult['followUp'];
  let conversion: IntakeResult['conversion'];
  const finish = async () => {
    try {
      followUp = await applyCompanyChange(companyId, { apply: true, client });
    } catch (e: any) {
      followUp = { error: e?.message ?? 'follow-up failed' };
      console.error('intake: follow-up failed', e);
    }
    await addContactTags(contactId, [tagFor(sub)], client);
    try {
      const gaId = (k: string) => (typeof sub.attribution?.[k] === 'string' ? sub.attribution[k] : undefined);
      const r = await reportSiteConversion(
        {
          type: 'form_submitted', contactId, formName: formNameFor(sub),
          gaClientId: gaId('ga_client_id'), gaSessionId: gaId('ga_session_id'),
          attribution: siteAttributionFrom(sub.attribution, sub.visitorIp),
        },
        { client },
      );
      conversion = { status: r.status, key: r.key };
    } catch (e: any) {
      conversion = { error: e?.message ?? 'conversion report failed' };
      console.error('intake: conversion report failed', e);
    }
  };
  if (opts.defer) {
    opts.defer(`intake follow-up ${companyId}`, finish);
    followUp = { deferred: true };
    conversion = { deferred: true };
  } else {
    await finish();
  }

  return { ok: true, contactId, contactCreated: !existing, companyId, companyMatchedBy, previousCompanyId, written, skipped, tagged: tagFor(sub), opportunity, followUp, conversion };
}
