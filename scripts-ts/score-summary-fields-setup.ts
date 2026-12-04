// scripts-ts/score-summary-fields-setup.ts — create the company fields the score summary writes
// (lib/stage/companySummary.ts) that don't exist yet: *_initial, *_advancement and the two dates.
// The *_current fields already exist and are only checked.
//
//   npx vite-node scripts-ts/score-summary-fields-setup.ts                  # DRY RUN, sandbox
//   npx vite-node scripts-ts/score-summary-fields-setup.ts --apply          # create in the sandbox
//   npx vite-node scripts-ts/score-summary-fields-setup.ts --live           # DRY RUN, live
//   npx vite-node scripts-ts/score-summary-fields-setup.ts --live --apply   # create in live (ask first)
//
// Targets the SANDBOX unless --live is passed, so a stray --apply can't touch the live account.
// Idempotent: every create is preceded by a catalog check, and a field that exists with a different
// type is reported, never changed.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

for (const l of (() => { try { return readFileSync(join(process.cwd(), '.env.local'), 'utf8'); } catch { return ''; } })().split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
process.env.GHL_TARGET = process.argv.includes('--live') ? 'live' : 'sandbox';
const APPLY = process.argv.includes('--apply');

/** `anchor`: an existing field whose folder the new field joins (matches the live layout). */
type Spec = { key: string; name: string; type: string; anchor: string };

/** New company fields. Numbers, so GHL smart lists and emails can filter and compare them. */
export const NEW_FIELDS: Spec[] = [
  { key: 'trl_initial', name: '[AI] TRL Initial', type: 'NUMERICAL', anchor: 'trl_current' },
  { key: 'mrl_initial', name: '[AI] MRL Initial', type: 'NUMERICAL', anchor: 'trl_current' },
  { key: 'crl_initial', name: '[AI] CRL Initial', type: 'NUMERICAL', anchor: 'trl_current' },
  { key: 'msrl_initial', name: 'MSRL Initial', type: 'NUMERICAL', anchor: 'msrl_current' },
  { key: 'trl_advancement', name: '[AI] TRL Advancement', type: 'NUMERICAL', anchor: 'trl_current' },
  { key: 'mrl_advancement', name: '[AI] MRL Advancement', type: 'NUMERICAL', anchor: 'trl_current' },
  { key: 'crl_advancement', name: '[AI] CRL Advancement', type: 'NUMERICAL', anchor: 'trl_current' },
  { key: 'msrl_advancement', name: 'MSRL Advancement', type: 'NUMERICAL', anchor: 'msrl_current' },
  { key: 'date_of_initial_assessment', name: '[AI] Date of Initial Assessment', type: 'DATE', anchor: 'trl_current' },
  { key: 'latest_rescore_date', name: '[AI] Latest Rescore Date', type: 'DATE', anchor: 'trl_current' },
];

/** Already in live GHL; reported so a sandbox that lacks them is obvious. */
const EXISTING_FIELDS = [
  'trl_current', 'mrl_current', 'crl_current', 'msrl_current', 'msrl_demand_current', 'msrl_model_current',
  'msrl_operations_current', 'msrl_path_current', 'msrl_label_current', 'msrl_next_milestone_current',
  'latest_tech_stage_rationale',
];

const FOLDER = 'Client Scores';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { ghl } = await import('../lib/ghl/client');
  const { createObjectField } = await import('../lib/ghl/customFields');
  const c = ghl();
  console.log(`${APPLY ? 'APPLY' : 'DRY RUN'} · target=${process.env.GHL_TARGET} · location ${c.locationId}\n`);

  const cat = await c.request<any>({ path: '/custom-fields/object-key/business' });
  const fields: any[] = cat.fields ?? [];
  const byBare = new Map<string, any>(fields.map((f): [string, any] => [String(String(f.fieldKey).split('.').pop()), f]));

  for (const k of EXISTING_FIELDS) console.log(`  ${byBare.has(k) ? 'exists ' : 'MISSING'}  ${k}`);
  console.log('');

  // Each new field joins the folder of its matching *_current field (tech scores in "Business Stage
  // Tracking", MSRL in "Main Street Readiness (MSRL)" on live); a "Client Scores" folder is the fallback.
  // GHL's API can't set a field's position, so the order inside a folder is arranged in the GHL UI.
  let parentId: string | undefined;
  if (!byBare.get('trl_current')?.parentId) {
    const existing = (cat.folders ?? []).find((f: any) => f.name === FOLDER);
    if (existing) parentId = existing.id;
    else if (!APPLY) console.log(`  CREATE   folder "${FOLDER}"`);
    else {
      const r = await c.request<any>({ method: 'POST', path: '/custom-fields/folder/', autoLocation: false,
        body: { locationId: c.locationId, objectKey: 'business', name: FOLDER } });
      parentId = (r.folder ?? r).id;
      console.log(`  CREATED  folder "${FOLDER}" ${parentId}`);
    }
  }

  for (const f of NEW_FIELDS) {
    const ex = byBare.get(f.key);
    if (ex) {
      console.log(`  exists   ${f.key}${ex.dataType !== f.type ? `  !! is ${ex.dataType}, spec ${f.type}` : ''}`);
      continue;
    }
    if (!APPLY) { console.log(`  CREATE   ${f.key} ${f.type}`); continue; }
    const folder = byBare.get(f.anchor)?.parentId ?? parentId;
    if (!folder) { console.log(`  !! no folder to place ${f.key} in`); continue; }
    try {
      const id = await createObjectField({ objectKey: 'business', parentId: folder, bareKey: f.key, name: f.name, dataType: f.type, showInForms: false }, c);
      console.log(`  CREATED  ${f.key} ${id}`);
    } catch (e: any) {
      console.log(`  FAILED   ${f.key}: ${e?.message ?? e} ${JSON.stringify(e?.body ?? '')}`);
    }
    await sleep(350);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
