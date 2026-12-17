// lib/stage/clientVoice.ts — how a stage rationale reads. One source for the scorer and for the
// one-off rewrite of older records (lib/stage/rewriteRationale.ts), so the two cannot drift.
//
// Zach, 2026-12-17: the rationale on a Client Stage record is shown to the CLIENT in the client portal
// (portal.leanrocketlab.org), next to their readiness scores and milestones. It used to be written as
// an internal LRL note ("primary signal", "conservative reading", quoted form fields). It is now written
// to the founder, in plain language, and still gives LRL coaches the reasoning behind each level.
//
// Section headers matter: priorAssessment.splitRationale sorts a stored rationale back into its tech
// and service parts by matching /service path|churchill|msrl/, so the service header must contain
// "MSRL" (or "Churchill" for the retired scale) and the tech header must contain none of them.

export const TECH_HEADER = 'Product readiness (TRL, MRL, CRL)';
export const SERVICE_HEADER = 'Business readiness (MSRL)';
export const CHURCHILL_HEADER = 'Business stage (Churchill)';
export const UPDATE_SUFFIX = ' — update';

/** True when a stored rationale is already in the client-facing format (the rewrite skips these). */
export function isClientFacing(text: string | null | undefined): boolean {
  const t = String(text ?? '').trim();
  return t.startsWith(TECH_HEADER) || t.startsWith(SERVICE_HEADER) || t.startsWith(CHURCHILL_HEADER);
}

/** Voice rules, written once and given to every model call that writes a rationale. */
export const CLIENT_VOICE_RULES = [
  'Write to the business owner, who reads this in their client portal. Lean Rocket Lab coaches read it too.',
  'Use "you" and "your business". Plain, warm and direct, like a coach summing up a session. Honest about gaps, never scolding.',
  'Name each scale in plain words with its abbreviation, e.g. "Technology Readiness (TRL)".',
  'Describe the evidence as what the owner told us or showed us ("You shared that...", "You have...") — never name form fields, never quote field labels or answer options in quotation marks.',
  'Never use internal or scoring language: no "primary signal", "input", "intake", "rubric", "scorer", "corroborate", "conservative reading", "self-reported", "evidence suggests", "per guidance", "LRL staff", and no mention of AI, models or how the scoring works.',
  'When answers point in different directions, say kindly which one sets the level and why (e.g. "Because sales are still at the customer-discovery stage, we placed you at..."). Do not call it a contradiction or suggest the owner answered wrongly.',
  'After each level, add one sentence starting "Next step:" that says concretely what reaching the next level looks like. At the top of a scale, say what keeping it looks like.',
  'Do not invent facts. Use only what is in the information given.',
  'Plain text only: no markdown, no bullets, no bold. Short lines and short paragraphs.',
].join('\n');

/** The expected layout of the tech-path note (used in the scorer schema and the rewrite prompt). */
export const TECH_FORMAT =
  `Start with the line "${TECH_HEADER}" (add "${UPDATE_SUFFIX}" when a previous assessment is given). ` +
  'Then, for each of TRL/MRL/CRL that was scored, a line like "Technology Readiness (TRL): Level 4, Lab-validated component" ' +
  '(on an update add "(up from 3)", "(down from 5)" or "(no change)"), followed by 1-3 sentences in the client voice on what ' +
  'puts the business at that level (on an update: what moved, or a brief note that nothing changed), then a "Next step:" sentence. ' +
  'Use "Manufacturing Readiness (MRL)" and "Commercial Readiness (CRL)" for the other two.';

/** The expected layout of the service-path (MSRL) note. */
export const SERVICE_FORMAT =
  `Start with the line "${SERVICE_HEADER}" (add "${UPDATE_SUFFIX}" when a previous assessment is given). ` +
  'Then one block each for "Demand: Level <n>", "Model: Level <n>" and "Operations: Level <n>" (on an update add "(up from x)", ' +
  '"(down from x)" or "(no change)"), each followed by 1-2 sentences in the client voice on what the business has in place, then a ' +
  '"Next step:" sentence. Then a line "Your path: Sustain" or "Your path: Grow" with a few words on what that means for them ' +
  '(Sustain = a steady business the owner runs; Grow = building to scale beyond the owner), noting "based on what you shared" when ' +
  'they did not choose it. Then "Business type: <lens>". Then, only if a site-related item is open or unknown, one plain sentence ' +
  'naming what still needs to be in place at their location. Do not state an overall MSRL level; it is calculated separately.';

/** Layout for a retired Churchill-scale note (only met by the rewrite of older records). */
export const CHURCHILL_FORMAT =
  `Start with the line "${CHURCHILL_HEADER}" (add "${UPDATE_SUFFIX}" if the original was a re-score). ` +
  'Then the stage and sub-stage as plain lines (keep the numbers and stage names), each followed by 1-2 sentences in the client voice ' +
  'and a "Next step:" sentence.';
