// pages/api/forms/intake.ts — receiver for the website's new-client intake (lib/forms/intake.ts).
//
// Called server-to-server by leanrocketlab.org (never from a browser), so there is no CORS:
//     POST /api/forms/intake
//     header  x-webhook-secret: <INTAKE_WEBHOOK_SECRET, else COMPANY_CHANGED_WEBHOOK_SECRET>
//     body    { contact, company, agreement, attribution, turnstileToken, program? }
// `?sync=1` waits for the rescore and conversion report instead of finishing them after the response.
// `?dryRun=1` validates and reports what would match/write without writing anything.
//
// Bot check: when TURNSTILE_SECRET_KEY is set, the visitor's Turnstile token is verified here too, so
// the website can't be used as an open relay into GHL even if its secret leaked.
//
// Responses: 200 {ok:true,...} · 422 {ok:false, errors:[{field,message}]} the page shows next to the
// fields · 401 bad secret · 403 failed bot check · 500 GHL failure (the page should keep the answers
// and let the visitor retry).

import type { NextApiRequest, NextApiResponse } from 'next';
import { processIntake, type IntakeSubmission } from '@/lib/forms/intake';
import { withRun, newRunId } from '@/lib/audit/context';
import { timingSafeEqual } from '@/lib/security/hmac';
import { waitUntil } from '@vercel/functions';

// The rescore + down-push + conversion report run after the response (see DeferWork). This relies
// on Fluid Compute keeping the invocation alive, exactly like lib/webhooks/fastAck.ts; `?sync=1`
// waits for everything, as before.
const deferWork = (label: string, work: () => Promise<void>) => {
  const started = Date.now();
  waitUntil(
    work().then(
      () => console.log(`[intake] ${label} completed in ${Date.now() - started}ms`),
      (e) => console.error(`[intake] ${label} FAILED after ${Date.now() - started}ms:`, e?.stack ?? e),
    ),
  );
};

async function turnstileOk(token: unknown, ip: string | undefined): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return process.env.NODE_ENV !== 'production';
  if (typeof token !== 'string' || !token) return false;
  const body = new URLSearchParams({ secret, response: token, ...(ip ? { remoteip: ip } : {}) });
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    const j: any = await r.json();
    return j?.success === true;
  } catch {
    return false;
  }
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  // The website already holds COMPANY_CHANGED_WEBHOOK_SECRET for /api/company-changed; intake reuses it
  // unless INTAKE_WEBHOOK_SECRET is set to give this endpoint a key of its own.
  const secret = process.env.INTAKE_WEBHOOK_SECRET || process.env.COMPANY_CHANGED_WEBHOOK_SECRET;
  const provided = req.headers['x-webhook-secret'];
  if (!secret || typeof provided !== 'string' || !timingSafeEqual(provided, secret)) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const b: any = req.body ?? {};
  // Honeypot: a field people never see. Anything in it is a bot; answer as if it worked.
  if (typeof b.hp === 'string' && b.hp.trim()) return res.status(200).json({ ok: true });

  const ip = typeof b.visitorIp === 'string' ? b.visitorIp : undefined;
  if (!(await turnstileOk(b.turnstileToken, ip))) return res.status(403).json({ error: 'bot check failed' });

  const sub: IntakeSubmission = {
    contact: b.contact ?? {},
    company: b.company && typeof b.company === 'object' ? b.company : {},
    agreement: b.agreement,
    attribution: b.attribution && typeof b.attribution === 'object' ? b.attribution : undefined,
    program: typeof b.program === 'string' ? b.program : undefined,
    visitorIp: ip,
  };
  const dryRun = req.query.dryRun === '1' || b.dryRun === true;
  const wait = req.query.sync === '1';

  try {
    const result = await withRun({ runId: newRunId(), trigger: `webhook:intake${dryRun ? ':dryrun' : ''}` }, () =>
      processIntake(sub, { apply: !dryRun, ...(wait ? {} : { defer: deferWork }) }),
    );
    return res.status(result.ok ? 200 : 422).json({ ...result, dryRun });
  } catch (e: any) {
    console.error('intake error:', e);
    return res.status(500).json({ ok: false, error: e?.message ?? 'intake failed' });
  }
}
