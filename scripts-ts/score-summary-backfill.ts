// scripts-ts/score-summary-backfill.ts — recompute every scored company's score summary
// (lib/stage/companySummary.ts) from its Client Stage Tracking history.
//
//   npx vite-node scripts-ts/score-summary-backfill.ts                       # DRY RUN, sandbox
//   npx vite-node scripts-ts/score-summary-backfill.ts --apply               # write, sandbox
//   npx vite-node scripts-ts/score-summary-backfill.ts --live                # DRY RUN, live
//   npx vite-node scripts-ts/score-summary-backfill.ts --live --apply        # write, live (ask first)
//   ... --only <companyId,companyId>   --limit <n>
//
// Targets the SANDBOX unless --live is passed. Only changed values are written, so a re-run is a no-op.
// Contacts are never touched.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

for (const l of (() => { try { return readFileSync(join(process.cwd(), '.env.local'), 'utf8'); } catch { return ''; } })().split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
process.env.GHL_TARGET = process.argv.includes('--live') ? 'live' : 'sandbox';
const APPLY = process.argv.includes('--apply');
const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; };

async function main() {
  const { ghl } = await import('../lib/ghl/client');
  const { listAllBusinesses } = await import('../lib/ghl/businesses');
  const { getStageAssociationId } = await import('../lib/stage/priorAssessment');
  const { updateCompanyScoreSummary } = await import('../lib/stage/companySummary');
  const { withRun, newRunId } = await import('../lib/audit/context');

  const client = ghl();
  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'} · target=${process.env.GHL_TARGET} · location ${client.locationId}\n`);
  const assocId = await getStageAssociationId(client);
  if (!assocId) throw new Error('company_business_stage association not found on this location');

  const only = arg('only')?.split(',').map((s) => s.trim()).filter(Boolean);
  const limit = arg('limit') ? Number(arg('limit')) : undefined;
  let companies = only ? only.map((id) => ({ id, name: id })) : await listAllBusinesses(client);
  if (limit) companies = companies.slice(0, limit);

  const stats = { companies: companies.length, scored: 0, changed: 0, fields: 0, errors: 0 };
  const skippedKeys = new Set<string>();
  await withRun({ runId: newRunId(), trigger: 'batch:score-summary-backfill' }, async () => {
    for (const co of companies) {
      try {
        const r = await updateCompanyScoreSummary(co.id, { apply: APPLY, client, assocId });
        if (!r.ran) continue;
        stats.scored++;
        for (const s of r.skipped ?? []) skippedKeys.add(`${s.key} (${s.reason})`);
        if (r.changes?.length) {
          stats.changed++;
          stats.fields += r.changes.length;
          console.log(`${(co as any).name ?? co.id} [${co.id}] · ${r.records} records`);
          for (const ch of r.changes) console.log(`    ${ch.field}: ${JSON.stringify(ch.from)} → ${JSON.stringify(ch.to)}`);
        }
      } catch (e: any) {
        stats.errors++;
        console.warn(`  ⚠️  ${co.id}: ${e?.message ?? e}`);
      }
    }
  });

  if (skippedKeys.size) console.log(`\nSkipped: ${Array.from(skippedKeys).join(', ')}`);
  console.log(`\n${JSON.stringify(stats)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
