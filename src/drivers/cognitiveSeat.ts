import { isDeepStrictEqual } from 'node:util';
import { SetupFaultError } from '../core/setupFault.js';
import { APPLICATION_NOTE_FRAME } from './constants.js';
import { RECALL_BLOCK_TEXT } from './memoryFraming.js';

interface Message { role: string; content?: unknown }

const frame = APPLICATION_NOTE_FRAME + '\n';
const section = /^## (How To Use Your Memories|Persistent Memory|Active Context|Relevant Memories|Recent Experiences|Reminders|Related Context|Observations|Something This Reminds Me Of)(?: \([^\n]*\))?(?:\n|$)/;
const separator = '\n\n---\n\n';

function textPart(part: unknown): string | undefined {
  const p = part as { type?: unknown; text?: unknown } | null;
  return p?.type === 'text' && typeof p.text === 'string' ? p.text : undefined;
}

/** The cognitive section alone. Host notes and other retrieved sources have separate seats inside a framed note. */
function cognitivePiece(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  if (value.startsWith('<memory>\n') && value.endsWith('\n</memory>')) return value;
  if (!value.startsWith(frame)) return;
  const note = value.slice(frame.length);
  // The benchmark supplies no host note or other retrieval source. A separator or Source: line
  // inside a filed fact is part of the original rendering.
  if (section.test(note)) return value;
  const sections = note.split(separator)
    .map((part) => part.replace(/^Source: cognitive_memory\nContent: /, '').split(/\n\nSource: /)[0]!)
    .filter((part) => section.test(part));
  if (sections.length === 1) return frame + sections[0];
}

interface Seat {
  anchor: number;
  start: number;
  block?: string;
  separate?: number;
}

function seat(messages: readonly Message[], index: number, question: string): Seat | undefined {
  const user = messages[index];
  if (user?.role !== 'user') return;
  const parts = user.content;
  let attached: string | undefined;
  if (parts !== question) {
    if (!Array.isArray(parts) || parts.length !== 2 || textPart(parts[1]) !== question) return;
    attached = cognitivePiece(textPart(parts[0]));
    if (!attached) return;
  }
  let before = index - 1;
  const provider = messages[before];
  if (provider?.role === 'user' && typeof provider.content === 'string' && RECALL_BLOCK_TEXT.test(provider.content)) before--;
  const preceding = messages[before];
  const separate = preceding?.role === 'user' ? cognitivePiece(preceding.content) : undefined;
  if (preceding?.role === 'user' && (!separate || attached)) return;
  return { anchor: index, start: separate ? before : before + 1, block: attached ?? separate, separate: separate ? before : undefined };
}

/** After trimming, history can lose old messages from the front. System and retained history must agree. */
function sameHistory(original: readonly Message[], surviving: readonly Message[]): boolean {
  const systemCount = (items: readonly Message[]) => items.findIndex((item) => item.role !== 'system');
  const split = (items: readonly Message[]) => {
    const at = systemCount(items);
    return at < 0 ? items.length : at;
  };
  const a = split(original);
  const b = split(surviving);
  const count = surviving.length - b;
  return isDeepStrictEqual(original.slice(0, a), surviving.slice(0, b)) && count <= original.length - a &&
    isDeepStrictEqual(original.slice(original.length - count), surviving.slice(b));
}

function continuation(messages: readonly Message[], history: readonly Message[], question: string): Seat | undefined {
  const matches: Seat[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i + 1]?.role !== 'assistant') continue;
    const current = seat(messages, i, question);
    if (current && sameHistory(history, messages.slice(0, current.start))) matches.push(current);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/** Decode the answering request against the question's first forwarded request. No other role supplies evidence. */
export function cognitiveWirePieces(firstBody: string | undefined, answeringBody: string | undefined, question: string): string[] {
  if (!firstBody || !answeringBody) return [];
  try {
    const first: Message[] = JSON.parse(firstBody).messages;
    const initial = seat(first, first.length - 1, question);
    if (!initial) return [];
    const chosen = firstBody === answeringBody ? initial :
      continuation(JSON.parse(answeringBody).messages, first.slice(0, initial.start), question);
    return chosen?.block ? [chosen.block] : [];
  } catch {
    return [];
  }
}

/** Per-case storage. The SDK catches hook exceptions, so the caller checks the sticky failure after booking usage. */
export function questionMemoryReplay<M extends Message>() {
  let question: string | undefined;
  let saved: { seat: Seat; messages: M[] } | undefined;
  let calls = 0;
  let fault: string | undefined;
  return {
    arm(words: string) { question = words; },
    apply(messages: M[], step: number): M[] | undefined {
      if (question === undefined || fault) return;
      try {
        if (step !== calls++) { fault = 'missing or repeated question step'; return; }
        if (step === 0) {
          const first = seat(messages, messages.length - 1, question);
          if (!first) { fault = 'unrecognized question or cognitive memory layout'; return; }
          saved = { seat: first, messages: structuredClone(messages) };
          return;
        }
        if (!saved) { fault = 'missing first question request'; return; }
        const initial = saved.seat;
        const found = continuation(messages, saved.messages.slice(0, initial.start), question);
        if (!found) { fault = 'missing or ambiguous turn start'; return; }
        if (found.block) { fault = 'the continuation already carries cognitive memory'; return; }
        if (!initial.block) return;
        const replacement = [...messages];
        if (initial.separate !== undefined) {
          replacement.splice(found.start, 0, structuredClone(saved.messages[initial.separate]!));
        } else {
          // The souled row has only the memory note and the person's exact words on the first request.
          const first = saved.messages[initial.anchor]!;
          const content = first.content as unknown[];
          replacement[found.anchor] = textPart(content[0]) === initial.block ? structuredClone(first) :
            { ...messages[found.anchor]!, content: [
              { ...(content[0] as object), text: initial.block }, structuredClone(content[1]),
            ] };
        }
        return replacement;
      } catch {
        fault = 'unrecognized question prompt';
      }
    },
    verify(forwarded: number) {
      if (fault || !saved || calls !== forwarded) throw new SetupFaultError('memory replay: ' + (fault ?? 'question hook did not run for every request'));
      return saved.seat.block ? 'captured' : 'empty';
    },
  };
}
