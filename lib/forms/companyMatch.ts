// lib/forms/companyMatch.ts — is an existing GHL company the one an intake describes?
//
// Zach (2026-12-18): a client may go through intake early and come back later with a slightly
// different company name or website. A CLOSE match on name or website updates the existing company;
// anything else gets a new company. "Close" is kept strict on purpose: a wrong match writes one
// client's answers onto another client's company, while a missed one only leaves a duplicate.
//
// Close website: the same site name, whatever the subdomain or ending (acme.com, shop.acme.com,
// acme.net, acme-co.com vs acmeco.com), or a letter apart on a site name of 8+ characters.
// Close name: the same once case, punctuation and LLC/Inc/Co-style endings are dropped
// ("Acme Tools, LLC" = "acme tools"), or a letter apart on a name of 10+ characters (2 from 18).
// Free-mail and social sites (gmail.com, facebook.com, ...) never count as a website.

/** Free-mail and social domains never identify a company. */
export const SHARED_DOMAINS = new Set(['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'icloud.com', 'aol.com', 'live.com', 'msn.com', 'comcast.net', 'facebook.com', 'instagram.com', 'linktr.ee', 'etsy.com', 'linkedin.com', 'google.com', 'sites.google.com', 'wixsite.com', 'square.site', 'godaddysites.com']);

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** "https://www.Example.com/about" → "example.com"; null when it isn't a domain. */
export function domainOf(url: unknown): string | null {
  const s = str(url).toLowerCase();
  if (!s) return null;
  try {
    const host = new URL(/^https?:\/\//.test(s) ? s : `https://${s}`).hostname.replace(/^www\./, '');
    return host.includes('.') ? host : null;
  } catch {
    return null;
  }
}

const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac']);

/** The site's own name: "shop.acme-co.com" → "acmeco", "acme.co.uk" → "acme". Null for shared sites. */
export function siteName(url: unknown): string | null {
  const d = domainOf(url);
  if (!d) return null;
  const labels = d.split('.');
  const regIdx = labels.length >= 3 && labels[labels.length - 1].length === 2 && SECOND_LEVEL.has(labels[labels.length - 2])
    ? labels.length - 3 : labels.length - 2;
  const registrable = labels.slice(regIdx).join('.');
  if (SHARED_DOMAINS.has(d) || SHARED_DOMAINS.has(registrable)) return null;
  const name = labels[regIdx].replace(/[^a-z0-9]/g, '');
  return name || null;
}

const SUFFIXES = new Set(['llc', 'l', 'lc', 'pllc', 'inc', 'incorporated', 'co', 'company', 'corp', 'corporation', 'ltd', 'limited', 'the', 'and', 'dba', 'group', 'enterprises', 'enterprise', 'holdings']);

/** "The Acme Tools Co., L.L.C." → "acmetools". Endings and filler words that don't tell companies apart are dropped. */
export function normalizeName(name: unknown): string {
  const words = str(name).toLowerCase().replace(/&/g, ' and ').replace(/\./g, '').replace(/[^a-z0-9]+/g, ' ').split(' ').filter(Boolean);
  const kept = words.filter((w) => !SUFFIXES.has(w));
  return (kept.length ? kept : words).join('');
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Equal, or a small typo apart on a long enough string: [chars for 1 edit, chars for 2 edits].
 * Names need more length than sites, since short business names differ by one letter all the time
 * (Acme Tools / Acme Pools).
 */
function close(a: string, b: string, [one, two]: [number, number]): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const n = Math.min(a.length, b.length);
  const allowed = n >= two ? 2 : n >= one ? 1 : 0;
  return allowed > 0 && levenshtein(a, b) <= allowed;
}
const SITE_TYPO: [number, number] = [8, 16];
const NAME_TYPO: [number, number] = [10, 18];

export interface CompanyLike { name?: unknown; website?: unknown; domainname?: unknown }

export type CloseMatch = 'website' | 'name' | null;

/** How the company closely matches the intake's name and website, website first, or null. */
export function closeMatch(form: { name?: unknown; website?: unknown }, co: CompanyLike): CloseMatch {
  const formSite = siteName(form.website);
  const coSites = [siteName(co.website), siteName(co.domainname)].filter((s): s is string => !!s);
  const formName = normalizeName(form.name);
  const coName = normalizeName(co.name);
  if (formSite && coSites.some((s) => close(s, formSite, SITE_TYPO))) return 'website';
  if (close(formName, coName, NAME_TYPO)) return 'name';
  // A site named after the company: acmetools.com for "Acme Tools LLC", either way round.
  if (formSite && formSite.length >= 6 && formSite === coName) return 'website';
  if (formName.length >= 6 && coSites.includes(formName)) return 'website';
  return null;
}
