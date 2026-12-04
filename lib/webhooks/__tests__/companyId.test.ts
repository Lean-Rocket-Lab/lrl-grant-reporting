import { describe, it, expect } from 'vitest';
import { findCompanyId, describeBody } from '../companyId';

const ID = '6b12ff8361cfdf083e56d522';

describe('findCompanyId', () => {
  it('reads the keys our website and a GHL custom webhook might send', () => {
    expect(findCompanyId({ companyId: ID })).toBe(ID);
    expect(findCompanyId({ company_id: ID })).toBe(ID);
    expect(findCompanyId({ businessId: ID })).toBe(ID);
    expect(findCompanyId({ business: { id: ID } })).toBe(ID);
    expect(findCompanyId({ customData: { companyId: ID } })).toBe(ID);
    expect(findCompanyId({ id: ID })).toBe(ID);
  });
  it('parses a JSON string or form-encoded body, and the query string', () => {
    expect(findCompanyId(JSON.stringify({ companyId: ID }))).toBe(ID);
    expect(findCompanyId(`companyId=${ID}`)).toBe(ID);
    expect(findCompanyId({}, { companyId: ID })).toBe(ID);
  });
  it('rejects an unrendered merge field or an empty value', () => {
    expect(findCompanyId({ companyId: '{{business.id}}' })).toBe('');
    expect(findCompanyId({ companyId: '' })).toBe('');
  });
  it('describes a body by its keys, showing only id-ish values', () => {
    expect(describeBody({ companyId: '', name: 'Acme' })).toBe('companyId="", name');
  });
});

import { findCompanyDetails, matchCompany } from '../companyId';

describe('finding the company by its details', () => {
  const recs = [
    { id: 'a1', properties: { name: 'ZZ Test 2 - FieldSense Ag', website: 'https://example-fieldsense-2.com', postalCode: '49201' } },
    { id: 'b1', properties: { name: 'Acme', website: 'acme.com', postalCode: '49201' } },
    { id: 'b2', properties: { name: 'Acme', website: 'acme-detroit.com', postalCode: '48226' } },
  ];
  it('matches on name, ignoring case and spacing', () => {
    expect(matchCompany(recs, { name: ' zz test 2 -  fieldsense ag ' })).toEqual({ id: 'a1' });
  });
  it('narrows a shared name by ZIP, then website', () => {
    expect(matchCompany(recs, { name: 'Acme', postalCode: '48226-1234' })).toEqual({ id: 'b2' });
    expect(matchCompany(recs, { name: 'Acme', website: 'www.acme.com' })).toEqual({ id: 'b1' });
  });
  it('refuses to guess', () => {
    expect(matchCompany(recs, { name: 'Acme' })).toEqual({ error: 'more than one company matches', matches: 2 });
    expect(matchCompany(recs, { name: 'Nobody' })).toEqual({ error: 'no company matches', matches: 0 });
  });
  it('falls back to the website when the name has no match', () => {
    expect(matchCompany(recs, { name: 'FieldSense', website: 'example-fieldsense-2.com' })).toEqual({ id: 'a1' });
  });
  it('reads the details from a GHL body and ignores unrendered merge fields', () => {
    expect(findCompanyDetails({ companyName: 'Acme', companyWebsite: '{{company.website}}', companyPostalCode: '49201' }))
      .toEqual({ name: 'Acme', website: undefined, postalCode: '49201' });
  });
});
