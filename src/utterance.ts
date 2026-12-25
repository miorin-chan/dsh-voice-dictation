/**
 * List-based voice transcript post-processing and pure span grouping for bounded
 * model execution. Preserves every lexical character (digits, words, negations,
 * identifiers) by construction and verifies the invariant on output.
 */

export type SentenceJoinPolicy = 'inline' | 'newline'

export interface VoicePostProcessOptions {
  /** Omit plain declarative periods (`.`, `。`) on single-sentence lines only. */
  readonly smartOmitPeriod?: boolean
  /** Join multiple sentences inline or one per line. */
  readonly sentenceSeparator?: SentenceJoinPolicy
  /** Target editor rejects line breaks; clamps `sentenceSeparator` to `'inline'`. */
  readonly singleLine?: boolean
}

export interface UtteranceSentence {
  /** Sentence body excluding its trailing sentence terminator. */
  readonly body: string
  /** Sentence terminator such as `'。'`, `'？'`, `'！'`, `'.'`, `'?'`, `'!'`, `'。」'`, or `''`. */
  readonly terminal: string
}

export interface FormattedUtterance {
  readonly text: string
  readonly sentences: readonly UtteranceSentence[]
  readonly spans: readonly { readonly start: number; readonly end: number }[]
  /** Plain declarative period omitted from the final line, for continuous dictation. */
  readonly omittedTailPeriod: '。' | '.' | ''
}

export const DEFAULT_VOICE_POST_PROCESS = {
  smartOmitPeriod: false,
  sentenceSeparator: 'inline' as SentenceJoinPolicy,
} as const

const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/g
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/
const URL_PATTERN = /https?:\/\/[^\s<>\]）】」』”’"]+/gi
const TRAILING_URL_PUNCT = /[.,!?;:)\]}"'’”」』】。！？；，、]+$/u

const CJK_SENTENCE_END = /[。！？]/u
const ASCII_SENTENCE_END = /[.!?]/
const CLOSING_DELIM = /[”’」』）)\]】"'》〉]/u
const DIGIT = /[0-9]/
const WORD_CHAR = /[\p{L}\p{N}]/u
const LATIN_OR_DIGIT = /[A-Za-z0-9]/
const HAN = /\p{Script=Han}/u

const ABBREVIATIONS = new Set([
  'etc', 'vs', 'cf', 'al', 'mr', 'mrs', 'ms', 'dr', 'prof',
  'jr', 'sr', 'st', 'no', 'fig', 'inc', 'ltd', 'co', 'corp',
  'p', 'pp', 'vol', 'ch', 'sec',
])
const DOTTED_ABBR = /(?:^|[^\p{L}\p{N}])(?:e\.g|i\.e)$/iu
const SINGLE_INITIAL = /(?:^|[\s([{"'“‘「『（【])([A-Z])$/
const DOTTED_INITIAL_TAIL = /\.[A-Za-z]$/
const HTML_ENTITY_TAIL = /&[A-Za-z0-9#]+$/

const OPEN_TO_CLOSE = new Map<string, string>([
  ['(', ')'],
  ['（', '）'],
  ['[', ']'],
  ['【', '】'],
  ['「', '」'],
  ['『', '』'],
  ['“', '”'],
  ['‘', '’'],
  ['《', '》'],
  ['〈', '〉'],
])
const CLOSE_CHARS = new Set(OPEN_TO_CLOSE.values())

const WORD_ATOM = '(?:(?![\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}])[\\p{L}\\p{N}])'
const LEXICAL_UNIT = new RegExp(
  `[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}]|${WORD_ATOM}+(?:['’]${WORD_ATOM}+)*`,
  'gu',
)

const LEADING_WRAP = /^[\s"'“‘「『（【([《〈]+/u
const ZH_REPAIR_CUE = /^(?:(?:啊|呃|哦|嗯|哎|唉|诶)[，,、\s]*)?(?:不对(?=$|[，,、。！？；：:!\s])|不是(?=[，,、。！？；：:!\s])|算了(?=$|[，,、。！？；：:!\s])|说错了|打错了|写错了|听错了|口误|更正一下|改一下口|我改一下|我是说|我的意思是|我意思是|重新说(?:一下|一遍)?|换句话说|哦不(?=$|[，,、。！？；：:!\s])|啊不(?=$|[，,、。！？；：:!\s])|哎不对|哎不(?=$|[，,、。！？；：:!\s]))/u
const EN_REPAIR_CUE = /^(?:(?:oh|um|uh|ah|er)[,.\s]+)?(?:(?:no|nope)[,;\s]+(?:wait|sorry|actually|i\s+mean|i\s+meant)\b|wait[,;\s]+(?:no|nope|actually|sorry|i\s+mean|i\s+meant)\b|actually[,;\s]+(?:no|nope|wait|make\s+that|never\s*mind|i\s+mean|i\s+meant)\b|scratch\s+that\b|never\s*mind\b|i\s+mean\b|i\s+meant\b|sorry[,;\s]+(?:i\s+mean|i\s+meant|make\s+that|no|actually)\b|make\s+that\b|correction[,:\s]+)/i

const STRIP_PUNCT_AND_SPACE = /[\p{P}\s]+/gu
const CJK_FULLWIDTH_PUNCT = /[，。！？；：、]/u

/** Strip all Unicode punctuation and whitespace to verify lexical identity. */
export function lexicalFingerprint(text: string): string {
  return text.replace(STRIP_PUNCT_AND_SPACE, '')
}

/** Return true when `after` preserves every non-punctuation, non-whitespace character of `before`. */
export function preservesLexicalContent(before: string, after: string): boolean {
  return lexicalFingerprint(before) === lexicalFingerprint(after)
}

/**
 * Count lexical units across scripts: 1 CJK/Kana/Thai character = 1 unit;
 * 1 space-delimited alphabetic/numeric word = 1 unit; punctuation/whitespace = 0.
 */
export function countLexicalUnits(text: string): number {
  let count = 0
  LEXICAL_UNIT.lastIndex = 0
  while (LEXICAL_UNIT.exec(text) !== null) count++
  return count
}

interface Range {
  readonly start: number
  readonly end: number
}

function mergeRanges(ranges: Range[]): Range[] {
  if (ranges.length <= 1) return ranges
  ranges.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: Range[] = [ranges[0]]
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1]
    const curr = ranges[i]
    if (curr.start <= prev.end) {
      if (curr.end > prev.end) merged[merged.length - 1] = { start: prev.start, end: curr.end }
    } else {
      merged.push(curr)
    }
  }
  return merged
}

function trimSpan(text: string, start: number, end: number): Range | undefined {
  let s = start
  let e = end
  while (s < e && /\s/u.test(text[s])) s++
  while (e > s && /\s/u.test(text[e - 1])) e--
  return s < e ? { start: s, end: e } : undefined
}

function findCodeAndUrlRanges(line: string): Range[] {
  const ranges: Range[] = []
  let i = 0
  while (i < line.length) {
    if (line[i] !== '`') { i++; continue }
    let ticks = 0
    while (i + ticks < line.length && line[i + ticks] === '`') ticks++
    const closePattern = '`'.repeat(ticks)
    let search = i + ticks
    let found = -1
    while (search < line.length) {
      const idx = line.indexOf(closePattern, search)
      if (idx < 0) break
      let run = 0
      while (idx + run < line.length && line[idx + run] === '`') run++
      if (run === ticks) { found = idx; break }
      search = idx + run
    }
    if (found >= 0) {
      ranges.push({ start: i, end: found + ticks })
      i = found + ticks
    } else {
      i += ticks
    }
  }

  const codeRanges = mergeRanges(ranges)
  const inCode = (pos: number) => codeRanges.some(r => pos >= r.start && pos < r.end)
  URL_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = URL_PATTERN.exec(line)) !== null) {
    if (inCode(match.index)) continue
    const cleaned = match[0].replace(TRAILING_URL_PUNCT, '')
    if (cleaned.length > 0) {
      ranges.push({ start: match.index, end: match.index + cleaned.length })
    }
  }
  return mergeRanges(ranges)
}

function findLastOpen(stack: readonly { readonly close: string; readonly start: number }[], close: string): number {
  for (let idx = stack.length - 1; idx >= 0; idx--) {
    if (stack[idx].close === close) return idx
  }
  return -1
}

function findProtectedRanges(line: string, maxQuoteUnits: number): readonly Range[] {
  const codeAndUrls = findCodeAndUrlRanges(line)
  const pairs: Range[] = [...codeAndUrls]
  const stack: { readonly close: string; readonly start: number }[] = []

  let rangeIdx = 0
  let i = 0
  while (i < line.length) {
    while (rangeIdx < codeAndUrls.length && codeAndUrls[rangeIdx].end <= i) rangeIdx++
    if (rangeIdx < codeAndUrls.length && i >= codeAndUrls[rangeIdx].start) {
      i = codeAndUrls[rangeIdx].end
      continue
    }
    const ch = line[i]
    if (ch === '"') {
      const openIdx = findLastOpen(stack, '"')
      if (openIdx >= 0) {
        const opened = stack.splice(openIdx, 1)[0]
        if (countLexicalUnits(line.slice(opened.start, i + 1)) <= maxQuoteUnits) {
          pairs.push({ start: opened.start, end: i + 1 })
        }
      } else {
        stack.push({ close: '"', start: i })
      }
    } else if (OPEN_TO_CLOSE.has(ch)) {
      stack.push({ close: OPEN_TO_CLOSE.get(ch)!, start: i })
    } else if (CLOSE_CHARS.has(ch)) {
      const openIdx = findLastOpen(stack, ch)
      if (openIdx >= 0) {
        const opened = stack.splice(openIdx, 1)[0]
        if (countLexicalUnits(line.slice(opened.start, i + 1)) <= maxQuoteUnits) {
          pairs.push({ start: opened.start, end: i + 1 })
        }
      }
    }
    i++
  }

  return mergeRanges(pairs)
}

function isProtectedDot(line: string, pos: number): boolean {
  const prev = pos > 0 ? line[pos - 1] : undefined
  const next = pos + 1 < line.length ? line[pos + 1] : undefined
  if (prev === '.' || next === '.') return true
  if (prev && next && WORD_CHAR.test(prev) && WORD_CHAR.test(next)) return true
  if (prev && LATIN_OR_DIGIT.test(prev) && next && LATIN_OR_DIGIT.test(next)) return true
  if (next && !/\s/u.test(next) && !CLOSING_DELIM.test(next) && !ASCII_SENTENCE_END.test(next) && !CJK_SENTENCE_END.test(next)) {
    return true
  }
  const before = line.slice(0, pos)
  if (DOTTED_ABBR.test(before)) return true
  if (DOTTED_INITIAL_TAIL.test(before)) return true
  if (SINGLE_INITIAL.test(before)) return true
  const wordMatch = /([A-Za-z]+)$/.exec(before)
  if (wordMatch && ABBREVIATIONS.has(wordMatch[1].toLowerCase())) return true
  return false
}

/**
 * Return `'。'` or `'.'` when `terminal` is a single plain declarative period
 * that may be omitted under `smartOmitPeriod`, or `''` for every other terminator
 * (`?`, `？`, `!`, `！`, ellipses, quotes/brackets, abbreviations, decimals, code).
 */
export function isOmittablePeriod(body: string, terminal: string): '。' | '.' | '' {
  if (!body) return ''
  if (terminal === '。') return '。'
  if (terminal !== '.') return ''
  const codeRanges = findCodeAndUrlRanges(body)
  if (codeRanges.some(range => range.end === body.length)) return ''
  const last = body[body.length - 1]
  if (last === '.' || CLOSING_DELIM.test(last)) return ''
  if (isProtectedDot(`${body}.`, body.length)) return ''
  return '.'
}

interface LineBlock {
  readonly kind: 'code' | 'prose'
  readonly start: number
  readonly end: number
}

function iterBlocks(text: string): LineBlock[] {
  const blocks: LineBlock[] = []
  let fence: { readonly char: string; readonly length: number; readonly start: number } | undefined
  let cursor = 0

  while (cursor <= text.length) {
    LINE_BREAK.lastIndex = cursor
    const match = LINE_BREAK.exec(text)
    const lineEnd = match ? match.index : text.length
    const nextCursor = match ? match.index + match[0].length : text.length + 1
    const lineText = text.slice(cursor, lineEnd)

    if (fence) {
      const close = FENCE_CLOSE.exec(lineText)
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
        blocks.push({ kind: 'code', start: fence.start, end: lineEnd })
        fence = undefined
      }
    } else {
      const open = FENCE_OPEN.exec(lineText)
      const isFenceOpen = open && (open[1][0] === '~' || !open[2].includes('`'))
      if (isFenceOpen) {
        fence = { char: open[1][0], length: open[1].length, start: cursor }
      } else {
        const trimmed = trimSpan(text, cursor, lineEnd)
        if (trimmed) blocks.push({ kind: 'prose', start: trimmed.start, end: trimmed.end })
      }
    }

    cursor = nextCursor
  }

  if (fence) {
    blocks.push({ kind: 'code', start: fence.start, end: text.length })
  }
  return blocks
}

function normalizeProseSegment(segment: string): string {
  if (!segment) return segment
  let out = segment
  // Convert ASCII comma adjacent to Han characters (even across horizontal spaces, outside numbers) to `，`.
  out = out.replace(/([ \t]*),([ \t]*)/g, (full, lead: string, trail: string, offset: number, src: string) => {
    const prev = offset > 0 ? src[offset - 1] : ''
    const next = offset + full.length < src.length ? src[offset + full.length] : ''
    if (!lead && !trail && DIGIT.test(prev) && DIGIT.test(next)) return full
    return HAN.test(prev) || HAN.test(next) ? '，' : full
  })
  // Convert a single ASCII period immediately after a Han character or converted `，` (not part of `..` or token) to `。`.
  out = out.replace(/\./g, (ch, offset: number, src: string) => {
    const prev = offset > 0 ? src[offset - 1] : ''
    const next = offset + 1 < src.length ? src[offset + 1] : ''
    if (prev === '.' || next === '.' || (!HAN.test(prev) && prev !== '，') || (next && WORD_CHAR.test(next))) return ch
    return '。'
  })
  // Strip horizontal spaces adjacent to full-width CJK punctuation, then collapse duplicate commas/periods.
  out = out.replace(/[ \t]+(?=[，。！？；：、])/gu, '')
  out = out.replace(/(?<=[，。！？；：、])[ \t]+/gu, '')
  out = out.replace(/，{2,}/gu, '，')
  out = out.replace(/。{2,}|，。|。，/gu, '。')
  out = out.replace(/,{2,}/g, ',')
  return out
}

function normalizeProseLine(line: string): string {
  const protectedRanges = findCodeAndUrlRanges(line)
  if (protectedRanges.length === 0) return normalizeProseSegment(line)
  let out = ''
  let cursor = 0
  for (const range of protectedRanges) {
    if (range.start > cursor) out += normalizeProseSegment(line.slice(cursor, range.start))
    out += line.slice(range.start, range.end)
    cursor = range.end
  }
  if (cursor < line.length) out += normalizeProseSegment(line.slice(cursor))
  return out
}

function splitLineSentences(line: string): UtteranceSentence[] {
  if (!line) return []
  const protectedRanges = findProtectedRanges(line, 64)
  const sentences: UtteranceSentence[] = []
  let rangeIdx = 0
  let sentStart = 0
  let i = 0

  while (i < line.length) {
    while (rangeIdx < protectedRanges.length && protectedRanges[rangeIdx].end <= i) rangeIdx++
    if (rangeIdx < protectedRanges.length && i >= protectedRanges[rangeIdx].start) {
      i = protectedRanges[rangeIdx].end
      continue
    }

    const ch = line[i]
    let termStart = -1
    let termEnd = -1

    if (CJK_SENTENCE_END.test(ch)) {
      termStart = i
      termEnd = i + 1
      while (termEnd < line.length && (CJK_SENTENCE_END.test(line[termEnd]) || ASCII_SENTENCE_END.test(line[termEnd]))) {
        termEnd++
      }
    } else if (ASCII_SENTENCE_END.test(ch)) {
      if (ch === '.' && isProtectedDot(line, i)) {
        i++
        continue
      }
      termStart = i
      termEnd = i + 1
      while (termEnd < line.length && (ASCII_SENTENCE_END.test(line[termEnd]) || CJK_SENTENCE_END.test(line[termEnd]))) {
        termEnd++
      }
    }

    if (termStart >= 0) {
      while (termEnd < line.length && CLOSING_DELIM.test(line[termEnd])) termEnd++
      const bodySpan = trimSpan(line, sentStart, termStart)
      const terminal = line.slice(termStart, termEnd)
      if (bodySpan) {
        sentences.push({ body: line.slice(bodySpan.start, bodySpan.end), terminal })
      } else if (sentences.length > 0) {
        const prev = sentences[sentences.length - 1]
        sentences[sentences.length - 1] = { body: prev.body, terminal: prev.terminal + terminal }
      } else {
        sentences.push({ body: terminal, terminal: '' })
      }
      sentStart = termEnd
      i = termEnd
      continue
    }

    i++
  }

  const tail = trimSpan(line, sentStart, line.length)
  if (tail) {
    sentences.push({ body: line.slice(tail.start, tail.end), terminal: '' })
  }
  return sentences
}

function parseLines(rawText: string): { readonly kind: 'code' | 'prose'; readonly sentences: readonly UtteranceSentence[] }[] {
  const lines: { readonly kind: 'code' | 'prose'; readonly sentences: readonly UtteranceSentence[] }[] = []
  for (const block of iterBlocks(rawText)) {
    const raw = rawText.slice(block.start, block.end)
    if (block.kind === 'code') {
      lines.push({ kind: 'code', sentences: [{ body: raw, terminal: '' }] })
    } else {
      const normalized = normalizeProseLine(raw)
      const sentences = splitLineSentences(normalized)
      if (sentences.length > 0) lines.push({ kind: 'prose', sentences })
    }
  }
  return lines
}

/**
 * Parse a raw speech transcript into a structured list of sentences without
 * changing any lexical token. Preserves fenced code blocks, inline code, URLs,
 * decimals, versions, abbreviations, ellipses, and balanced quotes/brackets.
 */
export function parseUtteranceSentences(rawText: string): readonly UtteranceSentence[] {
  if (!rawText) return []
  return parseLines(rawText).flatMap(line => line.sentences)
}

function needsInlineGap(left: string, right: string): boolean {
  if (!left || !right) return false
  if (/\s$/u.test(left) || /^\s/u.test(right)) return false
  if (CJK_FULLWIDTH_PUNCT.test(left[left.length - 1])) return false
  return (/[.!?]$/.test(left) || LATIN_OR_DIGIT.test(left[left.length - 1])) && LATIN_OR_DIGIT.test(right[0])
}

/**
 * Format a sentence list into display text and sentence spans under the exact
 * per-line rule:
 * - `smartOmitPeriod === false`: keep all terminators.
 * - `smartOmitPeriod === true` + effective `'inline'`: omit a plain period only
 *   on a 1-sentence line (when `!precededByInlineSentence`); multi-sentence lines
 *   keep periods on every sentence including the final one.
 * - `smartOmitPeriod === true` + effective `'newline'`: each sentence occupies
 *   its own line, so omit plain periods on every sentence while keeping `?`, `!`, etc.
 */
export function formatUtterance(
  sentences: readonly UtteranceSentence[],
  options?: VoicePostProcessOptions & { readonly precededByInlineSentence?: boolean },
): FormattedUtterance {
  if (sentences.length === 0) {
    return { text: '', sentences: [], spans: [], omittedTailPeriod: '' }
  }
  const smartOmitPeriod = options?.smartOmitPeriod === true
  const separator: SentenceJoinPolicy = options?.singleLine
    ? 'inline'
    : options?.sentenceSeparator === 'newline' ? 'newline' : 'inline'
  const precededByInline = options?.precededByInlineSentence === true

  const parts: string[] = []
  const spans: { readonly start: number; readonly end: number }[] = []
  let cursor = 0
  let omittedTailPeriod: '。' | '.' | '' = ''

  if (separator === 'newline') {
    for (let i = 0; i < sentences.length; i++) {
      const sentence = sentences[i]
      if (i > 0) {
        parts.push('\n')
        cursor += 1
      }
      const omittable = smartOmitPeriod ? isOmittablePeriod(sentence.body, sentence.terminal) : ''
      const rendered = omittable ? sentence.body : `${sentence.body}${sentence.terminal}`
      parts.push(rendered)
      spans.push({ start: cursor, end: cursor + rendered.length })
      cursor += rendered.length
      if (i === sentences.length - 1) omittedTailPeriod = omittable
    }
  } else {
    const keepPeriods = sentences.length >= 2 || precededByInline
    let prev = ''
    for (let i = 0; i < sentences.length; i++) {
      const sentence = sentences[i]
      const omittable = smartOmitPeriod && !keepPeriods ? isOmittablePeriod(sentence.body, sentence.terminal) : ''
      const rendered = omittable ? sentence.body : `${sentence.body}${sentence.terminal}`
      if (i > 0 && needsInlineGap(prev, rendered)) {
        parts.push(' ')
        cursor += 1
      }
      parts.push(rendered)
      spans.push({ start: cursor, end: cursor + rendered.length })
      cursor += rendered.length
      prev = rendered
      if (i === sentences.length - 1) omittedTailPeriod = omittable
    }
  }

  return { text: parts.join(''), sentences, spans, omittedTailPeriod }
}

/**
 * Full Stage 1 voice transcript post-processing: parse raw ASR text into
 * structured lines/sentences, normalize engine artifacts, format according to
 * `options`, and verify strict lexical invariance.
 */
export function postProcessTranscript(
  rawText: string,
  options?: VoicePostProcessOptions & { readonly precededByInlineSentence?: boolean },
): FormattedUtterance {
  const trimmed = rawText.trim()
  if (!trimmed) {
    return { text: '', sentences: [], spans: [], omittedTailPeriod: '' }
  }
  const lines = parseLines(rawText)
  if (lines.length === 0) {
    return { text: trimmed, sentences: [{ body: trimmed, terminal: '' }], spans: [{ start: 0, end: trimmed.length }], omittedTailPeriod: '' }
  }

  const separator: SentenceJoinPolicy = options?.singleLine
    ? 'inline'
    : options?.sentenceSeparator === 'newline' ? 'newline' : 'inline'
  const smartOmitPeriod = options?.smartOmitPeriod === true
  const precededByInline = options?.precededByInlineSentence === true

  const textParts: string[] = []
  const allSentences: UtteranceSentence[] = []
  const allSpans: { readonly start: number; readonly end: number }[] = []
  let cursor = 0
  let omittedTailPeriod: '。' | '.' | '' = ''

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (i > 0) {
      textParts.push('\n')
      cursor += 1
    }
    const lineFormatted = line.kind === 'code'
      ? {
          text: line.sentences[0].body,
          sentences: line.sentences,
          spans: [{ start: 0, end: line.sentences[0].body.length }],
          omittedTailPeriod: '' as const,
        }
      : formatUtterance(line.sentences, {
          smartOmitPeriod,
          sentenceSeparator: separator,
          singleLine: options?.singleLine,
          precededByInlineSentence: i === 0 && precededByInline,
        })
    textParts.push(lineFormatted.text)
    allSentences.push(...lineFormatted.sentences)
    for (const span of lineFormatted.spans) {
      allSpans.push({ start: cursor + span.start, end: cursor + span.end })
    }
    cursor += lineFormatted.text.length
    if (i === lines.length - 1) omittedTailPeriod = lineFormatted.omittedTailPeriod
  }

  const text = textParts.join('')
  if (!preservesLexicalContent(rawText, text)) {
    return {
      text: trimmed,
      sentences: [{ body: trimmed, terminal: '' }],
      spans: [{ start: 0, end: trimmed.length }],
      omittedTailPeriod: '',
    }
  }
  return { text, sentences: allSentences, spans: allSpans, omittedTailPeriod }
}

/**
 * Compute the separator prefix and inline-continuation flag when a follow-up
 * dictation appends immediately to the previous one without intervening edits.
 */
export function continuationJoinPrefix(
  omittedTailPeriod: '。' | '.' | '',
  nextText: string,
  options?: VoicePostProcessOptions,
): { readonly joinPrefix: string; readonly precededByInlineSentence: boolean } {
  const separator: SentenceJoinPolicy = options?.singleLine
    ? 'inline'
    : options?.sentenceSeparator === 'newline' ? 'newline' : 'inline'
  if (separator === 'newline') {
    return { joinPrefix: '\n', precededByInlineSentence: false }
  }
  if (omittedTailPeriod === '。') {
    return { joinPrefix: '。', precededByInlineSentence: true }
  }
  if (omittedTailPeriod === '.') {
    const needsSpace = /^\S/u.test(nextText)
    return { joinPrefix: needsSpace ? '. ' : '.', precededByInlineSentence: true }
  }
  return { joinPrefix: '', precededByInlineSentence: true }
}

/** Split text into lines preserving each line's leading/trailing horizontal whitespace. */
function splitRawLines(text: string): { readonly lead: string; readonly core: string; readonly trail: string; readonly eol: string }[] {
  const result: { readonly lead: string; readonly core: string; readonly trail: string; readonly eol: string }[] = []
  let cursor = 0
  while (cursor <= text.length) {
    LINE_BREAK.lastIndex = cursor
    const match = LINE_BREAK.exec(text)
    const lineEnd = match ? match.index : text.length
    const eol = match ? match[0] : ''
    const raw = text.slice(cursor, lineEnd)
    const coreStart = raw.length - raw.trimStart().length
    const coreEnd = raw.trimEnd().length
    if (coreStart >= coreEnd) {
      result.push({ lead: raw, core: '', trail: '', eol })
    } else {
      result.push({ lead: raw.slice(0, coreStart), core: raw.slice(coreStart, coreEnd), trail: raw.slice(coreEnd), eol })
    }
    if (!match) break
    cursor = match.index + match[0].length
  }
  return result
}

function endsWithSentenceTerminator(text: string): boolean {
  const trimmed = text.trimEnd()
  if (!trimmed) return false
  return /[。！？.!?”’」』）)\]】"'》〉]$/u.test(trimmed)
}

/**
 * Align the trailing period of a model-polished result with the user's
 * `smartOmitPeriod` preference (for dictation) or with an unpunctuated
 * selection's original ending (for selection polish).
 */
export function alignPolishedPunctuation(
  inputText: string,
  polishedText: string,
  options: { readonly smartOmitPeriod: boolean; readonly selection?: boolean },
): { readonly text: string; readonly omittedTailPeriod: '。' | '.' | '' } {
  if (!polishedText) return { text: polishedText, omittedTailPeriod: '' }

  if (options.selection) {
    if (endsWithSentenceTerminator(inputText)) return { text: polishedText, omittedTailPeriod: '' }
    const outLines = splitRawLines(polishedText)
    const nonEmpty = outLines.filter(line => line.core.length > 0)
    if (nonEmpty.length !== 1) return { text: polishedText, omittedTailPeriod: '' }
    const target = nonEmpty[0]
    const sentences = splitLineSentences(target.core)
    if (sentences.length !== 1) return { text: polishedText, omittedTailPeriod: '' }
    const omittable = isOmittablePeriod(sentences[0].body, sentences[0].terminal)
    if (!omittable) return { text: polishedText, omittedTailPeriod: '' }
    const rebuilt = outLines.map(line =>
      line === target ? `${line.lead}${sentences[0].body}${line.trail}${line.eol}` : `${line.lead}${line.core}${line.trail}${line.eol}`,
    ).join('')
    return { text: rebuilt, omittedTailPeriod: '' }
  }

  if (!options.smartOmitPeriod) {
    return { text: polishedText, omittedTailPeriod: '' }
  }

  const inLines = splitRawLines(inputText).filter(line => line.core.length > 0)
  const outLines = splitRawLines(polishedText)
  const nonEmptyOut = outLines.filter(line => line.core.length > 0)
  const sameLineCount = inLines.length === nonEmptyOut.length

  let nonEmptyIdx = 0
  let omittedTailPeriod: '。' | '.' | '' = ''
  const parts: string[] = []

  for (const line of outLines) {
    if (!line.core) {
      parts.push(`${line.lead}${line.trail}${line.eol}`)
      continue
    }
    const isLast = nonEmptyIdx === nonEmptyOut.length - 1
    const inCore = sameLineCount ? inLines[nonEmptyIdx].core : ''
    const inSentences = inCore ? splitLineSentences(inCore) : []
    const inLast = inSentences.at(-1)
    const inTailPeriod = inLast ? isOmittablePeriod(inLast.body, inLast.terminal) : ''
    const intentionallyKeptPeriod = sameLineCount && inSentences.length === 1 && inTailPeriod !== ''

    const outSentences = splitLineSentences(line.core)
    let core = line.core
    let omitted: '。' | '.' | '' = ''
    if (!intentionallyKeptPeriod && outSentences.length === 1) {
      omitted = isOmittablePeriod(outSentences[0].body, outSentences[0].terminal)
      if (omitted) core = outSentences[0].body
    } else if (
      inTailPeriod
      && (intentionallyKeptPeriod || outSentences.length >= 2)
      && outSentences.length > 0
      && !outSentences.at(-1)!.terminal
      && !endsWithSentenceTerminator(core)
    ) {
      core = `${core}${inTailPeriod}`
    }
    if (isLast) omittedTailPeriod = omitted
    parts.push(`${line.lead}${core}${line.trail}${line.eol}`)
    nonEmptyIdx++
  }

  return { text: parts.join(''), omittedTailPeriod }
}

/**
 * Determine whether a delivered or edited dictation passage ends with an
 * omitted plain period that should be restored on an immediate inline continuation.
 */
export function resolveOmittedTailPeriod(
  deliveredText: string,
  priorOmittedPeriod: '。' | '.' | '',
  hadSourcePeriod: boolean,
  smartOmitPeriod: boolean,
): '。' | '.' | '' {
  if (!smartOmitPeriod) return ''
  const last = parseUtteranceSentences(deliveredText).at(-1)
  if (!last || last.terminal) return ''
  if (priorOmittedPeriod) return priorOmittedPeriod
  if (hadSourcePeriod) return HAN.test(deliveredText) ? '。' : '.'
  return ''
}

function startsWithRepairCue(slice: string): boolean {
  const cleaned = slice.replace(LEADING_WRAP, '')
  return ZH_REPAIR_CUE.test(cleaned) || EN_REPAIR_CUE.test(cleaned)
}

function splitPrimarySpans(line: string, protectedRanges: readonly Range[]): Range[] {
  const spans: Range[] = []
  let rangeIdx = 0
  let sentStart = 0
  let i = 0

  while (i < line.length) {
    while (rangeIdx < protectedRanges.length && protectedRanges[rangeIdx].end <= i) rangeIdx++
    if (rangeIdx < protectedRanges.length && i >= protectedRanges[rangeIdx].start) {
      i = protectedRanges[rangeIdx].end
      continue
    }

    const ch = line[i]
    let end = -1

    if (/[。！？；]/u.test(ch)) {
      end = i + 1
      while (end < line.length && (/[。！？；]/u.test(line[end]) || ASCII_SENTENCE_END.test(line[end]))) end++
    } else if (ch === ';') {
      if (!HTML_ENTITY_TAIL.test(line.slice(0, i))) end = i + 1
    } else if (ASCII_SENTENCE_END.test(ch)) {
      if (ch === '.' && isProtectedDot(line, i)) {
        i++
        continue
      }
      end = i + 1
      while (end < line.length && (ASCII_SENTENCE_END.test(line[end]) || /[。！？；]/u.test(line[end]))) end++
    }

    if (end > 0) {
      while (end < line.length && CLOSING_DELIM.test(line[end])) end++
      const span = trimSpan(line, sentStart, end)
      if (span) spans.push(span)
      sentStart = end
      i = end
      continue
    }

    i++
  }

  const tail = trimSpan(line, sentStart, line.length)
  if (tail) spans.push(tail)
  return spans
}

function isClauseDelimiterAt(line: string, pos: number): number {
  const ch = line[pos]
  if (ch === '…') {
    let end = pos + 1
    while (end < line.length && line[end] === '…') end++
    return end
  }
  if (ch === '.' && line[pos + 1] === '.' && line[pos + 2] === '.') {
    let end = pos + 3
    while (end < line.length && line[end] === '.') end++
    return end
  }
  if (ch === '，' || ch === '、' || ch === '；') {
    let end = pos + 1
    while (end < line.length && /[，,、：:；;]/u.test(line[end])) end++
    return end
  }
  if (ch === ',' || ch === ':' || ch === '：') {
    const prev = pos > 0 ? line[pos - 1] : undefined
    const next = pos + 1 < line.length ? line[pos + 1] : undefined
    if (prev && next && DIGIT.test(prev) && DIGIT.test(next)) return -1
    let end = pos + 1
    while (end < line.length && /[，,、：:；;]/u.test(line[end])) end++
    return end
  }
  if (ch === ';' && !HTML_ENTITY_TAIL.test(line.slice(0, pos))) {
    let end = pos + 1
    while (end < line.length && /[，,、：:；;]/u.test(line[end])) end++
    return end
  }
  return -1
}

function splitOverlongSpan(
  line: string,
  span: Range,
  protectedRanges: readonly Range[],
  minUnits: number,
  effectiveMax: number,
): Range[] {
  const clauses: Range[] = []
  let rangeIdx = 0
  let partStart = span.start
  let i = span.start

  while (i < span.end) {
    while (rangeIdx < protectedRanges.length && protectedRanges[rangeIdx].end <= i) rangeIdx++
    if (rangeIdx < protectedRanges.length && i >= protectedRanges[rangeIdx].start) {
      i = Math.min(span.end, protectedRanges[rangeIdx].end)
      continue
    }
    const delimEnd = isClauseDelimiterAt(line, i)
    if (delimEnd > 0 && delimEnd <= span.end) {
      const part = trimSpan(line, partStart, delimEnd)
      if (part) clauses.push(part)
      partStart = delimEnd
      i = delimEnd
      continue
    }
    i++
  }

  const tail = trimSpan(line, partStart, span.end)
  if (tail) clauses.push(tail)
  if (clauses.length <= 1) return [span]

  const packed: { start: number; end: number; units: number }[] = []
  for (const clause of clauses) {
    const clauseUnits = countLexicalUnits(line.slice(clause.start, clause.end))
    const prev = packed.at(-1)
    if (prev && prev.units + clauseUnits <= effectiveMax) {
      packed[packed.length - 1] = { start: prev.start, end: clause.end, units: prev.units + clauseUnits }
    } else {
      packed.push({ start: clause.start, end: clause.end, units: clauseUnits })
    }
  }

  if (packed.length >= 2 && packed[packed.length - 1].units < minUnits) {
    const last = packed.pop()!
    const prev = packed[packed.length - 1]
    packed[packed.length - 1] = { start: prev.start, end: last.end, units: prev.units + last.units }
  }

  return packed.map(({ start, end }) => ({ start, end }))
}

/**
 * Group prose lines into sentence-sized UTF-16 spans for bounded model calls,
 * splitting overlong sentences at clause delimiters and merging tiny fragments
 * or explicit self-corrections back into the preceding chunk.
 */
export function groupSpansForModel(
  text: string,
  options?: { readonly minUnits?: number; readonly maxUnits?: number; readonly mergeRepairs?: boolean },
): readonly { readonly start: number; readonly end: number }[] {
  if (!text) return []
  const minUnits = options?.minUnits ?? 8
  const maxUnits = options?.maxUnits ?? 48
  const mergeRepairs = options?.mergeRepairs ?? true
  const effectiveMax = Math.max(minUnits, maxUnits)
  const repairCeiling = effectiveMax + Math.max(minUnits, Math.ceil(effectiveMax * 0.5))

  const result: { readonly start: number; readonly end: number }[] = []
  for (const block of iterBlocks(text)) {
    if (block.kind !== 'prose') continue
    const line = text.slice(block.start, block.end)
    if (countLexicalUnits(line) === 0) continue

    const protectedRanges = findProtectedRanges(line, effectiveMax)
    const primary = splitPrimarySpans(line, protectedRanges)
    const expanded: { start: number; end: number; units: number }[] = []

    for (const sent of primary) {
      const sentUnits = countLexicalUnits(line.slice(sent.start, sent.end))
      if (sentUnits === 0) continue
      if (sentUnits > effectiveMax) {
        for (const sub of splitOverlongSpan(line, sent, protectedRanges, minUnits, effectiveMax)) {
          const units = countLexicalUnits(line.slice(sub.start, sub.end))
          if (units > 0) expanded.push({ start: sub.start, end: sub.end, units })
        }
      } else {
        expanded.push({ start: sent.start, end: sent.end, units: sentUnits })
      }
    }

    if (!expanded.length) continue
    const merged: { start: number; end: number; units: number }[] = [expanded[0]]
    for (let i = 1; i < expanded.length; i++) {
      const curr = expanded[i]
      const prev = merged[merged.length - 1]
      const isLast = i === expanded.length - 1
      const repair = mergeRepairs && startsWithRepairCue(line.slice(curr.start, curr.end))
      const shouldMerge =
        prev.units < minUnits
        || (curr.units < minUnits && (isLast || prev.units + curr.units <= repairCeiling))
        || (repair && prev.units + curr.units <= repairCeiling)
      if (shouldMerge) {
        merged[merged.length - 1] = {
          start: prev.start,
          end: curr.end,
          units: countLexicalUnits(line.slice(prev.start, curr.end)),
        }
      } else {
        merged.push(curr)
      }
    }

    for (const chunk of merged) {
      const trimmed = trimSpan(text, block.start + chunk.start, block.start + chunk.end)
      if (trimmed) result.push(trimmed)
    }
  }
  return result
}
