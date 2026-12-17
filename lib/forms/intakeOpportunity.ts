// lib/forms/intakeOpportunity.ts — the opportunity a website intake opens in the intake pipeline.
//
// GHL workflows can create an opportunity but can't link it to a company, so the ops app does both:
// it creates the opportunity (primary contact = the submitter) and links it to the company through the
// standard Company <-> Opportunity association. This replaced the "Create Opportunity" step in the
// intake workflow (2026-12-04); the name, pipeline and stage match what that step created.
//
// Idempotent per contact: if the contact already has an open opportunity in the intake pipeline it is
// reused (and linked to the company) instead of opening a second one.

import type { GhlClient } from '../ghl/client';
import { createRelation, resolveAssociationId } from '../ghl/associations';

/** "New Client Intake" pipeline and its first stage. */
export const INTAKE_PIPELINE_ID = process.env.INTAKE_PIPELINE_ID || 'cVtiFjiPXoIqPEkmYG7j';
export const INTAKE_STAGE_ID = process.env.INTAKE_STAGE_ID || 'c172f9f6-b120-498d-ac72-6669e1dbe82c';
/** GHL's standard Company <-> Opportunity association (the one the opportunity's Company field uses). */
export const COMPANY_OPPORTUNITY_ASSOCIATION = 'BUSINESSES_OPPORTUNITIES_ASSOCIATION';

export interface IntakeOpportunityInput {
  contactId: string;
  companyId: string;
  contactName: string;
  companyName: string;
  source: string;
  /** Another pipeline and stage, for a program application (see PROGRAMS in ./intake). */
  pipeline?: { pipelineId: string; stageId: string };
  /** Opportunity custom fields to set, on a new opportunity AND on a reused one (e.g. LOCAL Cohort). */
  customFields?: Array<{ id: string; value: string }>;
}

export interface IntakeOpportunityResult {
  opportunityId: string;
  created: boolean;
  /** 'linked', 'already-linked', or why it couldn't be linked. */
  company: string;
}

/** "Test One from ZZ Test - FieldSense Ag" — the name the workflow step used. */
export function intakeOpportunityName(contactName: string, companyName: string): string {
  const who = contactName.replace(/\s+/g, ' ').trim() || 'New client';
  const company = companyName.replace(/\s+/g, ' ').trim();
  return company ? `${who} from ${company}` : who;
}

async function findOpenIntakeOpportunity(contactId: string, pipelineId: string, client: GhlClient): Promise<string | null> {
  const res = await client.request<any>({
    path: '/opportunities/search',
    params: { location_id: client.locationId, contact_id: contactId, pipeline_id: pipelineId, status: 'open', limit: 20 },
    autoLocation: false,
  });
  const opps: any[] = res?.opportunities ?? [];
  const match = opps.find((o) => o?.pipelineId === pipelineId && (o?.contactId ?? o?.contact?.id) === contactId);
  return match?.id ?? null;
}

export async function ensureIntakeOpportunity(input: IntakeOpportunityInput, client: GhlClient): Promise<IntakeOpportunityResult> {
  const pipelineId = input.pipeline?.pipelineId ?? INTAKE_PIPELINE_ID;
  const stageId = input.pipeline?.stageId ?? INTAKE_STAGE_ID;
  const customFields = (input.customFields ?? []).map((f) => ({ id: f.id, field_value: f.value }));
  let opportunityId = await findOpenIntakeOpportunity(input.contactId, pipelineId, client);
  let created = false;
  if (!opportunityId) {
    const res = await client.request<any>({
      method: 'POST',
      path: '/opportunities/',
      autoLocation: false,
      body: {
        locationId: client.locationId,
        pipelineId,
        pipelineStageId: stageId,
        contactId: input.contactId,
        name: intakeOpportunityName(input.contactName, input.companyName),
        status: 'open',
        source: input.source,
        ...(customFields.length ? { customFields } : {}),
      },
    });
    opportunityId = res?.opportunity?.id ?? res?.id ?? null;
    if (!opportunityId) throw new Error('Opportunity create returned no id');
    created = true;
  } else if (customFields.length) {
    // A reused opportunity gets the same fields, so a resubmission still lands in the right cohort.
    // Partial customFields writes leave the opportunity's other fields alone (verified 2026-11-20).
    await client.request<any>({
      method: 'PUT',
      path: `/opportunities/${opportunityId}`,
      autoLocation: false,
      body: { customFields },
    });
  }

  let company: string;
  const associationId = await resolveAssociationId(COMPANY_OPPORTUNITY_ASSOCIATION, client);
  if (!associationId) {
    company = `no ${COMPANY_OPPORTUNITY_ASSOCIATION} association in this location`;
  } else {
    try {
      await createRelation({ associationId, firstRecordId: input.companyId, secondRecordId: opportunityId }, client);
      company = 'linked';
    } catch (e: any) {
      // A repeat submission finds the relation already there; GHL answers that with a 4xx.
      const msg = String(e?.message ?? e);
      company = /already|exist|duplicate/i.test(msg) ? 'already-linked' : `link failed: ${msg.slice(0, 200)}`;
    }
  }
  return { opportunityId, created, company };
}
