import { describe, it, expect } from 'vitest';
import { closeMatch, normalizeName, siteName } from '../companyMatch';

describe('companyMatch', () => {
  it('normalizes names and site names', () => {
    expect(normalizeName('The Acme Tools Co., L.L.C.')).toBe('acmetools');
    expect(normalizeName('Smith & Sons')).toBe('smithsons');
    expect(siteName('https://shop.acme-co.com/x')).toBe('acmeco');
    expect(siteName('acme.co.uk')).toBe('acme');
    expect(siteName('gmail.com')).toBeNull();
    expect(siteName('mybiz.wixsite.com')).toBeNull();
  });

  it('matches close names and sites', () => {
    expect(closeMatch({ name: 'Quiet Life LLC' }, { name: 'Quiet Life Co.' })).toBe('name');
    expect(closeMatch({ name: 'Riverbend Coffee Roasters' }, { name: 'Riverbend Coffee Roaster' })).toBe('name');
    expect(closeMatch({ name: 'X', website: 'acme.net' }, { name: 'Y', website: 'www.acme.com' })).toBe('website');
    expect(closeMatch({ name: 'X', website: 'brightpathlabs.com' }, { name: 'Y', domainname: 'brightpathlab.com' })).toBe('website');
    expect(closeMatch({ name: 'Acme Tools', website: 'acmetools.com' }, { name: 'Different Name' })).toBeNull();
    expect(closeMatch({ name: 'Acme Toolworks', website: 'x.com' }, { name: 'Z', website: 'acmetoolworks.com' })).toBe('website');
  });

  it('does not match different short names, shared sites, or blanks', () => {
    expect(closeMatch({ name: 'Acme Tools' }, { name: 'Acme Pools' })).toBeNull();
    expect(closeMatch({ name: 'X', website: 'gmail.com' }, { name: 'Y', website: 'gmail.com' })).toBeNull();
    expect(closeMatch({ name: '' }, { name: '' })).toBeNull();
    expect(closeMatch({ name: 'Bolt', website: 'bolt.io' }, { name: 'Volt', website: 'volt.io' })).toBeNull();
  });
});
