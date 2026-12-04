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
