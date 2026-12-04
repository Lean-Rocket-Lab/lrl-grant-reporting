import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../priorAssessment', () => ({
  STAGE_OBJECT: 'custom_objects.business_stage',
  getStageAssociationId: vi.fn(async () => 'assoc1'),
  stageRecordIds: vi.fn(),
}));
vi.mock('../../ghl/catalogCache', () => ({ getCatalog: vi.fn() }));
vi.mock('../../ghl/records', () => ({ readRecordFields: vi.fn() }));
vi.mock('../../ghl/writeRecord', () => ({ writeRecordFields: vi.fn() }));
vi.mock('../../audit/log', () => ({ logChange: vi.fn(async () => {}) }));
vi.mock('../../ghl/client', () => ({ ghl: vi.fn() }));

import { stageRecordIds } from '../priorAssessment';
import { getCatalog } from '../../ghl/catalogCache';
import { readRecordFields } from '../../ghl/records';
import { writeRecordFields } from '../../ghl/writeRecord';
import { logChange } from '../../audit/log';
import { computeScoreSummary, sameValue, updateCompanyScoreSummary, SUMMARY_FIELDS, type RawStageRecord } from '../companySummary';

const rec = (id: string, date: string, props: Record<string, unknown>, createdAt = `${date}T12:00:00Z`): RawStageRecord =>
  ({ id, createdAt, properties: { rescore_date: date, ...props } });

describe('computeScoreSummary', () => {
  it('returns nothing for a company with no records', () => {
    expect(computeScoreSummary([])).toEqual({});
  });

  it('takes current from the newest record and initial from the oldest, whatever the input order', () => {
    const s = computeScoreSummary([
      rec('b', '2026-11-01', { trl: 5, mrl: 4, crl: 3, stage_rationale: 'newer' }),
      rec('a', '2026-06-01', { trl: 2, mrl: 2, crl: 1, stage_rationale: 'older' }),
    ]);
    expect(s).toMatchObject({
      trl_current: 5, trl_initial: 2, trl_advancement: 3,
      mrl_current: 4, mrl_initial: 2, mrl_advancement: 2,
      crl_current: 3, crl_initial: 1, crl_advancement: 2,
      latest_tech_stage_rationale: 'newer',
      date_of_initial_assessment: '2026-06-01',
      latest_rescore_date: '2026-11-01',
    });
    expect(s).not.toHaveProperty('msrl_current');
  });

  it('a single record gives zero advancement', () => {
    const s = computeScoreSummary([rec('a', '2026-06-01', { msrl: 3, msrl_demand: 4, msrl_model: 3, msrl_operations: 2, msrl_path: 'Grow', msrl_label: 'Pilot' })]);
    expect(s).toMatchObject({
      msrl_current: 3, msrl_initial: 3, msrl_advancement: 0,
    });
    // Pillars, path, label and next milestone stay on the stage record only.
    for (const k of ['msrl_demand_current', 'msrl_model_current', 'msrl_operations_current', 'msrl_path_current',
      'msrl_label_current', 'msrl_next_milestone_current']) {
      expect(s).not.toHaveProperty(k);
    }
  });

  it('resolves per scale when a company switched from the tech path to MSRL', () => {
    const s = computeScoreSummary([
      rec('a', '2026-05-01', { trl: 4, mrl: 3, crl: 2 }),
      rec('b', '2026-10-01', { msrl: 5, msrl_path: 'Sustain' }),
    ]);
    expect(s.trl_current).toBe(4);
    expect(s.trl_advancement).toBe(0);
    expect(s.msrl_initial).toBe(5);
    expect(s.latest_rescore_date).toBe('2026-10-01');
  });

  it('sorts mixed date shapes correctly and breaks same-day ties by creation time', () => {
    const s = computeScoreSummary([
      rec('late', '2026-09-01T00:00:00Z', { trl: 7 }, '2026-09-01T18:00:00Z'),
      rec('early', '2026-09-01', { trl: 6 }, '2026-09-01T09:00:00Z'),
      rec('first', '2026-02-10T00:00:00.000Z', { trl: 1 }),
    ]);
    expect(s).toMatchObject({ trl_initial: 1, trl_current: 7, trl_advancement: 6, date_of_initial_assessment: '2026-02-10', latest_rescore_date: '2026-09-01' });
  });

  it('keeps the newest non-empty text value', () => {
    const s = computeScoreSummary([
      rec('a', '2026-01-01', { trl: 2, stage_rationale: 'Pilot shipped' }),
      rec('b', '2026-02-01', { trl: 3, stage_rationale: '' }),
    ]);
    expect(s.latest_tech_stage_rationale).toBe('Pilot shipped');
  });

  it('only produces keys from SUMMARY_FIELDS', () => {
    const s = computeScoreSummary([rec('a', '2026-01-01', { trl: 1, mrl: 1, crl: 1, msrl: 1, msrl_demand: 1, msrl_model: 1, msrl_operations: 1, msrl_path: 'Grow', msrl_label: 'x', msrl_next_milestone: 'y', stage_rationale: 'z' })]);
    for (const k of Object.keys(s)) expect(SUMMARY_FIELDS).toContain(k);
  });
});

describe('sameValue', () => {
  it('compares numbers, dates and option labels loosely', () => {
    expect(sameValue('5', 5)).toBe(true);
    expect(sameValue(4, 5)).toBe(false);
    expect(sameValue('2026-06-01T00:00:00Z', '2026-06-01')).toBe(true);
    expect(sameValue('grow', 'Grow')).toBe(true);
    expect(sameValue(null, 0)).toBe(false);
    expect(sameValue('', 'x')).toBe(false);
  });
});

describe('updateCompanyScoreSummary', () => {
  const catalog = (keys: string[]) => ({ fields: [], folders: [], byId: {}, byKey: Object.fromEntries(keys.map((k) => [`business.${k}`, { fieldKey: `business.${k}` }])) });
  const company = (vals: Record<string, unknown>) => ({ objectKey: 'business', recordId: 'co1', values: vals, get: (k: string) => vals[k] });
  const client = (records: Record<string, any>) => ({ request: vi.fn(async ({ path }: { path: string }) => ({ record: records[path.split('/').pop()!] })) }) as any;

  beforeEach(() => {
    vi.mocked(stageRecordIds).mockReset();
    vi.mocked(getCatalog).mockReset();
    vi.mocked(readRecordFields).mockReset();
    vi.mocked(writeRecordFields).mockReset();
    vi.mocked(logChange).mockClear();
  });

  it('writes only changed fields, skips fields not in GHL yet, and logs as the scorer', async () => {
    vi.mocked(stageRecordIds).mockResolvedValue(['r1']);
    vi.mocked(getCatalog).mockResolvedValue(catalog(['trl_current', 'latest_rescore_date', 'date_of_initial_assessment']) as any);
    vi.mocked(readRecordFields).mockResolvedValue(company({ name: 'Acme', trl_current: 2, latest_rescore_date: '2026-06-01' }) as any);
    vi.mocked(writeRecordFields).mockResolvedValue({ written: ['business.trl_current', 'business.date_of_initial_assessment'], skipped: [] });
    const c = client({ r1: { id: 'r1', properties: { rescore_date: '2026-06-01', trl: 2 } } });

    // The just-written record isn't in the relation list yet (index lag); it must still count.
    const r = await updateCompanyScoreSummary('co1', {
      apply: true, client: c,
      justWritten: rec('r2', '2026-12-01', { trl: 5 }),
    });

    expect(r.ran).toBe(true);
    expect(r.records).toBe(2);
    expect(writeRecordFields).toHaveBeenCalledWith('business', 'co1',
      { 'business.trl_current': 5, 'business.date_of_initial_assessment': '2026-06-01', 'business.latest_rescore_date': '2026-12-01' },
      expect.anything(), c);
    expect(r.skipped?.map((s) => s.key)).toEqual(expect.arrayContaining(['trl_initial', 'trl_advancement']));
    expect(logChange).toHaveBeenCalledWith(expect.objectContaining({ actorKind: 'scorer', actorName: 'company-score-summary', objectType: 'business', recordLabel: 'Acme' }));
  });

  it('dry-run reports changes and writes nothing', async () => {
    vi.mocked(stageRecordIds).mockResolvedValue(['r1']);
    vi.mocked(getCatalog).mockResolvedValue(catalog(['trl_current']) as any);
    vi.mocked(readRecordFields).mockResolvedValue(company({ trl_current: 1 }) as any);
    const r = await updateCompanyScoreSummary('co1', { apply: false, client: client({ r1: { properties: { rescore_date: '2026-06-01', trl: 3 } } }) });
    expect(r.changes).toEqual([{ field: 'trl_current', from: 1, to: 3 }]);
    expect(writeRecordFields).not.toHaveBeenCalled();
  });

  it('does nothing when the company is already up to date', async () => {
    vi.mocked(stageRecordIds).mockResolvedValue(['r1']);
    vi.mocked(getCatalog).mockResolvedValue(catalog(['trl_current']) as any);
    vi.mocked(readRecordFields).mockResolvedValue(company({ trl_current: '3' }) as any);
    const r = await updateCompanyScoreSummary('co1', { apply: true, client: client({ r1: { properties: { rescore_date: '2026-06-01', trl: 3 } } }) });
    expect(r.changes).toEqual([]);
    expect(writeRecordFields).not.toHaveBeenCalled();
  });

  it('reports no records instead of blanking the company', async () => {
    vi.mocked(stageRecordIds).mockResolvedValue([]);
    const r = await updateCompanyScoreSummary('co1', { apply: true, client: client({}) });
    expect(r).toMatchObject({ ran: false, reason: 'no stage records' });
    expect(writeRecordFields).not.toHaveBeenCalled();
  });
});
