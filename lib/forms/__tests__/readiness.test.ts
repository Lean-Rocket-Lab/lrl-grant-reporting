import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../ghl/catalogCache', () => ({ getCatalog: vi.fn() }));
vi.mock('../../ghl/contacts', () => ({ getContact: vi.fn(), addContactTags: vi.fn(), setContactBusiness: vi.fn() }));
vi.mock('../../ghl/records', () => ({ readRecordFields: vi.fn() }));
vi.mock('../../ghl/writeRecord', () => ({ writeRecordFields: vi.fn() }));
vi.mock('../../ghl/businesses', () => ({ createBusinessRecord: vi.fn() }));
vi.mock('../../audit/log', () => ({ logChange: vi.fn(async () => {}) }));
vi.mock('../../sync/companyChanged', () => ({ applyCompanyChange: vi.fn(async () => ({ companyId: 'co1' })) }));
vi.mock('../../conversions/site', () => ({ reportSiteConversion: vi.fn() }));
vi.mock('../../ghl/client', () => ({ ghl: vi.fn() }));

import { getCatalog } from '../../ghl/catalogCache';
import { getContact } from '../../ghl/contacts';
import { readRecordFields } from '../../ghl/records';
import { writeRecordFields } from '../../ghl/writeRecord';
import { applyCompanyChange } from '../../sync/companyChanged';
import { readReadiness, saveReadiness, sameStored } from '../readiness';

const def = (key: string, dataType: string, options?: string[]) =>
  [`business.${key}`, { id: key, name: key, fieldKey: `business.${key}`, dataType, options: options?.map((k) => ({ key: k, label: k.toUpperCase() })) }];
const CATALOG: any = {
  fields: [], folders: [], byId: {},
  byKey: Object.fromEntries([
    def('name', 'TEXT'), def('annual_revenue', 'NUMERICAL'), def('description', 'LARGE_TEXT'),
    def('paying_customers', 'SINGLE_OPTIONS', ['0', '1_5', '6_25']),
    def('financial_statements_access', 'MULTIPLE_OPTIONS', ['profit_loss', 'balance_sheet', 'none']),
    def('county', 'SINGLE_OPTIONS', ['jackson']),
  ]),
};

const STORED: Record<string, unknown> = {
  name: 'ZZ Test Co', annual_revenue: 10000, paying_customers: '1_5', financial_statements_access: ['profit_loss'],
  trl_current: 4, mrl_current: 3, crl_current: 2, msrl_current: 2, latest_tech_stage_rationale: 'Because.', county: 'jackson',
};
const client: any = { locationId: 'loc1', request: vi.fn() };

beforeEach(() => {
  vi.mocked(getCatalog).mockResolvedValue(CATALOG);
  vi.mocked(getContact).mockReset().mockResolvedValue({ id: 'ct1', firstName: 'Ada', businessId: 'co1' } as any);
  vi.mocked(readRecordFields).mockReset().mockResolvedValue({ get: (k: string) => STORED[k], values: STORED } as any);
  vi.mocked(writeRecordFields).mockReset().mockImplementation(async (_o, _id, changes) => ({ written: Object.keys(changes), skipped: [] }));
  vi.mocked(applyCompanyChange).mockClear();
});

describe('sameStored', () => {
  it('compares lists as sets and numbers as numbers', () => {
    expect(sameStored(['a', 'b'], ['b', 'a'])).toBe(true);
    expect(sameStored(['a'], ['a', 'b'])).toBe(false);
    expect(sameStored(10000, 10000)).toBe(true);
    expect(sameStored('10000', 10000)).toBe(true);
    expect(sameStored(undefined, 0)).toBe(false);
    expect(sameStored('1_5', '1_5')).toBe(true);
  });
});

describe('readReadiness', () => {
  it('returns the answers on the allowlist and the scores, not other fields', async () => {
    const r = await readReadiness('ct1', 'co1', client);
    expect(r).toMatchObject({ companyName: 'ZZ Test Co', firstName: 'Ada', scores: { trl: '4', mrl: '3', crl: '2', msrl: '2' }, rationale: 'Because.' });
    expect(r!.answers).toEqual({ annual_revenue: 10000, paying_customers: '1_5', financial_statements_access: ['profit_loss'] });
  });

  it('finds the company from the contact when the link has only the contact id', async () => {
    const r = await readReadiness('ct1', '', client);
    expect(r).toMatchObject({ companyId: 'co1', companyName: 'ZZ Test Co' });
    expect(readRecordFields).toHaveBeenCalledWith('business', 'co1', client);
  });

  it('refuses a contact with no company', async () => {
    vi.mocked(getContact).mockResolvedValue({ id: 'ct1', firstName: 'Ada' } as any);
    expect(await readReadiness('ct1', undefined, client)).toBeNull();
    expect(readRecordFields).not.toHaveBeenCalled();
  });

  it("refuses a contact whose primary company is a different one", async () => {
    vi.mocked(getContact).mockResolvedValue({ id: 'ct1', businessId: 'other' } as any);
    expect(await readReadiness('ct1', 'co1', client)).toBeNull();
    expect(readRecordFields).not.toHaveBeenCalled();
  });
});

describe('saveReadiness', () => {
  it("saves to the contact's company when the link has only the contact id", async () => {
    const r = await saveReadiness('ct1', '', { paying_customers: '6_25' }, { apply: true, client });
    expect(r).toMatchObject({ ok: true, changed: ['paying_customers'] });
    expect(writeRecordFields).toHaveBeenCalledWith('business', 'co1', { 'business.paying_customers': '6_25' }, CATALOG, client);
    expect(applyCompanyChange).toHaveBeenCalledWith('co1', { apply: true, client });
  });

  it('writes only what changed, then rescores', async () => {
    const r = await saveReadiness('ct1', 'co1', {
      annual_revenue: '$10,000', paying_customers: '6_25', financial_statements_access: ['balance_sheet', 'profit_loss'], description: '',
    }, { apply: true, client });
    expect(r).toMatchObject({ ok: true, changed: ['paying_customers', 'financial_statements_access'], rescoring: true });
    expect(writeRecordFields).toHaveBeenCalledWith('business', 'co1',
      { 'business.paying_customers': '6_25', 'business.financial_statements_access': ['balance_sheet', 'profit_loss'] }, CATALOG, client);
    expect(applyCompanyChange).toHaveBeenCalledWith('co1', { apply: true, client });
  });

  it('nothing changed: no write, no rescore', async () => {
    const r = await saveReadiness('ct1', 'co1', { annual_revenue: '10000', paying_customers: '1_5' }, { apply: true, client });
    expect(r).toEqual({ ok: true, changed: [], rescoring: false });
    expect(writeRecordFields).not.toHaveBeenCalled();
    expect(applyCompanyChange).not.toHaveBeenCalled();
  });

  it('rejects fields outside the Readiness Check and bad options', async () => {
    const r = await saveReadiness('ct1', 'co1', { county: 'jackson', paying_customers: 'lots' }, { apply: true, client });
    expect(r.ok).toBe(false);
    expect(r.errors!.map((e) => e.field)).toEqual(['company.county', 'company.paying_customers']);
    expect(writeRecordFields).not.toHaveBeenCalled();
  });

  it('refuses an unlinked pair before reading the company', async () => {
    vi.mocked(getContact).mockResolvedValue(null);
    const r = await saveReadiness('ct1', 'co1', { paying_customers: '6_25' }, { apply: true, client });
    expect(r).toEqual({ ok: false, reason: 'not-linked' });
  });

  it('dry run reports the changes and writes nothing', async () => {
    const r = await saveReadiness('ct1', 'co1', { paying_customers: '6_25' }, { apply: false, client });
    expect(r).toEqual({ ok: true, changed: ['paying_customers'], rescoring: false });
    expect(writeRecordFields).not.toHaveBeenCalled();
  });

  it('a failed rescore still reports the save', async () => {
    vi.mocked(applyCompanyChange).mockRejectedValueOnce(new Error('model down'));
    const r = await saveReadiness('ct1', 'co1', { paying_customers: '6_25' }, { apply: true, client });
    expect(r).toMatchObject({ ok: true, changed: ['paying_customers'], rescoring: false, followUp: { error: 'model down' } });
  });
});
