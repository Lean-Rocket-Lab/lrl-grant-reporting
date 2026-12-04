import { describe, it, expect, vi } from 'vitest';

vi.mock('../../enrichment/onCompanyChange', () => ({ enrichCompanyOnChange: vi.fn(async () => ({ applied: 2, skipped: 0, fields: ['county', 'geo_disadvantaged'], ranGeo: true })) }));
vi.mock('../../stage/trigger', () => ({ runStageScoreTrigger: vi.fn(async () => ({ scored: true })) }));
vi.mock('../orchestrate', () => ({ COMPANY_TO_CONTACTS_SLUG: 'co2c', loadPushConnection: vi.fn(async () => ({ slug: 'co2c' })) }));
vi.mock('../apply', () => ({ syncConnection: vi.fn(async () => ({ counterpartCount: 1, forward: [] })) }));
vi.mock('../../ghl/client', () => ({ ghl: () => ({}) }));

import { applyCompanyChange } from '../companyChanged';
import { enrichCompanyOnChange } from '../../enrichment/onCompanyChange';
import { runStageScoreTrigger } from '../../stage/trigger';

describe('applyCompanyChange', () => {
  it('enriches the company, then scores it', async () => {
    const order: string[] = [];
    vi.mocked(enrichCompanyOnChange).mockImplementationOnce(async () => { order.push('enrich'); return null; });
    vi.mocked(runStageScoreTrigger).mockImplementationOnce(async () => { order.push('score'); return {} as any; });
    const r = await applyCompanyChange('co1', { apply: true, client: {} as any });
    expect(enrichCompanyOnChange).toHaveBeenCalledWith('co1', { apply: true, client: {} });
    expect(order).toEqual(['enrich', 'score']);
    expect(r.companyId).toBe('co1');
  });

  it('an enrichment failure does not stop scoring', async () => {
    vi.mocked(enrichCompanyOnChange).mockRejectedValueOnce(new Error('geocoder down'));
    const r = await applyCompanyChange('co1', { apply: true, client: {} as any });
    expect(r.enrich).toEqual({ error: 'geocoder down' });
    expect(runStageScoreTrigger).toHaveBeenCalled();
  });
});
