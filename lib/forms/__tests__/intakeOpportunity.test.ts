import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../ghl/associations', () => ({
  resolveAssociationId: vi.fn(async () => 'ASSOC'),
  createRelation: vi.fn(async () => ({})),
}));

import { createRelation, resolveAssociationId } from '../../ghl/associations';
import { ensureIntakeOpportunity, intakeOpportunityName, INTAKE_PIPELINE_ID, INTAKE_STAGE_ID } from '../intakeOpportunity';

const input = { contactId: 'C1', companyId: 'B1', contactName: 'Test  One', companyName: 'ZZ Test - FieldSense Ag', source: 'Website intake' };

const fakeClient = (existing: any[] = []) => {
  const calls: any[] = [];
  return {
    calls,
    locationId: 'loc1',
    request: vi.fn(async (opts: any) => {
      calls.push(opts);
      if (opts.path === '/opportunities/search') return { opportunities: existing };
      if (opts.path === '/opportunities/' && opts.method === 'POST') return { opportunity: { id: 'NEWOPP' } };
      if (opts.method === 'PUT' && String(opts.path).startsWith('/opportunities/')) return { opportunity: { id: opts.path.split('/')[2] } };
      throw new Error(`unexpected ${opts.method ?? 'GET'} ${opts.path}`);
    }),
  } as any;
};

describe('intakeOpportunityName', () => {
  it('matches the workflow naming', () => {
    expect(intakeOpportunityName('Test  One', ' ZZ Test - FieldSense Ag ')).toBe('Test One from ZZ Test - FieldSense Ag');
    expect(intakeOpportunityName('Ada Lovelace', '')).toBe('Ada Lovelace');
  });
});

describe('ensureIntakeOpportunity', () => {
  beforeEach(() => {
    vi.mocked(createRelation).mockReset().mockResolvedValue({});
    vi.mocked(resolveAssociationId).mockReset().mockResolvedValue('ASSOC');
  });

  it('creates the opportunity in the intake pipeline and links the company', async () => {
    const c = fakeClient();
    const r = await ensureIntakeOpportunity(input, c);
    expect(r).toEqual({ opportunityId: 'NEWOPP', created: true, company: 'linked' });
    const post = c.calls.find((x: any) => x.method === 'POST');
    expect(post.body).toMatchObject({
      pipelineId: INTAKE_PIPELINE_ID, pipelineStageId: INTAKE_STAGE_ID, contactId: 'C1',
      name: 'Test One from ZZ Test - FieldSense Ag', status: 'open', source: 'Website intake', locationId: 'loc1',
    });
    expect(createRelation).toHaveBeenCalledWith({ associationId: 'ASSOC', firstRecordId: 'B1', secondRecordId: 'NEWOPP' }, c);
  });

  it("opens a program application in the program's pipeline, ignoring an open intake opportunity", async () => {
    const c = fakeClient([{ id: 'OLD', pipelineId: INTAKE_PIPELINE_ID, contactId: 'C1' }]);
    const r = await ensureIntakeOpportunity({ ...input, pipeline: { pipelineId: 'P2', stageId: 'S2' } }, c);
    expect(r).toMatchObject({ opportunityId: 'NEWOPP', created: true });
    const search = c.calls.find((x: any) => x.path === '/opportunities/search');
    expect(search.params.pipeline_id).toBe('P2');
    const post = c.calls.find((x: any) => x.method === 'POST');
    expect(post.body).toMatchObject({ pipelineId: 'P2', pipelineStageId: 'S2', contactId: 'C1' });
  });

  it('reuses an open intake opportunity for the same contact instead of opening another', async () => {
    const c = fakeClient([{ id: 'OLD', pipelineId: INTAKE_PIPELINE_ID, contactId: 'C1' }]);
    const r = await ensureIntakeOpportunity(input, c);
    expect(r.opportunityId).toBe('OLD');
    expect(r.created).toBe(false);
    expect(c.calls.some((x: any) => x.method === 'POST')).toBe(false);
  });

  it('sets custom fields on a new opportunity (LOCAL Cohort)', async () => {
    const c = fakeClient();
    await ensureIntakeOpportunity({ ...input, pipeline: { pipelineId: 'P2', stageId: 'S2' }, customFields: [{ id: 'F1', value: 'Hillsdale' }] }, c);
    const post = c.calls.find((x: any) => x.method === 'POST');
    expect(post.body.customFields).toEqual([{ id: 'F1', field_value: 'Hillsdale' }]);
  });

  it('sets the same custom fields on a reused opportunity', async () => {
    const c = fakeClient([{ id: 'OLD', pipelineId: 'P2', contactId: 'C1' }]);
    const r = await ensureIntakeOpportunity({ ...input, pipeline: { pipelineId: 'P2', stageId: 'S2' }, customFields: [{ id: 'F1', value: 'Hillsdale' }] }, c);
    expect(r).toMatchObject({ opportunityId: 'OLD', created: false });
    const put = c.calls.find((x: any) => x.method === 'PUT');
    expect(put).toMatchObject({ path: '/opportunities/OLD', body: { customFields: [{ id: 'F1', field_value: 'Hillsdale' }] } });
  });

  it('sends no customFields when there are none', async () => {
    const c = fakeClient([{ id: 'OLD', pipelineId: INTAKE_PIPELINE_ID, contactId: 'C1' }]);
    await ensureIntakeOpportunity(input, c);
    expect(c.calls.some((x: any) => x.method === 'PUT')).toBe(false);
  });

  it('reports an existing company link as already linked', async () => {
    vi.mocked(createRelation).mockRejectedValueOnce(new Error('GHL 400: relation already exists'));
    const r = await ensureIntakeOpportunity(input, fakeClient());
    expect(r.company).toBe('already-linked');
  });

  it('says so when the location has no company-opportunity association', async () => {
    vi.mocked(resolveAssociationId).mockResolvedValueOnce(null);
    const r = await ensureIntakeOpportunity(input, fakeClient());
    expect(r.company).toMatch(/no BUSINESSES_OPPORTUNITIES_ASSOCIATION/);
    expect(createRelation).not.toHaveBeenCalled();
  });
});
