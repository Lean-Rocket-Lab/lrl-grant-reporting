// lib/webhooks/companyId.ts — find the company id in a /api/company-changed delivery.

import type { GhlClient } from '../ghl/client';

const ID = /^[A-Za-z0-9]{10,40}$/;

/**
 * Where the company id can be in a delivery. Our website sends `{ companyId }`; a GHL "Custom
 * Webhook" action sends whatever its body template renders, which may arrive as a JSON string, as
 * form fields, under a different key, or nested (`business.id`, `customData.companyId`). Accept all
 * of those, plus `?companyId=` on the URL, so the GHL side can't silently miss.
 */
export function findCompanyId(body: unknown, query: Record<string, unknown> = {}): string {
  let b: any = body;
  if (typeof b === 'string') {
    try { b = JSON.parse(b); } catch { b = Object.fromEntries(new URLSearchParams(b)); }
  }
  const candidates: unknown[] = [
    query.companyId, query.company_id, query.businessId,
    b?.companyId, b?.company_id, b?.businessId, b?.business_id,
    b?.business?.id, b?.company?.id,
    b?.customData?.companyId, b?.customData?.company_id, b?.customData?.businessId,
    b?.id,
  ];
  for (const c of candidates) {
    const v = typeof c === 'string' ? c.trim() : '';
    if (ID.test(v)) return v;
  }
  return '';
}

/** Keys only (and the shape of any id-ish values), for diagnosing a delivery without logging PII. */
export function describeBody(body: unknown): string {
  if (typeof body === 'string') return `string(${body.length})`;
  if (!body || typeof body !== 'object') return typeof body;
  return Object.entries(body as Record<string, unknown>)
    .slice(0, 40)
    .map(([k, v]) => (/id$/i.test(k) && typeof v === 'string' ? `${k}=${JSON.stringify(v.slice(0, 40))}` : k))
    .join(', ');
}


// ── Fallback: identify the company by its details ────────────────────────────────────────────────
//
// GHL's Custom Webhook value picker doesn't offer the company's record id on the Company Changed
// trigger, but it does offer the company's name, website and postal code. So when no id arrives,
// find the company from those: exact name match (case and spacing ignored), narrowed by postal code
// and website domain when more than one company has the name. Ambiguity is an error, never a guess.


export interface CompanyDetails { name?: string; website?: string; postalCode?: string }

const norm = (s: unknown) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().toLowerCase() : '');
function domain(s: unknown): string {
  const v = norm(s);
  if (!v) return '';
  try {
    return new URL(/^https?:\/\//.test(v) ? v : `https://${v}`).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}
const zip5 = (s: unknown) => norm(s).replace(/[^0-9]/g, '').slice(0, 5);

/** Company name / website / postal code from a delivery, under the keys a GHL body might use. */
export function findCompanyDetails(body: unknown): CompanyDetails {
  let b: any = body;
  if (typeof b === 'string') {
    try { b = JSON.parse(b); } catch { b = Object.fromEntries(new URLSearchParams(b)); }
  }
  const pick = (...vals: unknown[]) => vals.find((v) => typeof v === 'string' && v.trim() && !/\{\{.*\}\}/.test(v)) as string | undefined;
  return {
    name: pick(b?.companyName, b?.company_name, b?.businessName, b?.name, b?.business?.name, b?.company?.name),
    website: pick(b?.companyWebsite, b?.website, b?.business?.website, b?.company?.website),
    postalCode: pick(b?.companyPostalCode, b?.postalCode, b?.postal_code, b?.zip, b?.business?.postalCode),
  };
}

export type CompanyMatch = { id: string } | { error: string; matches: number };

/** Pure matcher over candidate records ({ id, properties }), exported for tests. */
export function matchCompany(records: Array<{ id: string; properties?: any }>, d: CompanyDetails): CompanyMatch {
  const name = norm(d.name);
  const dom = domain(d.website);
  const zip = zip5(d.postalCode);
  let hits = name ? records.filter((r) => norm(r.properties?.name) === name) : [];
  if (!hits.length && dom) hits = records.filter((r) => domain(r.properties?.website) === dom || domain(r.properties?.domainname) === dom);
  if (hits.length > 1 && zip) {
    const z = hits.filter((r) => zip5(r.properties?.postalCode ?? r.properties?.postal_code) === zip);
    if (z.length) hits = z;
  }
  if (hits.length > 1 && dom) {
    const w = hits.filter((r) => domain(r.properties?.website) === dom);
    if (w.length) hits = w;
  }
  if (hits.length === 1) return { id: hits[0].id };
  return { error: hits.length ? 'more than one company matches' : 'no company matches', matches: hits.length };
}

/** Scan the location's companies (≈1 search per 500) and match. */
export async function findCompanyByDetails(d: CompanyDetails, client: GhlClient): Promise<CompanyMatch> {
  if (!norm(d.name) && !domain(d.website)) return { error: 'no company name or website in delivery', matches: 0 };
  const records: Array<{ id: string; properties?: any }> = [];
  let searchAfter: unknown[] | undefined;
  for (let i = 0; i < 20; i++) {
    const data = await client.request<any>({
      method: 'POST', path: '/objects/business/records/search', autoLocation: false,
      body: { locationId: client.locationId, page: 1, pageLimit: 500, ...(searchAfter ? { searchAfter } : {}) },
    });
    const batch: any[] = data?.records ?? [];
    records.push(...batch);
    const next = batch[batch.length - 1]?.searchAfter;
    if (batch.length < 500 || !next) break;
    searchAfter = next;
  }
  return matchCompany(records, d);
}
