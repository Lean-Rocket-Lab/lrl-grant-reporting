import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../ghl/catalogCache', () => ({ getCatalog: vi.fn() }));
vi.mock('../../ghl/businesses', () => ({ createBusinessRecord: vi.fn() }));
vi.mock('../../ghl/writeRecord', () => ({ writeRecordFields: vi.fn() }));
vi.mock('../../ghl/records', () => ({ readRecordFields: vi.fn() }));
vi.mock('../../ghl/contacts', () => ({ addContactTags: vi.fn(), setContactBusiness: vi.fn(), setContactCustomFields: vi.fn(), setContactScalars: vi.fn(async () => {}) }));
vi.mock('../../audit/log', () => ({ logChange: vi.fn(async () => {}) }));
vi.mock('../../sync/companyChanged', () => ({ applyCompanyChange: vi.fn(async () => ({ companyId: 'x', stageScore: { ran: true }, down: { contacts: 1 } })) }));
vi.mock('../../ghl/client', () => ({ ghl: vi.fn() }));
vi.mock('../intakeOpportunity', () => ({ ensureIntakeOpportunity: vi.fn(async () => ({ opportunityId: 'OPP', created: true, company: 'linked' })) }));
vi.mock('../../conversions/site', () => ({ reportSiteConversion: vi.fn(async () => ({ status: 'reported', key: 'form:k' })) }));

import { getCatalog } from '../../ghl/catalogCache';
import { createBusinessRecord } from '../../ghl/businesses';
import { writeRecordFields } from '../../ghl/writeRecord';
import { readRecordFields } from '../../ghl/records';
import { addContactTags, setContactBusiness, setContactCustomFields, setContactScalars } from '../../ghl/contacts';
import { applyCompanyChange } from '../../sync/companyChanged';
import { reportSiteConversion } from '../../conversions/site';
import { ensureIntakeOpportunity } from '../intakeOpportunity';
import { validateIntake, domainOf, processIntake, fteFromHeadcount, formNameFor, siteAttributionFrom, contactAttributionFields, INTAKE_TAG, PROGRAM_TAGS, type IntakeSubmission } from '../intake';

const def = (key: string, dataType: string, options?: string[]) =>
  [`business.${key}`, { id: key, name: key, fieldKey: `business.${key}`, dataType, options: options?.map((l) => ({ key: l.toLowerCase().replace(/[^a-z0-9]+/g, '_'), label: l })) }];
const CATALOG: any = {
  fields: [], folders: [], byId: {},
  byKey: Object.fromEntries([
    def('name', 'TEXT'), def('website', 'TEXT'), def('description', 'LARGE_TEXT'),
    def('business_model', 'SINGLE_OPTIONS', ['Developing a product', 'Delivering a service', 'Both']),
    def('annual_revenue', 'NUMERICAL'), def('date_of_incorporation', 'DATE'),
    def('independent_validation_company', 'MULTIPLE_OPTIONS', ['None', 'Grant', 'Award']),
    def('date_of_initial_intake', 'DATE'), def('county', 'SINGLE_OPTIONS', ['Jackson']),
    def('fte_current', 'NUMERICAL'), def('full_time_employees', 'NUMERICAL'), def('part_time_employees', 'NUMERICAL'),
    def('sbsh_assistance_sought', 'MULTIPLE_OPTIONS', ['Marketing', 'Networking', 'Other']), def('dba', 'TEXT'), def('owner_name', 'TEXT'),
  ]),
};

const good = (over: Partial<IntakeSubmission> = {}): IntakeSubmission => ({
  contact: { firstName: 'Ada', lastName: 'Lovelace', email: 'Ada@Example.org' },
  company: { name: 'Analytical Engines', website: 'https://www.engines.example', business_model: 'Delivering a service', annual_revenue: '$40,000', date_of_incorporation: '2019-01-19', independent_validation_company: ['Grant'] },
  agreement: { accepted: true, name: 'Ada Lovelace' },
  ...over,
});

describe('validateIntake', () => {
  it('turns labels into option keys, money into numbers, and keeps dates', () => {
    const { values, errors } = validateIntake(good(), CATALOG);
    expect(errors).toEqual([]);
    expect(values).toMatchObject({ business_model: 'delivering_a_service', annual_revenue: 40000, date_of_incorporation: '2019-01-19', independent_validation_company: ['grant'] });
  });

  it('reports an option that does not exist instead of dropping it', () => {
    const { errors } = validateIntake(good({ company: { name: 'X', business_model: 'Something else' } }), CATALOG);
    expect(errors).toEqual([{ field: 'company.business_model', message: expect.stringContaining('not one of the options') }]);
  });

  it('rejects fields outside the intake allowlist, including enricher-owned ones', () => {
    const { errors } = validateIntake(good({ company: { name: 'X', county: 'Jackson', trl_current: 9 } as any }), CATALOG);
    expect(errors.map((e) => e.field)).toEqual(['company.county', 'company.trl_current']);
  });

  it('requires name, a valid email, company name and the agreement', () => {
    const { errors } = validateIntake({ contact: { firstName: '', lastName: 'L', email: 'nope' }, company: {} } as any, CATALOG);
    expect(errors.map((e) => e.field)).toEqual(['contact.firstName', 'contact.email', 'agreement', 'company.name']);
  });

  it('rejects bad numbers and dates', () => {
    const { errors } = validateIntake(good({ company: { name: 'X', annual_revenue: 'lots', date_of_incorporation: '19/01/2019' } }), CATALOG);
    expect(errors.map((e) => e.field)).toEqual(['company.annual_revenue', 'company.date_of_incorporation']);
  });
});

describe('SBSH 2.0 headcounts', () => {
  it('works out FTE from full-time plus half of part-time', () => {
    expect(fteFromHeadcount({ full_time_employees: 2, part_time_employees: 3 })).toBe(3.5);
    expect(fteFromHeadcount({ part_time_employees: 1 })).toBe(0.5);
    expect(fteFromHeadcount({})).toBeUndefined();
  });

  it('writes the headcounts, the SBSH answers and the FTE they add up to', () => {
    const { values, errors } = validateIntake(good({ company: { name: 'X', dba: 'X Bakery', owner_name: 'Grace Hopper', full_time_employees: '2', part_time_employees: '1', sbsh_assistance_sought: ['Marketing', 'Other'] } }), CATALOG);
    expect(errors).toEqual([]);
    expect(values).toMatchObject({ dba: 'X Bakery', owner_name: 'Grace Hopper', full_time_employees: 2, part_time_employees: 1, fte_current: 2.5, sbsh_assistance_sought: ['marketing', 'other'] });
  });

  it('keeps an FTE the form sent itself', () => {
    const { values } = validateIntake(good({ company: { name: 'X', fte_current: '4', full_time_employees: '2' } }), CATALOG);
    expect(values.fte_current).toBe(4);
  });
});

describe('domainOf', () => {
  it('normalises a website to its bare domain', () => {
    expect(domainOf('https://www.Example.com/about')).toBe('example.com');
    expect(domainOf('drwscreations.com')).toBe('drwscreations.com');
    expect(domainOf('n/a')).toBeNull();
    expect(domainOf('')).toBeNull();
  });
});

describe('processIntake', () => {
  /** A fake GHL: contact lookup by email + the company list search. */
  const client = (opts: { contact?: any; companies?: any[] } = {}) => ({
    locationId: 'loc1',
    request: vi.fn(async ({ path, method }: any) => {
      if (path === '/contacts/search/duplicate') return { contact: opts.contact ?? null };
      if (path === '/contacts/' && method === 'POST') return { contact: { id: 'newContact' } };
      if (path === '/objects/business/records/search') return { records: opts.companies ?? [] };
      throw new Error(`unexpected ${method ?? 'GET'} ${path}`);
    }),
  }) as any;

  beforeEach(() => {
    vi.mocked(getCatalog).mockResolvedValue(CATALOG);
    vi.mocked(createBusinessRecord).mockReset().mockResolvedValue({ id: 'newCo', coerced: { properties: { name: 'Analytical Engines' }, modifiers: {}, skipped: [] } } as any);
    vi.mocked(writeRecordFields).mockReset().mockResolvedValue({ written: ['business.annual_revenue'], skipped: [] });
    vi.mocked(readRecordFields).mockReset().mockResolvedValue({ get: (k: string) => (k === 'annual_revenue' ? 10 : k === 'name' ? 'Analytical Engines LLC' : undefined) } as any);
    vi.mocked(addContactTags).mockReset();
    vi.mocked(setContactBusiness).mockReset();
    vi.mocked(setContactCustomFields).mockReset();
    vi.mocked(setContactScalars).mockClear();
    vi.mocked(applyCompanyChange).mockClear();
    vi.mocked(reportSiteConversion).mockClear();
  });

  it('new person, new business: creates both, links them, tags, rescores', async () => {
    const c = client();
    const r = await processIntake(good(), { apply: true, client: c });
    expect(r).toMatchObject({ ok: true, contactId: 'newContact', contactCreated: true, companyId: 'newCo', companyMatchedBy: 'created', tagged: INTAKE_TAG });
    expect(createBusinessRecord).toHaveBeenCalledWith(expect.objectContaining({ name: 'Analytical Engines', date_of_initial_intake: expect.any(String) }), CATALOG.byKey, c);
    expect(c.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', path: '/contacts/', body: expect.objectContaining({ email: 'ada@example.org' }) }));
    expect(setContactBusiness).toHaveBeenCalledWith('newContact', 'newCo', c);
    expect(addContactTags).toHaveBeenCalledWith('newContact', [INTAKE_TAG], c);
    expect(applyCompanyChange).toHaveBeenCalledWith('newCo', { apply: true, client: c });
    expect(r.conversion).toEqual({ status: 'reported', key: 'form:k' });
  });

  it('a person GHL already has under their phone is reused, with their company, instead of failing', async () => {
    const { GhlApiError } = await import('../../ghl/errors');
    const c = {
      locationId: 'loc1',
      request: vi.fn(async ({ path, method }: any) => {
        if (path === '/contacts/search/duplicate') return { contact: null };
        if (path === '/objects/business/records/search') return { records: [] };
        if (path === '/contacts/' && method === 'POST') {
          throw new GhlApiError({ status: 400, method: 'POST', path: '/contacts/', attempts: 1, body: { statusCode: 400, message: 'This location does not allow duplicated contacts.', meta: { contactName: 'Ada L', contactId: 'oldContact', matchingField: 'phone' } } });
        }
        if (path === '/contacts/oldContact') return { contact: { id: 'oldContact', businessId: 'oldCo' } };
        throw new Error(`unexpected ${method ?? 'GET'} ${path}`);
      }),
    } as any;
    const r = await processIntake(good(), { apply: true, client: c });
    expect(r).toMatchObject({ ok: true, contactId: 'oldContact', companyId: 'oldCo', companyMatchedBy: 'contact', tagged: INTAKE_TAG });
    expect(createBusinessRecord).not.toHaveBeenCalled();
    expect(writeRecordFields).toHaveBeenCalled();
    expect(setContactBusiness).not.toHaveBeenCalled();
    expect(addContactTags).toHaveBeenCalledWith('oldContact', [INTAKE_TAG], c);
  });

  it('a reused contact with no name or email (one a phone call made) gets them from the form', async () => {
    const { GhlApiError } = await import('../../ghl/errors');
    const c = {
      locationId: 'loc1',
      request: vi.fn(async ({ path, method }: any) => {
        if (path === '/contacts/search/duplicate') return { contact: null };
        if (path === '/objects/business/records/search') return { records: [] };
        if (path === '/contacts/' && method === 'POST') {
          throw new GhlApiError({ status: 400, method: 'POST', path: '/contacts/', attempts: 1, body: { statusCode: 400, message: 'This location does not allow duplicated contacts.', meta: { contactName: '', contactId: 'stub', matchingField: 'phone' } } });
        }
        if (path === '/contacts/stub') return { contact: { id: 'stub', phone: '+15175550100' } };
        throw new Error(`unexpected ${method ?? 'GET'} ${path}`);
      }),
    } as any;
    const r = await processIntake(good(), { apply: true, client: c });
    expect(r).toMatchObject({ ok: true, contactId: 'stub', companyMatchedBy: 'created' });
    expect(setContactScalars).toHaveBeenCalledWith('stub', { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.org' }, c);
    expect(setContactBusiness).toHaveBeenCalledWith('stub', 'newCo', c);
    expect(addContactTags).toHaveBeenCalledWith('stub', [INTAKE_TAG], c);
  });

  it('a phone match on someone else (own email, other name) creates this person without the phone', async () => {
    const { GhlApiError } = await import('../../ghl/errors');
    const posts: any[] = [];
    const c = {
      locationId: 'loc1',
      request: vi.fn(async ({ path, method, body }: any) => {
        if (path === '/contacts/search/duplicate') return { contact: null };
        if (path === '/objects/business/records/search') return { records: [] };
        if (path === '/contacts/' && method === 'POST') {
          posts.push(body);
          if (body.phone) throw new GhlApiError({ status: 400, method: 'POST', path: '/contacts/', attempts: 1, body: { statusCode: 400, message: 'This location does not allow duplicated contacts.', meta: { contactName: 'Bob Smith', contactId: 'bob', matchingField: 'phone' } } });
          return { contact: { id: 'ada' } };
        }
        if (path === '/contacts/bob') return { contact: { id: 'bob', firstName: 'Bob', lastName: 'Smith', email: 'bob@example.org', businessId: 'bobCo' } };
        throw new Error(`unexpected ${method ?? 'GET'} ${path}`);
      }),
    } as any;
    const r = await processIntake(good({ contact: { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.org', phone: '5175550100' } }), { apply: true, client: c });
    expect(r).toMatchObject({ ok: true, contactId: 'ada' });
    expect(r.companyId).not.toBe('bobCo');
    expect(posts).toHaveLength(2);
    expect(posts[1].phone).toBeUndefined();
    expect(setContactScalars).not.toHaveBeenCalled();
  });

  it('any other contact-create failure still fails the intake', async () => {
    const c = {
      locationId: 'loc1',
      request: vi.fn(async ({ path, method }: any) => {
        if (path === '/contacts/search/duplicate') return { contact: null };
        if (path === '/objects/business/records/search') return { records: [] };
        if (path === '/contacts/' && method === 'POST') throw new Error('GHL down');
        throw new Error(`unexpected ${method ?? 'GET'} ${path}`);
      }),
    } as any;
    await expect(processIntake(good(), { apply: true, client: c })).rejects.toThrow('GHL down');
  });

  it('a program application gets its program tag and never the intake tag', async () => {
    const c = client();
    const r = await processIntake({ ...good(), program: 'local_hillsdale_2027' }, { apply: true, client: c });
    expect(r).toMatchObject({ ok: true, tagged: PROGRAM_TAGS.local_hillsdale_2027 });
    expect(addContactTags).toHaveBeenCalledWith('newContact', ['local_hillsdale_applicant'], c);
    expect(addContactTags).not.toHaveBeenCalledWith(expect.anything(), [INTAKE_TAG], expect.anything());
    expect(ensureIntakeOpportunity).toHaveBeenCalledWith(
      expect.objectContaining({
        pipeline: { pipelineId: 'Ewioq7ycVmNpJ9oCM3JC', stageId: 'd2bb33ec-a3f1-4064-a8e6-f5f7cc18f7f1' },
        customFields: [{ id: 'HhS8bdVliFUkC4WbmbNg', value: 'Hillsdale' }],
      }),
      c,
    );
  });

  it('rejects an unknown program and writes nothing', async () => {
    const c = client();
    const r = await processIntake({ ...good(), program: 'nope' }, { apply: true, client: c });
    expect(r.ok).toBe(false);
    expect(r.errors).toContainEqual({ field: 'program', message: 'Unknown program.' });
    expect(addContactTags).not.toHaveBeenCalled();
    expect(createBusinessRecord).not.toHaveBeenCalled();
  });

  it('reports the form_submitted key event with the GA ids the website read', async () => {
    const c = client();
    await processIntake(good({ attribution: { ga_client_id: '123.456', ga_session_id: '789', utm_source: 'x' } }), { apply: true, client: c });
    expect(reportSiteConversion).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'form_submitted', contactId: 'newContact', formName: 'Website intake', gaClientId: '123.456', gaSessionId: '789', attribution: expect.objectContaining({ utmSource: 'x' }) }),
      { client: c },
    );
  });

  it('a Hillsdale application reports under its own form name, with its click ids', async () => {
    const c = client();
    await processIntake({ ...good({ attribution: { fbclid: 'AbC', li_fat_id: 'li1', fbp: 'fb.1.1700000000000.123' } }), program: 'local_hillsdale_2027', visitorIp: '1.2.3.4' }, { apply: true, client: c });
    expect(reportSiteConversion).toHaveBeenCalledWith(
      expect.objectContaining({ formName: 'LOCAL Hillsdale application', attribution: expect.objectContaining({ fbclid: 'AbC', liFatId: 'li1', fbp: 'fb.1.1700000000000.123', clientIp: '1.2.3.4' }) }),
      { client: c },
    );
    expect(ensureIntakeOpportunity).toHaveBeenCalledWith(expect.objectContaining({ source: 'LOCAL Hillsdale application' }), c);
    expect(c.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', path: '/contacts/', body: expect.objectContaining({ source: 'LOCAL Hillsdale application' }) }));
  });

  it("writes the visit's UTMs to the contact's attribution fields", async () => {
    vi.mocked(getCatalog).mockImplementation(async (k: string) => (k === 'contact' ? { fields: [], folders: [], byId: {}, byKey: { 'contact.utm_source': { id: 'F_SRC' }, 'contact.landing_page_url': { id: 'F_LP' } } } : CATALOG) as any);
    const c = client();
    await processIntake(good({ attribution: { utm_source: 'linkedin', landing_page: 'https://leanrocketlab.org/local?utm_source=linkedin' } }), { apply: true, client: c });
    expect(setContactCustomFields).toHaveBeenCalledWith('newContact', [{ id: 'F_SRC', value: 'linkedin' }, { id: 'F_LP', value: 'https://leanrocketlab.org/local?utm_source=linkedin' }], c);
  });

  it('with defer, answers first, then rescores, tags and reports the conversion afterwards', async () => {
    const c = client();
    const deferred: Array<() => Promise<void>> = [];
    const r = await processIntake(good(), { apply: true, client: c, defer: (_label, work) => { deferred.push(work); } });
    expect(r).toMatchObject({ ok: true, tagged: INTAKE_TAG, followUp: { deferred: true }, conversion: { deferred: true } });
    expect(addContactTags).not.toHaveBeenCalled();
    expect(applyCompanyChange).not.toHaveBeenCalled();
    expect(reportSiteConversion).not.toHaveBeenCalled();
    expect(deferred).toHaveLength(1);
    await deferred[0]();
    expect(applyCompanyChange).toHaveBeenCalledWith('newCo', { apply: true, client: c });
    expect(addContactTags).toHaveBeenCalledWith('newContact', [INTAKE_TAG], c);
    expect(reportSiteConversion).toHaveBeenCalled();
  });

  it('tags only after the rescore, so the team email finds the scores', async () => {
    const order: string[] = [];
    vi.mocked(applyCompanyChange).mockImplementationOnce(async () => { order.push('rescore'); return {} as any; });
    (addContactTags as any).mockImplementationOnce(async () => { order.push('tag'); });
    await processIntake(good(), { apply: true, client: client() });
    expect(order).toEqual(['rescore', 'tag']);
  });

  it('a failed conversion report does not fail the intake', async () => {
    vi.mocked(reportSiteConversion).mockRejectedValueOnce(new Error('ga down'));
    const r = await processIntake(good(), { apply: true, client: client() });
    expect(r.ok).toBe(true);
    expect(r.conversion).toEqual({ error: 'ga down' });
  });

  it("existing contact with a company: updates that company and doesn't relink", async () => {
    const c = client({ contact: { id: 'ct1', businessId: 'co1' } });
    const r = await processIntake(good(), { apply: true, client: c });
    expect(r).toMatchObject({ contactId: 'ct1', contactCreated: false, companyId: 'co1', companyMatchedBy: 'contact' });
    expect(createBusinessRecord).not.toHaveBeenCalled();
    expect(writeRecordFields).toHaveBeenCalledWith('business', 'co1', expect.objectContaining({ 'business.annual_revenue': 40000, 'business.date_of_initial_intake': expect.any(String) }), CATALOG, c);
    expect(setContactBusiness).not.toHaveBeenCalled();
  });

  it('matches an existing company by website domain and links the contact to it', async () => {
    const c = client({ companies: [{ id: 'coX', properties: { website: 'other.example' } }, { id: 'coE', properties: { website: 'http://engines.example/' } }] });
    const r = await processIntake(good(), { apply: true, client: c });
    expect(r).toMatchObject({ companyId: 'coE', companyMatchedBy: 'website' });
    expect(setContactBusiness).toHaveBeenCalledWith('newContact', 'coE', c);
  });

  it('matches a company whose name is the same apart from LLC/punctuation, or one typo on a long name', async () => {
    const c = client({ companies: [{ id: 'coA', properties: { name: 'Analytical Engine, Inc.' } }] });
    const r = await processIntake(good(), { apply: true, client: c });
    expect(r).toMatchObject({ companyId: 'coA', companyMatchedBy: 'name' });
    expect(createBusinessRecord).not.toHaveBeenCalled();
  });

  it('prefers a website match over a name match', async () => {
    const c = client({ companies: [{ id: 'coN', properties: { name: 'Analytical Engines' } }, { id: 'coW', properties: { name: 'AE', website: 'shop.engines.example' } }] });
    const r = await processIntake(good(), { apply: true, client: c });
    expect(r).toMatchObject({ companyId: 'coW', companyMatchedBy: 'website' });
  });

  it("returning client whose linked company is a different business gets a new company, not an overwrite", async () => {
    vi.mocked(readRecordFields).mockResolvedValue({ get: (k: string) => (k === 'name' ? 'Babbage Bakery' : k === 'website' ? 'babbagebakes.com' : undefined) } as any);
    const c = client({ contact: { id: 'ct1', businessId: 'bakery' }, companies: [{ id: 'bakery', properties: { name: 'Babbage Bakery', website: 'babbagebakes.com' } }] });
    const r = await processIntake(good(), { apply: true, client: c });
    expect(r).toMatchObject({ companyId: 'newCo', companyMatchedBy: 'created', previousCompanyId: 'bakery' });
    expect(writeRecordFields).not.toHaveBeenCalled();
    expect(setContactBusiness).toHaveBeenCalledWith('ct1', 'newCo', c);
  });

  it('returning client whose linked company changed its website slightly keeps that company', async () => {
    vi.mocked(readRecordFields).mockResolvedValue({ get: (k: string) => (k === 'name' ? 'AE Labs' : k === 'website' ? 'www.analyticalengine.example' : undefined) } as any);
    const c = client({ contact: { id: 'ct1', businessId: 'co1' } });
    const r = await processIntake(good({ company: { ...good().company, website: 'analyticalengines.example' } }), { apply: true, client: c });
    expect(r).toMatchObject({ companyId: 'co1', companyMatchedBy: 'contact' });
    expect(r.previousCompanyId).toBeUndefined();
  });

  it('never matches on a free-mail or social domain', async () => {
    const c = client({ companies: [{ id: 'coG', properties: { website: 'gmail.com' } }] });
    const r = await processIntake(good({ company: { name: 'Solo', website: 'gmail.com' } }), { apply: true, client: c });
    expect(r.companyMatchedBy).toBe('created');
  });

  it('returns field errors and writes nothing when validation fails', async () => {
    const c = client();
    const r = await processIntake(good({ company: { name: 'X', business_model: 'nope' } }), { apply: true, client: c });
    expect(r.ok).toBe(false);
    expect(c.request).not.toHaveBeenCalled();
    expect(addContactTags).not.toHaveBeenCalled();
  });

  it('dry run reports the match and writes nothing', async () => {
    const c = client({ contact: { id: 'ct1', businessId: 'co1' } });
    const r = await processIntake(good(), { apply: false, client: c });
    expect(r).toMatchObject({ ok: true, contactId: 'ct1', companyId: 'co1', companyMatchedBy: 'contact' });
    expect(writeRecordFields).not.toHaveBeenCalled();
    expect(addContactTags).not.toHaveBeenCalled();
    expect(reportSiteConversion).not.toHaveBeenCalled();
  });

  it('a failed rescore does not fail the intake', async () => {
    vi.mocked(applyCompanyChange).mockRejectedValueOnce(new Error('anthropic down'));
    const r = await processIntake(good(), { apply: true, client: client() });
    expect(r.ok).toBe(true);
    expect(r.followUp).toEqual({ error: 'anthropic down' });
    expect(addContactTags).toHaveBeenCalled();
  });

  it('opens the intake opportunity for the contact and company before tagging', async () => {
    const order: string[] = [];
    (ensureIntakeOpportunity as any).mockImplementationOnce(async () => { order.push('opp'); return { opportunityId: 'OPP', created: true, company: 'linked' }; });
    (addContactTags as any).mockImplementationOnce(async () => { order.push('tag'); });
    const r = await processIntake(good(), { apply: true, client: client() });
    expect(r.ok).toBe(true);
    expect(ensureIntakeOpportunity).toHaveBeenCalledWith(
      expect.objectContaining({ contactName: 'Ada Lovelace', companyName: 'Analytical Engines', source: 'Website intake' }),
      expect.anything(),
    );
    expect(r.opportunity).toEqual({ opportunityId: 'OPP', created: true, company: 'linked' });
    expect(order).toEqual(['opp', 'tag']);
  });

  it('a failed opportunity does not stop the tag', async () => {
    (ensureIntakeOpportunity as any).mockRejectedValueOnce(new Error('boom'));
    const r = await processIntake(good(), { apply: true, client: client() });
    expect(r.ok).toBe(true);
    expect(r.opportunity).toEqual({ error: 'boom' });
    expect(addContactTags).toHaveBeenCalled();
  });
});

describe('attribution helpers', () => {
  it('names each form', () => {
    expect(formNameFor({})).toBe('Website intake');
    expect(formNameFor({ program: 'local_hillsdale_2027' })).toBe('LOCAL Hillsdale application');
  });
  it('reads the website attribution, dropping a click time that is unreadable or too old', () => {
    const now = new Date(Date.now() - 3600_000).toISOString();
    expect(siteAttributionFrom({ utm_source: 's', gbraid: 'g', landed_at: now, user_agent: 'UA' }, '9.9.9.9')).toMatchObject({ utmSource: 's', gclid: 'g', clickedAt: new Date(now), userAgent: 'UA', clientIp: '9.9.9.9' });
    expect(siteAttributionFrom({ landed_at: '2020-01-01T00:00:00Z' }).clickedAt).toBeUndefined();
    expect(siteAttributionFrom({ landed_at: 'nope' }).clickedAt).toBeUndefined();
    expect(siteAttributionFrom(undefined)).toMatchObject({ utmSource: undefined });
  });
  it('writes only UTMs the visit carried, never blanks', () => {
    const cat: any = { byKey: { 'contact.utm_source': { id: 'A' }, 'contact.utm_medium': { id: 'B' } } };
    expect(contactAttributionFields({ utm_source: 'x', utm_medium: ' ' }, cat)).toEqual([{ id: 'A', value: 'x' }]);
    expect(contactAttributionFields(undefined, cat)).toEqual([]);
  });
});
