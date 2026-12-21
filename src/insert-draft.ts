/**
 * Pure cursor-aware transcript insertion with CJK/Latin boundary spacing
 * and surrogate-pair handling.
 */

export interface DraftRange {
  readonly start: number
  readonly end: number
}

export type InsertResult =
  | {
      readonly kind: 'inserted'
      readonly text: string
      readonly inserted: string
      readonly start: number
      readonly end: number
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

function lastChar(text: string): string | undefined {
  const code = text.codePointAt(text.length - 2)
  return code !== undefined && code > 0xffff ? String.fromCodePoint(code) : text.at(-1)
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

/** Insert `transcript` over `range`, with a space wherever two words would touch. */
export function insertTranscript(draft: string, transcript: string, range: DraftRange): InsertResult {
  if (!transcript.trim()) return { kind: 'empty' }

  // A DOM selection uses UTF-16 offsets. Never slice between the halves of a code point.
  const selection = clampRange(range, draft.length)
  const start = selection.start - Number(splitsPair(draft, selection.start))
  const end = selection.end === selection.start ? start : selection.end + Number(splitsPair(draft, selection.end))
  const before = draft.slice(0, start)
  const after = draft.slice(end)
  const left = needsSpace(lastChar(before), firstChar(transcript)) ? ' ' : ''
  const right = needsSpace(lastChar(transcript), firstChar(after)) ? ' ' : ''
  const inserted = `${left}${transcript}${right}`
  return { kind: 'inserted', text: `${before}${inserted}${after}`, inserted, start, end: start + inserted.length }
}

function splitsPair(text: string, index: number): boolean {
  return index > 0 && (text.codePointAt(index - 1) ?? 0) > 0xffff
}
