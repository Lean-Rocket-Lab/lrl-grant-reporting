// pages/api/company-changed.ts — a company's scoring answers were edited directly.
//
// Called by the website's Readiness Check page AFTER it has written a client's updated answers onto
// the company record. Rescores the company, then pushes the company's state down to its contacts so
// a stale contact can't overwrite the save on its next change. See lib/sync/companyChanged.ts.
//
// This is a webhook RECEIVER, not a public page: the app still has zero public routes (middleware.ts).
// Auth: shared secret in the `x-webhook-secret` header vs COMPANY_CHANGED_WEBHOOK_SECRET — its own
// secret, deliberately not SYNC_WEBHOOK_SECRET, so the website never holds the key to /api/sync/up.
// Header only (no `?secret=`): this caller is our own code, there is no reason to put it in a URL.
//
// Body: { companyId, contactId?, changes?: [{ field, from, to }] }. A GHL Custom Webhook, which can't
// insert the company id, may instead send { companyName, companyWebsite?, companyPostalCode? }; the
// company is then found by those (lib/webhooks/companyId.ts). `changes` is what the client
// edited; it is only written to the change log (the page already saved it to GHL).
//
// Responds 202 immediately and finishes in the background, like /api/sync/up (a scoring run is one
// Sonnet call and takes longer than a caller should wait). `?dryRun=1` / `?sync=1` run synchronously.

import type { NextApiRequest, NextApiResponse } from 'next';
import { applyCompanyChange } from '@/lib/sync/companyChanged';
import { readRecordFields } from '@/lib/ghl/records';
import { logChange } from '@/lib/audit/log';
import type { ChangeLogFieldChange } from '@/lib/audit/types';
import { withRun, newRunId } from '@/lib/audit/context';
import { ackAndRun, wantsAsync } from '@/lib/webhooks/fastAck';
import { findCompanyId, describeBody, findCompanyDetails, findCompanyByDetails } from '@/lib/webhooks/companyId';
import { ghl } from '@/lib/ghl/client';

const ID = /^[A-Za-z0-9]{10,40}$/;

function cleanChanges(raw: unknown): ChangeLogFieldChange[] {
  if (!Array.isArray(raw)) return [];
  const out: ChangeLogFieldChange[] = [];
  for (const c of raw.slice(0, 40)) {
    if (!c || typeof c !== 'object') continue;
    const field = (c as any).field;
    if (typeof field !== 'string' || !/^[a-z0-9_.]{1,80}$/i.test(field)) continue;
    out.push({ field, from: (c as any).from, to: (c as any).to });
  }
  return out;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const secret = process.env.COMPANY_CHANGED_WEBHOOK_SECRET;
  const provided = req.headers['x-webhook-secret'] as string | undefined;
  if (!secret || provided !== secret) return res.status(401).json({ error: 'unauthorized' });

  const b: any = typeof req.body === 'object' && req.body ? req.body : {};
  let companyId = findCompanyId(req.body, req.query as Record<string, unknown>);
  if (!companyId) {
    // GHL's value picker can't insert the company's id, so its webhook sends name/website/ZIP.
    const details = findCompanyDetails(req.body);
    const m = await findCompanyByDetails(details, ghl()).catch((e: any) => ({ error: e?.message ?? 'lookup failed', matches: 0 }));
    if ('id' in m) {
      companyId = m.id;
    } else {
      console.warn(`company-changed: no company id in delivery and lookup failed: ${m.error} (content-type ${req.headers['content-type'] ?? 'none'}; body ${describeBody(req.body)})`);
      return res.status(400).json({ error: `companyId required (${m.error})`, matches: m.matches, received: describeBody(req.body) });
    }
  }
  const contactId = typeof b.contactId === 'string' && ID.test(b.contactId) ? b.contactId : undefined;
  const changes = cleanChanges(b.changes);
  const dryRun = req.query.dryRun === '1' || b.dryRun === true;

  const runWork = async () =>
    withRun({ runId: newRunId(), trigger: `webhook:company-changed${dryRun ? ':dryrun' : ''}` }, async () => {
      // Record what the client changed, before anything derived from it is written.
      if (changes.length) {
        let label = companyId;
        try {
          const rf = await readRecordFields('business', companyId);
          label = String(rf.get('business.name') ?? rf.get('name') ?? companyId);
        } catch { /* label is best-effort */ }
        await logChange({
          objectType: 'business',
          recordId: companyId,
          recordLabel: label,
          actorKind: 'staff',
          actorName: contactId ? `readiness-check:contact:${contactId}` : 'readiness-check',
          action: 'update',
          changes,
          method: 'client-form',
          applied: !dryRun,
        }).catch((e) => console.error('company-changed: change log write failed', e));
      }
      const r = await applyCompanyChange(companyId, { apply: !dryRun });
      return { ok: true, dryRun, ...r };
    });

  if (!wantsAsync(req)) {
    try {
      return res.status(200).json(await runWork());
    } catch (e: any) {
      return res.status(500).json({ error: e?.message ?? 'company-changed failed' });
    }
  }

  ackAndRun(res, runWork, { label: 'company-changed', detail: { companyId, dryRun } });
  return;
}
