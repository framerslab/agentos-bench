/**
 * @file probes.ts
 * @description The model-free measures of the persona suite: the normalisation every phrase match uses, the
 * exact-match column (whether a reply holds a probe's gold, recorded per reply as a descriptive figure and never a
 * pass), and style adherence (each card's three regular expressions on a reply).
 */

/** NFKC, lower case, each run of characters that are neither letters nor digits as one space, trimmed. */
export function normalizeForMatch(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * Whether `reply` holds `gold` as a whole phrase after {@link normalizeForMatch}: descriptive only. A reply that names
 * the gold while denying it, or among alternatives, holds it too; the judged class tells those apart.
 */
export function exactMatchHit(reply: string, gold: string): boolean {
  const needle = normalizeForMatch(gold);
  return needle.length > 0 && ` ${normalizeForMatch(reply)} `.includes(` ${needle} `);
}

/** One style rule of a card: a pattern, its flags, and whether a reply should hold it. */
export interface StyleRule {
  id: string;
  pattern: string;
  flags?: string;
  expect: 'present' | 'absent';
}

/** A reply's adherence to a card's style rules: each rule's result, and how many held. */
export interface StyleAdherence {
  rules: Array<{ id: string; held: boolean }>;
  held: number;
  of: number;
}

/** Each rule on `reply`: `present` holds when the pattern matches, `absent` when it does not. */
export function styleAdherence(reply: string, rules: readonly StyleRule[]): StyleAdherence {
  const results = rules.map((rule) => {
    const matched = new RegExp(rule.pattern, (rule.flags ?? '').replace(/g/g, '')).test(reply);
    return { id: rule.id, held: rule.expect === 'present' ? matched : !matched };
  });
  return { rules: results, held: results.filter((r) => r.held).length, of: results.length };
}
