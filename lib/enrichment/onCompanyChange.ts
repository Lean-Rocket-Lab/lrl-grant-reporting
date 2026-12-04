// lib/enrichment/onCompanyChange.ts — run the company enrichers (county, geo zone, NAICS, LARA)
// after something changed a company.
//
// Moved out of /api/sync/up (2026-12-04) so the website's intake and Readiness Check saves, which
// write the company directly and never go through the contact sync, enrich the company too. Before
// this, a company created by the intake had a street address but no county or HUBZone/geo zone.
//
// Gated on the company's STATE, not on a diff: address-independent enrichers (NAICS, LARA) always
// run and self-gate cheaply; address-dependent ones (county, geo zone) run only when the address is
// new or changed since we last geocoded it, and only if it could ever geocode at all.

import { GhlClient, ghl } from '../ghl/client';
import { readRecordFields } from '../ghl/records';
import type { CustomFieldCatalog } from '../ghl/types';
import { getCatalogs } from '../ghl/catalogCache';
import { enrichCompany } from './engine';
import { defaultEnrichers } from './index';
import { getEnricherState, setEnricherState, normalizeCompanyAddress, addressNeedsGeocode, isGeocodableAddress } from './stateStore';

export type CompanyEnrichSummary =
  | { applied: number; skipped: number; fields: string[]; ranGeo: boolean }
  | { error: string };

export async function enrichCompanyOnChange(
  companyId: string,
  opts: { apply: boolean; client?: GhlClient; businessCatalog?: CustomFieldCatalog },
): Promise<CompanyEnrichSummary | null> {
  const client = opts.client ?? ghl();
  let geocodeAddress: string | null = null;
  let runGeo = false;
  try {
    const brf = await readRecordFields('business', companyId, client);
    geocodeAddress = normalizeCompanyAddress(brf.get);
    const state = await getEnricherState(companyId);
    // Two conditions, and both matter. `addressNeedsGeocode` asks "has it changed since we last
    // geocoded"; `isGeocodableAddress` asks "could this ever resolve at all". Without the second,
    // a company whose only address data is "MI" would be attempted on every change forever.
    runGeo = isGeocodableAddress(brf.get) && addressNeedsGeocode(geocodeAddress, state?.geocodedAddress);
  } catch {
    /* if we can't read state, fall back to non-address enrichers only */
  }
  const enrichers = runGeo ? defaultEnrichers : defaultEnrichers.filter((e) => !e.addressDependent);
  if (!enrichers.length) return null;

  try {
    const businessCatalog = opts.businessCatalog ?? (await getCatalogs({ client })).business;
    const r = await enrichCompany(companyId, enrichers, businessCatalog, { mode: 'overwrite', minConfidence: 0.7 }, { apply: opts.apply, client });
    // Remember the address county/geo just ran on, so they don't re-geocode until it changes.
    //
    // 🔴 ONLY IF THE GEOCODE ACTUALLY PRODUCED SOMETHING. Stamping on every attempt turned any
    // transient failure into a permanent blank county ("Wayne", 6aa1b1bf860f0045961d1bca,
    // 2026-09-09). The test is the OUTCOME on the record: a geocode that lands leaves county or
    // geo_disadvantaged populated (out of Michigan, geo_disadvantaged is "None", not empty).
    if (opts.apply && runGeo && geocodeAddress) {
      const after = await readRecordFields('business', companyId, client);
      const landed = ['county', 'geo_disadvantaged'].some((k) => {
        const v = after.get(k);
        return v != null && v !== '';
      });
      if (landed) await setEnricherState(companyId, { geocodedAddress: geocodeAddress });
    }
    return { applied: r.applied.length, skipped: r.skipped.length, fields: r.applied.map((a) => a.businessKey), ranGeo: runGeo };
  } catch (e: any) {
    return { error: e?.message ?? 'enrichment failed' };
  }
}
