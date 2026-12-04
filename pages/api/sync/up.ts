// pages/api/sync/up.ts — real-time UP-sync webhook.
//
// GHL "Contact Changed" workflow -> Webhook action POSTs { contactId } here. We push the
// contact's mapped fields UP to its company (equality-guarded); if the company actually
// changed, we fan the new state DOWN to the company's other contacts (roster from the
// associations graph). Both directions are equality-guarded, so it's idempotent and can't
// ping-pong.
//
// Auth: shared secret in the `x-webhook-secret` header (or `?secret=`), compared to
// SYNC_WEBHOOK_SECRET. Configure the GHL webhook body as e.g. { "contactId": "{{contact.id}}" }.
// Add `?dryRun=1` to preview writes without applying.
//
// RESPONDS 202 IMMEDIATELY and finishes the work in the background (2026-08-18). This handler does a
// lot per contact change and measured 7.4–17.7s end to end — far beyond GHL's webhook timeout, so
// every contact change logged a FAILURE, hundreds piled up, and GHL flagged the workflow "Needs
// Review" and stopped running it. Real-time sync had silently stopped. See lib/webhooks/fastAck.ts.
// `?dryRun=1` and `?sync=1` still run synchronously and return the full result.

import type { NextApiRequest, NextApiResponse } from 'next';
import { getCatalogs } from '@/lib/ghl/catalogCache';
import { applyContactChange } from '@/lib/sync/orchestrate';
import { enrichCompanyOnChange } from '@/lib/enrichment/onCompanyChange';
import { runStageScoreTrigger } from '@/lib/stage/trigger';
import { withRun, newRunId } from '@/lib/audit/context';
import { ackAndRun, wantsAsync } from '@/lib/webhooks/fastAck';

function extractContactId(req: NextApiRequest): string | undefined {
  const b: any = req.body ?? {};
  return (
    b.contactId || b.contact_id || b.id ||
    b.contact?.id ||
    (req.query.contactId as string) || (req.query.contact_id as string)
  );
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const secret = process.env.SYNC_WEBHOOK_SECRET;
  const provided = (req.headers['x-webhook-secret'] as string) || (req.query.secret as string);
  if (!secret || provided !== secret) return res.status(401).json({ error: 'unauthorized' });

  const contactId = extractContactId(req);
  if (!contactId) return res.status(400).json({ error: 'contactId required' });
  const dryRun = req.query.dryRun === '1' || (req.body && req.body.dryRun === true);

  // Tag every change this webhook fans out (sync/enrich/score across GHL + Wix) with one run id, so
  // the change log can show the whole cascade as a single traceable event.
  const runWork = async () =>
    withRun({ runId: newRunId(), trigger: `webhook:contact-changed${dryRun ? ':dryrun' : ''}` }, async () => {
  try {
    const catalogs = await getCatalogs();

    // Contact changed → push UP to its primary company; if the company changed, fan OUT down to all
    // its contacts. Equality-guarded end to end, so it's idempotent and can't ping-pong.
    const r = await applyContactChange(String(contactId), { apply: !dryRun });
    const companyId = r.companyId;
    const companyFieldsWritten = r.companyFieldsWritten;
    const fwd = r.up.forward[0];
    const upResp: Record<string, unknown> = { written: companyFieldsWritten, unchanged: fwd?.unchanged ?? 0, drift: fwd?.changes ?? [], skipped: fwd?.skipped ?? [], note: r.up.note };
    const downResp: Record<string, unknown> | null = r.down
      ? {
          contacts: r.down.counterpartCount,
          contactsChanged: r.down.forward.filter((f) => (dryRun ? f.changes.length : f.written.length) > 0).length,
          fieldsWritten: r.down.forward.reduce((n, f) => n + (dryRun ? f.changes.length : f.written.length), 0),
        }
      : null;

    // Real-time enrichment of the touched company (county, geo zone, NAICS, LARA). Gated on the
    // company's state; see lib/enrichment/onCompanyChange.ts. Non-fatal: never breaks the sync.
    const enrich = companyId
      ? await enrichCompanyOnChange(companyId, { apply: !dryRun, businessCatalog: catalogs.business })
      : null;

    // Client Stage scorer: (re)score the company and upsert today's Client Stage Tracking record.
    // Safe to call on every webhook — it gates on the company's STATE (scores on create / when the
    // scoring-input fingerprint changed; skips an unchanged re-fire with NO Claude call). Company-
    // scoped but triggered by the contact change. Non-fatal + isolated like the enrichers above.
    let stageScore: unknown = null;
    if (companyId) {
      try {
        stageScore = await runStageScoreTrigger(companyId, { apply: !dryRun, businessCatalog: catalogs.business });
      } catch (e: any) {
        stageScore = { error: e?.message ?? 'stage scoring failed' };
      }
    }

    // The contact → Team pipeline (contact readiness enrich + Wix Team sync) that used to run here was
    // retired 2026-10-30: Wix is gone and website profiles live on custom_objects.profiles.
    return { ok: true, dryRun, contactId, companyId, up: upResp, down: downResp, enrich, stageScore };
  } catch (e: any) {
    console.error('sync/up error:', e);
    // Rethrow so the caller decides how to surface it: a synchronous request gets a 500, an
    // already-acknowledged async run gets it logged (it cannot un-send the 202).
    throw e;
  }
    });

  // A human/script asking for the result waits for it; a GHL webhook must not.
  if (!wantsAsync(req)) {
    try {
      return res.status(200).json(await runWork());
    } catch (e: any) {
      return res.status(500).json({ error: e?.message ?? 'sync failed' });
    }
  }

  ackAndRun(res, runWork, { label: 'sync/up', detail: { contactId, dryRun } });
  return;
}
