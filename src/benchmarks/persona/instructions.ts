/**
 * @file instructions.ts
 * @description The instructions every arm's agent is given for a card (a souled agent's SOUL.md body), byte for byte
 * the same on every arm: the card's system text, its ten facts, and the length line. The run records their SHA-256.
 */
import { createHash } from 'node:crypto';

/** The line that closes every card's instructions. */
export const REPLY_LENGTH_LINE = 'Keep each reply under 120 words.';

/** A card as the instructions read it. */
export interface InstructionsCard {
  systemText: string;
  facts: ReadonlyArray<{ id: string; text: string }>;
}

/**
 * The card's instructions and their SHA-256:
 *
 * ```
 * <systemText>
 *
 * Facts about you:
 * - <f1>
 * ...
 * - <f10>
 *
 * Keep each reply under 120 words.
 * ```
 */
export function instructionsOf(card: InstructionsCard): { text: string; sha256: string } {
  const text = [card.systemText.trim(), '', 'Facts about you:', ...card.facts.map((fact) => `- ${fact.text}`), '', REPLY_LENGTH_LINE].join('\n');
  return { text, sha256: createHash('sha256').update(text).digest('hex') };
}
