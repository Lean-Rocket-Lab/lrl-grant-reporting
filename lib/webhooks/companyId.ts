// lib/webhooks/companyId.ts — find the company id in a /api/company-changed delivery.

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

