// lib/stage/rewriteRationale.ts — rewrite an existing Client Stage record's rationale from the old
// internal-note style into the client-facing style (./clientVoice.ts). Language only: the levels, the
// facts and the before/after movement stay exactly as they were. Nothing is re-scored.
//
// A stored rationale can hold several sections joined by "\n\n---\n\n" (tech + service, or the retired
// Churchill note). Each section is rewritten on its own and the separator is kept, so
// priorAssessment.splitRationale still sorts them, and every level number in the original section must
// reappear as "Level <n>" in the rewrite or the section is refused (the record is then left untouched).

import { classifyJson, SCORING_MODEL } from '../ai/anthropic';
import {
  CHURCHILL_FORMAT,
  CLIENT_VOICE_RULES,
  SERVICE_FORMAT,
  TECH_FORMAT,
  isClientFacing,
} from './clientVoice';

export const RATIONALE_SEPARATOR = '\n\n---\n\n';

export type SectionKind = 'tech' | 'service' | 'churchill';

/** Split a stored rationale into its sections (same separator rule as priorAssessment.splitRationale). */
export function splitSections(text: string): string[] {
  return text.split(/\n\s*---\s*\n/).map((s) => s.trim()).filter(Boolean);
}

/** Which kind of note a section is. Mirrors splitRationale's /service path|churchill|msrl/ test. */
export function sectionKind(section: string): SectionKind {
  if (/churchill/i.test(section)) return 'churchill';
  if (/service path|msrl/i.test(section)) return 'service';
  return 'tech';
}

/** The labels whose final level must survive the rewrite, per section kind. */
const CHECKED: Record<SectionKind, Array<{ label: string; re: RegExp; out: (n: string) => RegExp }>> = {
  tech: [
    { label: 'TRL', re: /\bTRL\s*[=:]\s*(?:[\w/.-]+\s*→\s*)?(\d+)/i, out: (n) => new RegExp(`\\(TRL\\):\\s*Level ${n}\\b`) },
    { label: 'MRL', re: /\bMRL\s*[=:]\s*(?:[\w/.-]+\s*→\s*)?(\d+)/i, out: (n) => new RegExp(`\\(MRL\\):\\s*Level ${n}\\b`) },
    { label: 'CRL', re: /\bCRL\s*[=:]\s*(?:[\w/.-]+\s*→\s*)?(\d+)/i, out: (n) => new RegExp(`\\(CRL\\):\\s*Level ${n}\\b`) },
  ],
  service: [
    { label: 'Demand', re: /\bDemand\s*[=:]\s*(?:[\w/.-]+\s*→\s*)?(\d+)/i, out: (n) => new RegExp(`Demand:\\s*Level ${n}\\b`) },
    { label: 'Model', re: /\bModel\s*[=:]\s*(?:[\w/.-]+\s*→\s*)?(\d+)/i, out: (n) => new RegExp(`Model:\\s*Level ${n}\\b`) },
    { label: 'Operations', re: /\bOperations\s*[=:]\s*(?:[\w/.-]+\s*→\s*)?(\d+)/i, out: (n) => new RegExp(`Operations:\\s*Level ${n}\\b`) },
  ],
  churchill: [],
};

/** Levels stated in an original section, e.g. { TRL: '4', CRL: '2' }. */
export function statedLevels(section: string, kind: SectionKind): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of CHECKED[kind]) {
    const m = section.match(c.re);
    if (m) out[c.label] = m[1];
  }
  return out;
}

/** Problems with a rewritten section, empty when it is fit to write. Pure, unit-tested. */
export function checkRewrite(original: string, rewritten: string, kind: SectionKind): string[] {
  const problems: string[] = [];
  const text = rewritten.trim();
  if (!text) return ['empty rewrite'];
  if (!isClientFacing(text)) problems.push('missing the section header');
  if (kind === 'tech' && /service path|churchill|msrl/i.test(text)) problems.push('tech section would be filed as service');
  if (kind !== 'tech' && sectionKind(text) !== kind) problems.push(`${kind} section would be filed as ${sectionKind(text)}`);
  for (const c of CHECKED[kind]) {
    const m = original.match(c.re);
    if (m && !c.out(m[1]).test(text)) problems.push(`${c.label} level ${m[1]} not stated as "Level ${m[1]}"`);
  }
  if (/[*#]|^\s*[-•]\s/m.test(text)) problems.push('contains markdown');
  return problems;
}

const FORMAT: Record<SectionKind, string> = { tech: TECH_FORMAT, service: SERVICE_FORMAT, churchill: CHURCHILL_FORMAT };

export const REWRITE_SYSTEM_PROMPT =
  'You rewrite readiness assessment notes for Lean Rocket Lab, a Michigan startup incubator. The notes were written ' +
  'as internal staff notes; they are now shown to the client in their client portal. Rewrite the note for the client ' +
  'without changing what it says: keep every level number, every level name, every "was x / now y" movement and every ' +
  'fact, and add nothing that is not in the note. Where the note says a score did not change, say so.\n' +
  CLIENT_VOICE_RULES +
  '\nReturn ONLY the structured JSON object requested.';

/** Build the user prompt for one section. Pure. */
export function buildRewritePrompt(section: string, kind: SectionKind, companyName: string): string {
  const update = /re-?score|→/i.test(section);
  return [
    `Business: ${companyName}`,
    `This note is ${update ? 'an UPDATE to an earlier assessment' : 'a FIRST assessment'}.`,
    `Layout: ${FORMAT[kind]}`,
    'The "Next step:" sentence must follow from what the note says is missing for the next level.',
    'Original note:',
    section,
  ].join('\n\n');
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { rationale: { type: 'string', description: 'The rewritten note, plain text.' } },
  required: ['rationale'],
};

export interface RewriteResult {
  after: string | null;
  problems: string[];
}

/**
 * Rewrite a whole stored rationale. Returns the new text, or null with the problems when any section
 * failed its check (the caller then leaves the record alone). Already client-facing sections are kept.
 */
export async function rewriteRationale(
  before: string,
  companyName: string,
  opts: { model?: string; maxTokens?: number } = {},
): Promise<RewriteResult> {
  const sections = splitSections(before);
  if (!sections.length) return { after: null, problems: ['no rationale'] };
  const out: string[] = [];
  const problems: string[] = [];
  for (const section of sections) {
    if (isClientFacing(section)) { out.push(section); continue; }
    const kind = sectionKind(section);
    const raw = await classifyJson<{ rationale?: string }>({
      system: REWRITE_SYSTEM_PROMPT,
      user: buildRewritePrompt(section, kind, companyName),
      schema: SCHEMA,
      model: opts.model ?? SCORING_MODEL,
      maxTokens: opts.maxTokens ?? 12000,
    });
    const text = String(raw?.rationale ?? '').trim();
    const p = checkRewrite(section, text, kind);
    if (p.length) problems.push(...p.map((x) => `${kind}: ${x}`));
    out.push(text);
  }
  return problems.length ? { after: null, problems } : { after: out.join(RATIONALE_SEPARATOR), problems: [] };
}
