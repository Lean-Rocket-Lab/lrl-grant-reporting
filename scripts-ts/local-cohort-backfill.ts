// scripts-ts/local-cohort-backfill.ts — fill the opportunity field "LOCAL Cohort" on existing LOCAL
// Fellows Bootcamp opportunities from their company's county (Zach, 2026-12-17).
//
//   Jackson County  → Jackson
//   Hillsdale County → Lenawee & Hillsdale  (every cohort before now was the combined one; Zach 12-17:
//   Lenawee County   → Lenawee & Hillsdale   "moving forward there is no Lenawee", so plain Hillsdale
//                                           is only set by the new Hillsdale application)
//   anything else / no company / no county → left blank and listed for a human
//
// Never overwrites a value that is already set. Dry-run by default (house rule):
//   npx vite-node scripts-ts/local-cohort-backfill.ts            # dry run
//   npx vite-node scripts-ts/local-cohort-backfill.ts --apply    # write + read back
// Report: reports/local-cohort-backfill.json

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
try {
  for (const l of readFileSync(join(process.cwd(), '.env.local'), 'utf8').split('\n')) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* CI: env already populated */ }
if (!process.env.GHL_TARGET) process.env.GHL_TARGET = 'live';
const APPLY = process.argv.includes('--apply');

const PIPELINE_ID = 'Ewioq7ycVmNpJ9oCM3JC';
const FIELD_ID = 'HhS8bdVliFUkC4WbmbNg';

/** Pure: a county value (key or label, any case) → the cohort option, or null. */
export function cohortForCounty(county: unknown): string | null {
  const c = (Array.isArray(county) ? county.join(' ') : String(county ?? '')).toLowerCase();
  if (c.includes('jackson')) return 'Jackson';
  if (c.includes('hillsdale') || c.includes('lenawee')) return 'Lenawee & Hillsdale';
  return null;
}

/** Pure: the contact's LOCAL cohort tags → the cohort option, or null (Zach 12-17: fallback when the
 *  company's county doesn't settle it). Tags: "local cohort - jackson YYYY" / "local cohort - lenawee hillsdale YYYY". */
export function cohortForTags(tags: unknown): string | null {
  const t = (Array.isArray(tags) ? tags : []).map((x) => String(x).toLowerCase()).filter((x) => x.startsWith('local cohort -'));
  const j = t.some((x) => x.includes('jackson'));
  const h = t.some((x) => x.includes('hillsdale') || x.includes('lenawee'));
  if (j && !h) return 'Jackson';
  if (h && !j) return 'Lenawee & Hillsdale';
  return null; // none, or both (ambiguous: leave for a human)
}

(async () => {
  const { ghl } = await import('../lib/ghl/client');
  const { listOpportunities } = await import('../lib/activities/sources/opportunityStage');
  const { getContact } = await import('../lib/ghl/contacts');
  const { readRecordFields } = await import('../lib/ghl/records');
  const c = ghl();

  console.log(APPLY ? 'MODE: APPLY\n' : 'MODE: DRY RUN (pass --apply to write)\n');
  const opps: any[] = await listOpportunities(PIPELINE_ID, c);
  console.log(`${opps.length} opportunities in LOCAL Fellows Bootcamp\n`);

  const rows: any[] = [];
  const tally: Record<string, number> = {};
  for (const o of opps) {
    const row: any = { id: o.id, name: o.name, stage: o.pipelineStageId, status: o.status };
    const existing = (o.customFields ?? []).find((f: any) => f.id === FIELD_ID);
    const existingVal = existing?.fieldValueString ?? existing?.fieldValue ?? existing?.value;
    if (existingVal) { row.outcome = 'already-set'; row.cohort = existingVal; rows.push(row); tally[row.outcome] = (tally[row.outcome] ?? 0) + 1; continue; }

    // The opportunity's own company link first, else the contact's company.
    let companyId: string | undefined = (o.relations ?? []).find((r: any) => r.objectKey === 'business')?.recordId;
    if (!companyId && o.contactId) companyId = ((await getContact(o.contactId, c).catch(() => null)) as any)?.businessId;
    row.companyId = companyId ?? null;
    if (!companyId) { row.outcome = 'no-company'; }
    else {
      const rec = await readRecordFields('business', companyId, c).catch((e) => { row.error = String(e?.message ?? e); return null; });
      row.company = rec?.get('name') ?? null;
      row.county = rec?.get('county') ?? null;
      let cohort = cohortForCounty(row.county);
      row.basis = cohort ? 'county' : undefined;
      if (rec && !cohort) {
        let tags = o.contact?.tags;
        if (!tags && o.contactId) tags = ((await getContact(o.contactId, c).catch(() => null)) as any)?.tags;
        cohort = cohortForTags(tags);
        if (cohort) row.basis = 'cohort-tag';
        else row.tags = (tags ?? []).filter((x: string) => String(x).toLowerCase().startsWith('local cohort'));
      }
      if (!rec) row.outcome = 'company-read-failed';
      else if (!cohort) row.outcome = row.county ? 'county-not-local' : 'no-county';
      else {
        row.cohort = cohort;
        if (!APPLY) row.outcome = 'would-set';
        else {
          try {
            await c.request({ method: 'PUT', path: `/opportunities/${o.id}`, autoLocation: false, body: { customFields: [{ id: FIELD_ID, field_value: cohort }] } });
            const back: any = await c.request({ path: `/opportunities/${o.id}`, autoLocation: false });
            const f = ((back.opportunity ?? back).customFields ?? []).find((x: any) => x.id === FIELD_ID);
            const v = f?.fieldValueString ?? f?.fieldValue ?? f?.value;
            row.outcome = v === cohort ? 'set' : 'set-not-verified';
            row.readBack = v ?? null;
          } catch (e: any) { row.outcome = 'write-failed'; row.error = String(e?.message ?? e); }
        }
      }
    }
    tally[row.outcome] = (tally[row.outcome] ?? 0) + 1;
    rows.push(row);
    console.log(`  ${String(row.outcome).padEnd(16)} ${String(row.basis ?? '').padEnd(11)} ${String(row.cohort ?? '').padEnd(20)} ${String(row.county ?? '').padEnd(28)} ${String(o.name ?? o.id).slice(0, 40)}`);
  }

  const byCohort: Record<string, number> = {};
  for (const r of rows) if (r.cohort) byCohort[r.cohort] = (byCohort[r.cohort] ?? 0) + 1;
  console.log('\nOutcomes:', tally);
  console.log('By cohort:', byCohort);
  mkdirSync('reports', { recursive: true });
  writeFileSync('reports/local-cohort-backfill.json', JSON.stringify({ apply: APPLY, tally, byCohort, rows }, null, 2));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
