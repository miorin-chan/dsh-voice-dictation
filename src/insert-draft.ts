/**
 * Pure cursor-aware transcript insertion with CJK/Latin boundary spacing,
 * surrogate-pair handling, and optional character-limit overflow or truncation.
 */

export interface DraftRange {
  readonly start: number
  readonly end: number
}

/** Alias preserved for consumers migrating from `DraftSelectionRange`. */
export type DraftSelectionRange = DraftRange

export type InsertResult =
  | {
      readonly kind: 'inserted'
      readonly text: string
      readonly inserted: string
      readonly start: number
      readonly end: number
      readonly truncated: number
    }
  | {
      readonly kind: 'overflow'
      readonly remaining: number
      readonly over: number
    }
  | { readonly kind: 'empty' }

export type VoiceInsertOutcome =
  | {
      readonly kind: 'inserted'
      readonly text: string
      readonly inserted: string
      readonly caret: number
    }
  | { readonly kind: 'empty' }

const CJK =
  /[\u2E80-\u2FFF\u3000-\u303F\u3040-\u30FF\u3100-\u312F\u31A0-\u31BF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\uAC00-\uD7AF\u{20000}-\u{2FA1F}]/u
const WORD = /[0-9A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF]/
const WHITESPACE = /\s/
const PUNCTUATION = /\p{P}/u

function needsSpace(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return false
  if (WHITESPACE.test(left) || WHITESPACE.test(right)) return false
  if (CJK.test(left) || CJK.test(right)) return false
  if (PUNCTUATION.test(right)) return false
  return WORD.test(left) || WORD.test(right)
}

function firstChar(text: string): string | undefined {
  if (text.length === 0) return undefined
  const code = text.codePointAt(0)
  return code === undefined ? undefined : String.fromCodePoint(code)
}

function charBefore(text: string, end: number): string | undefined {
  if (end <= 0) return undefined
  const tail = text.charCodeAt(end - 1)
  if (tail >= 0xdc00 && tail <= 0xdfff && end >= 2) {
    const code = text.codePointAt(end - 2)
    if (code !== undefined) return String.fromCodePoint(code)
  }
  return text[end - 1]
}

function lastChar(text: string): string | undefined {
  return charBefore(text, text.length)
}

function clampIndex(value: number, length: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  if (value >= length) return length
  return Math.trunc(value)
}

/** Clamp both ends of a selection into `[0, length]` in ascending order. */
export function clampRange(range: DraftRange, length: number): DraftRange {
  const limit = Number.isFinite(length) && length > 0 ? Math.trunc(length) : 0
  const start = clampIndex(range.start, limit)
  const end = clampIndex(range.end, limit)
  return start <= end ? { start, end } : { start: end, end: start }
}

/** Alias preserved for consumers migrating from `clampSelectionRange`. */
export const clampSelectionRange = clampRange

/** Edit a draft by inserting `transcript`, reporting overflow or truncating when `max` is bounded. */
export function insertTranscript(
  draft: string,
  transcript: string,
  range: DraftRange,
  max = Number.POSITIVE_INFINITY,
  options?: { readonly truncate?: boolean },
): InsertResult {
  const spoken = transcript.trim()
  if (spoken.length === 0) return { kind: 'empty' }

  // A DOM selection uses UTF-16 offsets. Never slice between the halves of a code point.
  const selection = clampRange(range, draft.length)
  const start = selection.start - Number(splitsPair(draft, selection.start))
  const end = selection.end === selection.start ? start : selection.end + Number(splitsPair(draft, selection.end))
  const before = draft.slice(0, start)
  const after = draft.slice(end)
  const left = needsSpace(lastChar(before), firstChar(spoken)) ? ' ' : ''
  const right = needsSpace(lastChar(spoken), firstChar(after)) ? ' ' : ''
  const inserted = `${left}${spoken}${right}`
  const remaining = max - (draft.length - (end - start))

  if (inserted.length <= remaining) {
    return {
      kind: 'inserted',
      text: `${before}${inserted}${after}`,
      inserted,
      start,
      end: start + inserted.length,
      truncated: 0,
    }
  }

  if (options?.truncate !== true) {
    return { kind: 'overflow', remaining, over: Math.max(1, inserted.length - remaining) }
  }

  if (remaining <= 0) {
    return { kind: 'overflow', remaining, over: Math.max(1, inserted.length) }
  }

  let keep = Math.min(spoken.length, Math.max(0, remaining - left.length))
  while (keep > 0) {
    if (splitsPair(spoken, keep)) {
      keep -= 1
      continue
    }
    const tail = charBefore(spoken, keep)
    if (tail === undefined || WHITESPACE.test(tail)) {
      keep -= 1
      continue
    }
    const tailSpace = needsSpace(tail, firstChar(after)) ? ' ' : ''
    if (left.length + keep + tailSpace.length <= remaining) {
      const kept = spoken.slice(0, keep)
      const actual = `${left}${kept}${tailSpace}`
      return {
        kind: 'inserted',
        text: `${before}${actual}${after}`,
        inserted: actual,
        start,
        end: start + actual.length,
        truncated: spoken.length - kept.length,
      }
    }
    keep -= 1
  }

  return { kind: 'overflow', remaining, over: Math.max(1, inserted.length - remaining) }
}

function splitsPair(text: string, index: number): boolean {
  return index > 0 && (text.codePointAt(index - 1) ?? 0) > 0xffff
}

/** Convenience unbounded insertion returning the updated caret offset. */
export function insertVoiceTranscript(
  draft: string,
  transcript: string,
  range: DraftSelectionRange,
): VoiceInsertOutcome {
  const outcome = insertTranscript(draft, transcript, range)
  if (outcome.kind !== 'inserted') return { kind: 'empty' }
  return {
    kind: 'inserted',
    text: outcome.text,
    inserted: outcome.inserted,
    caret: outcome.end,
  }
}
