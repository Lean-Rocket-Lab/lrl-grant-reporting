import { describe, expect, it } from 'vitest';
import { checkRewrite, sectionKind, splitSections, statedLevels, buildRewritePrompt } from '../rewriteRationale';
import { isClientFacing, SERVICE_HEADER, TECH_HEADER } from '../clientVoice';

const oldTech = 'Stage Scoring — Tech Path (Re-Score)\nTRL: 4 → 4\nLab-validated component remains.\nMRL: n/a → 1\nNo manufacturing.\nCRL = 2\nDiscovery only.';
const oldService = 'Stage Scoring — Service Path (MSRL) (Re-Score)\nDemand: 1 → 2\nx\nModel: 1 → 1\ny\nOperations = 3\nz\nPath = S';
const goodTech =
  `${TECH_HEADER} — update\nTechnology Readiness (TRL): Level 4, Lab-validated component (no change)\nYou have a working lab build.\nNext step: test it in the field.\n` +
  'Manufacturing Readiness (MRL): Level 1, Manufacturing implications identified (up from n/a)\nNothing is manufactured yet.\nNext step: sketch how it would be made.\n' +
  'Commercial Readiness (CRL): Level 2, Value proposition formulated\nYou are talking to customers.\nNext step: get a letter of intent.';

describe('rationale rewrite checks', () => {
  it('splits and classifies sections the way splitRationale does', () => {
    const s = splitSections(`${oldTech}\n\n---\n\n${oldService}`);
    expect(s).toHaveLength(2);
    expect(sectionKind(s[0])).toBe('tech');
    expect(sectionKind(s[1])).toBe('service');
    expect(sectionKind('Stage Scoring — Service Path\nChurchill Stage = 1')).toBe('churchill');
    expect(sectionKind(goodTech)).toBe('tech');
    expect(sectionKind(`${SERVICE_HEADER}\nDemand: Level 2`)).toBe('service');
  });
  it('reads the final level after an arrow', () => {
    expect(statedLevels(oldTech, 'tech')).toEqual({ TRL: '4', MRL: '1', CRL: '2' });
    expect(statedLevels(oldService, 'service')).toEqual({ Demand: '2', Model: '1', Operations: '3' });
  });
  it('accepts a faithful rewrite', () => {
    expect(checkRewrite(oldTech, goodTech, 'tech')).toEqual([]);
  });
  it('refuses a rewrite that changes a level, drops the header or uses markdown', () => {
    expect(checkRewrite(oldTech, goodTech.replace('(TRL): Level 4', '(TRL): Level 5'), 'tech')).toContain('TRL level 4 not stated as "Level 4"');
    expect(checkRewrite(oldTech, goodTech.replace(`${TECH_HEADER} — update\n`, ''), 'tech')).toContain('missing the section header');
    expect(checkRewrite(oldTech, goodTech + '\n**bold**', 'tech')).toContain('contains markdown');
    expect(checkRewrite(oldTech, '', 'tech')).toEqual(['empty rewrite']);
  });
  it('recognises the client-facing format so re-runs skip done records', () => {
    expect(isClientFacing(goodTech)).toBe(true);
    expect(isClientFacing(oldTech)).toBe(false);
  });
  it('tells the model whether the note is an update', () => {
    expect(buildRewritePrompt(oldTech, 'tech', 'Acme')).toContain('UPDATE');
    expect(buildRewritePrompt('Stage Scoring — Tech Path\nTRL = 3\nx', 'tech', 'Acme')).toContain('FIRST assessment');
  });
});
