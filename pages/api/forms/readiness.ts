// pages/api/forms/readiness.ts — receiver for the website's Readiness Check (lib/forms/readiness.ts).
//
// Called server-to-server by leanrocketlab.org (never from a browser):
//     POST /api/forms/readiness
//     header  x-webhook-secret: <COMPANY_CHANGED_WEBHOOK_SECRET>   (the key the website already holds)
//     body    { action: 'read', contactId, companyId? }
//           | { action: 'save', contactId, companyId?, answers: { <business field key>: value } }
// companyId is optional: without it the contact's primary company is used (links from GHL emails
// can only carry {{contact.id}}). With it, it must be that primary company.
// `?dryRun=1` on a save validates and reports what would change without writing.
//
// Responses:
//   read  200 { company }  (company.companyId is the company used) · 404 no such contact/company
//   save  200 { ok, changed, rescoring } · 404 pair doesn't check out · 422 { errors:[{field,message}] }
//   401 bad secret · 400 bad ids · 500 GHL failure
//
// A save rescores synchronously (one model call) so the page can say "re-scoring now" honestly.
// The rescore is best-effort: the answers are already saved when it runs.

import type { NextApiRequest, NextApiResponse } from 'next';
import { readReadiness, saveReadiness } from '@/lib/forms/readiness';
import { withRun, newRunId } from '@/lib/audit/context';
import { timingSafeEqual } from '@/lib/security/hmac';

const ID = /^[A-Za-z0-9]{10,40}$/;

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const secret = process.env.COMPANY_CHANGED_WEBHOOK_SECRET;
  const provided = req.headers['x-webhook-secret'];
  if (!secret || typeof provided !== 'string' || !timingSafeEqual(provided, secret)) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const b: any = req.body ?? {};
  const contactId = typeof b.contactId === 'string' ? b.contactId : '';
  const companyId = typeof b.companyId === 'string' ? b.companyId : '';
  if (!ID.test(contactId) || (companyId && !ID.test(companyId))) return res.status(400).json({ error: 'contactId required' });

  try {
    if (b.action === 'read') {
      const company = await readReadiness(contactId, companyId);
      return company ? res.status(200).json({ company }) : res.status(404).json({ error: 'not found' });
    }
    if (b.action === 'save') {
      const answers = b.answers && typeof b.answers === 'object' && !Array.isArray(b.answers) ? b.answers : {};
      const dryRun = req.query.dryRun === '1' || b.dryRun === true;
      const result = await withRun({ runId: newRunId(), trigger: `webhook:readiness${dryRun ? ':dryrun' : ''}` }, () =>
        saveReadiness(contactId, companyId, answers, { apply: !dryRun }),
      );
      if (result.reason === 'not-linked') return res.status(404).json({ ok: false, error: 'not found' });
      return res.status(result.ok ? 200 : 422).json({ ...result, dryRun });
    }
    return res.status(400).json({ error: "action must be 'read' or 'save'" });
  } catch (e: any) {
    console.error('readiness error:', e);
    return res.status(500).json({ ok: false, error: e?.message ?? 'readiness failed' });
  }
}
