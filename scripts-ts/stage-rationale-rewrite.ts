// scripts-ts/stage-rationale-rewrite.ts — one-off: rewrite the rationale on existing Client Stage
// records (custom_objects.business_stage) into the client-facing voice (lib/stage/clientVoice.ts), so
// older records read right in the client portal. Language only; no score changes. Zach, 2026-12-17.
//
//   npx vite-node scripts-ts/stage-rationale-rewrite.ts                       # PREVIEW (writes nothing to GHL)
//   npx vite-node scripts-ts/stage-rationale-rewrite.ts --limit 5             # preview the 5 newest only
//   npx vite-node scripts-ts/stage-rationale-rewrite.ts --apply --yes --from reports/stage_rationale_preview.json
//
// PREVIEW writes:
//   reports/stage_rationale_backup.json   every record's id, name and ORIGINAL stage_rationale (the backup)
//   reports/stage_rationale_preview.json  before/after per record, plus problems and test-record flags
// APPLY writes exactly the "after" text from a preview file (what was reviewed is what lands), and only
// when the record's current rationale still equals the preview's "before" (a re-score since the preview
// wins). It then refreshes the company's latest_tech_stage_rationale through the score summary.
// Options: --ids a,b (only these records), --exclude a,b (skip these), --concurrency n (default 3).
// Runs in .github/workflows/stage-rationale-rewrite.yml (manual dispatch).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
for (const l of (() => { try { return readFileSync(join(process.cwd(), '.env.local'), 'utf8'); } catch { return ''; } })().split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const list = (name: string): Set<string> => new Set((arg(name) ?? '').split(',').map((s) => s.trim()).filter(Boolean));

/** Names that look like test or demo records. Flagged in the preview for a human to decide; never skipped silently. */
const TEST_NAME = /\b(test|testing|sample|demo|dummy|fake|example)\b|^zz\b|zzz|asdf/i;

interface PreviewRow {
  id: string;
  name: string;
  companyId: string | null;
  rescoreDate: string | null;
  createdAt: string | null;
  testSuspect: boolean;
  before: string;
  after: string | null;
  problems: string[];
}

async function pool<T>(items: T[], n: number, fn: (t: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, n) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  }));
}

(async () => {
  const apply = process.argv.includes('--apply');
  if (apply && !process.argv.includes('--yes')) {
    console.error('Refusing to APPLY without --yes. This overwrites stage_rationale on Client Stage records in GHL.');
    process.exit(1);
  }
  const { ghl } = await import('../lib/ghl/client');
  const { searchAllRecords } = await import('../lib/stage/portfolio');
  const { STAGE_OBJECT, getStageAssociationId } = await import('../lib/stage/priorAssessment');
  const client = ghl();
  const only = list('--ids');
  const exclude = list('--exclude');
  const concurrency = Number(arg('--concurrency') ?? 3);
  const outDir = join(process.cwd(), 'reports');
  mkdirSync(outDir, { recursive: true });

  if (!apply) {
    const { isClientFacing } = await import('../lib/stage/clientVoice');
    const { rewriteRationale } = await import('../lib/stage/rewriteRationale');
    const records = await searchAllRecords(STAGE_OBJECT, client);
    // The backup is every record, rewritten or not, taken before anything else happens.
    const backup = records.map((r: any) => ({
      id: r.id, name: r.properties?.name ?? null, rescore_date: r.properties?.rescore_date ?? null,
      createdAt: r.createdAt ?? null, stage_rationale: r.properties?.stage_rationale ?? null,
    }));
    writeFileSync(join(outDir, 'stage_rationale_backup.json'), JSON.stringify({ takenAt: new Date().toISOString(), records: backup }, null, 1));
    console.log(`Backup: ${backup.length} records → reports/stage_rationale_backup.json`);

    let todo = records
      .filter((r: any) => String(r.properties?.stage_rationale ?? '').trim())
      .filter((r: any) => !isClientFacing(r.properties.stage_rationale))
      .filter((r: any) => (only.size ? only.has(r.id) : true) && !exclude.has(r.id))
      .sort((a: any, b: any) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const limit = Number(arg('--limit') ?? 0);
    if (limit > 0) todo = todo.slice(0, limit);
    console.log(`${records.length} records; ${todo.length} to rewrite`);

    const rows: PreviewRow[] = new Array(todo.length);
    await pool(todo, concurrency, async (r: any, i) => {
      const name = String(r.properties?.name ?? r.id);
      const company = name.split(' — ')[0];
      const before = String(r.properties.stage_rationale);
      let res: { after: string | null; problems: string[] };
      try { res = await rewriteRationale(before, company); } catch (e: any) { res = { after: null, problems: [String(e?.message ?? e).slice(0, 300)] }; }
      rows[i] = {
        id: r.id, name,
        companyId: r.relations?.find((x: any) => x?.objectKey === 'business')?.recordId ?? null,
        rescoreDate: r.properties?.rescore_date ?? null, createdAt: r.createdAt ?? null,
        testSuspect: TEST_NAME.test(name), before, after: res.after, problems: res.problems,
      };
      console.log(`${i + 1}/${todo.length} ${res.after ? 'ok  ' : 'FAIL'} ${name}${res.problems.length ? ' — ' + res.problems.join('; ') : ''}`);
    });
    writeFileSync(join(outDir, 'stage_rationale_preview.json'), JSON.stringify({ createdAt: new Date().toISOString(), rows }, null, 1));
    const failed = rows.filter((r) => !r.after).length;
    const tests = rows.filter((r) => r.testSuspect).map((r) => `${r.id} ${r.name}`);
    console.log(`PREVIEW: ${rows.length - failed} rewritten, ${failed} refused by the checks, ${tests.length} look like test records`);
    for (const t of tests) console.log('TEST?', t);
    process.exit(0);
  }

  // ── APPLY from a reviewed preview ──────────────────────────────────────────────────────────────
  const from = arg('--from');
  if (!from) { console.error('--apply needs --from <preview.json>'); process.exit(1); }
  const preview = JSON.parse(readFileSync(from, 'utf8')) as { rows: PreviewRow[] };
  const { getCatalog } = await import('../lib/ghl/catalogCache');
  const { writeRecordFields } = await import('../lib/ghl/writeRecord');
  const { updateCompanyScoreSummary } = await import('../lib/stage/companySummary');
  const { logChange } = await import('../lib/audit/log');
  const catalog = await getCatalog(STAGE_OBJECT, { client });
  const assocId = await getStageAssociationId(client);

  const rows = preview.rows.filter((r) => r.after && (only.size ? only.has(r.id) : true) && !exclude.has(r.id));
  const results: Array<{ id: string; name: string; status: string; error?: string }> = [];
  const companies = new Set<string>();
  await pool(rows, concurrency, async (r) => {
    try {
      const cur = await client.request<any>({ path: `/objects/${STAGE_OBJECT}/records/${r.id}` });
      const now = String((cur.record ?? cur)?.properties?.stage_rationale ?? '');
      if (now.trim() !== r.before.trim()) { results.push({ id: r.id, name: r.name, status: 'skipped: changed since preview' }); return; }
      await writeRecordFields(STAGE_OBJECT, r.id, { stage_rationale: r.after }, catalog, client);
      await logChange({
        objectType: STAGE_OBJECT, recordId: r.id, recordLabel: r.name, actorKind: 'enricher', actorName: 'stage-rationale-rewrite',
        action: 'update', changes: [{ field: 'stage_rationale', from: r.before, to: r.after }],
        rationale: 'Rewritten in client-facing language (no score change)', applied: true,
      }).catch(() => {});
      if (r.companyId) companies.add(r.companyId);
      results.push({ id: r.id, name: r.name, status: 'written' });
    } catch (e: any) {
      results.push({ id: r.id, name: r.name, status: 'error', error: String(e?.message ?? e).slice(0, 300) });
    }
  });
  // Refresh each touched company's latest rationale (and nothing else changes: same records, same scores).
  const summaryErrors: string[] = [];
  await pool(Array.from(companies), concurrency, async (companyId) => {
    try { await updateCompanyScoreSummary(companyId, { apply: true, client, assocId }); }
    catch (e: any) { summaryErrors.push(`${companyId}: ${String(e?.message ?? e).slice(0, 200)}`); }
  });
  writeFileSync(join(outDir, 'stage_rationale_apply.json'), JSON.stringify({ results, summaryErrors }, null, 1));
  const count = (s: string) => results.filter((x) => x.status.startsWith(s)).length;
  console.log(`APPLIED: ${count('written')} written, ${count('skipped')} skipped (changed since preview), ${count('error')} errors; ` +
    `${companies.size} company summaries refreshed, ${summaryErrors.length} summary errors`);
  for (const e of results.filter((x) => x.status === 'error').slice(0, 20)) console.log('ERROR', e.id, e.name, e.error);
  process.exit(count('error') ? 1 : 0);
})();
