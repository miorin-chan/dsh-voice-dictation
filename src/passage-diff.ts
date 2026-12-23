/**
 * Word-level edits between a transcript and its refinement. The segments are
 * lossless: choosing every `before` rebuilds the transcript, and choosing every
 * `after` rebuilds the refinement, whitespace included.
 */

export interface PassageEditStep {
  readonly nodeId: string | null
  readonly morphismId: string | null
  readonly text: string
}

export interface PassageEditAdvisory {
  readonly severity: 'info' | 'warn'
  readonly code?: string
  readonly message: string
}

export type PassageSegment =
  | { readonly kind: 'same'; readonly text: string }
  | {
      readonly kind: 'edit'
      readonly before: string
      readonly after: string
      readonly restored: boolean
      /** Ordered step snapshots `[original, step1, ..., final]` when backed by a PipelineTrace. */
      readonly steps?: readonly PassageEditStep[]
      /** Current index into `steps` (`0` = original, `steps.length - 1` = final). */
      readonly activeStep?: number
      /** Optional span-level advisories attached to this edit. */
      readonly advisories?: readonly PassageEditAdvisory[]
    }

export type PassageDiff = readonly PassageSegment[]
type PassageEdit = Extract<PassageSegment, { kind: 'edit' }>

const WORD = /[\p{L}\p{N}]/u
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u
/** Bound the alignment table. A larger rewrite becomes one edit. */
const MAX_CELLS = 4_000_000

let segmenter: Intl.Segmenter | undefined

function words(text: string): string[] {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' })
  return Array.from(segmenter.segment(text), item => item.segment)
}

function letters(text: string): number {
  return Array.from(text).filter(char => WORD.test(char)).length
}

/** Whether cutting between two characters would split a word written with spaces. */
function joined(left: string | undefined, right: string | undefined): boolean {
  return !!left && !!right && WORD.test(left) && WORD.test(right) && !UNSPACED.test(left) && !UNSPACED.test(right)
}

function same(text: string): PassageSegment { return { kind: 'same', text } }
function edit(before: string, after: string, restored: boolean): PassageSegment { return { kind: 'edit', before, after, restored } }

/** Pair up equal words by longest common subsequence, in order. */
function align(a: readonly string[], b: readonly string[]): (readonly [number, number])[] {
  if (!a.length || !b.length || a.length * b.length > MAX_CELLS) return []
  const width = b.length + 1
  const table = new Uint32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
  }
  const pairs: (readonly [number, number])[] = []
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j]) pairs.push([i++, j++])
    else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i++
    else j++
  }
  return pairs
}

/** Segmentation depends on context, so `先别 → 先` can hide a plain removal of `别`. */
function narrow({ before, after, restored }: PassageEdit): PassageSegment[] {
  if (before === after) return [same(before)]
  const a = Array.from(before), b = Array.from(after)
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const left = a.slice(head, a.length - tail), right = b.slice(head, b.length - tail)
  const changed = left.length ? left : right
  if (!head && !tail || left.length && right.length
    || joined(a[head - 1], changed[0]) || joined(changed.at(-1), a[a.length - tail])) return [edit(before, after, restored)]
  return [
    ...head ? [same(a.slice(0, head).join(''))] : [],
    edit(left.join(''), right.join(''), restored),
    ...tail ? [same(a.slice(a.length - tail).join(''))] : [],
  ]
}

const size = (item: PassageEdit) => Math.max(letters(item.before), letters(item.after))

/** A gap of blanks, or a lone word character between longer edits, reads as part of one edit. */
function bridges(gap: string, left: PassageEdit, right: PassageEdit): boolean {
  if (!gap.trim()) return true
  return Array.from(gap.trim()).length === 1 && letters(gap) === 1 && size(left) > 1 && size(right) > 1
}

function append(result: PassageSegment[], next: PassageSegment): PassageSegment[] {
  const last = result.at(-1)
  if (next.kind === 'same') {
    if (!next.text) return result
    if (last?.kind === 'same') result[result.length - 1] = same(last.text + next.text)
    else result.push(next)
    return result
  }
  const previous = last?.kind === 'same' ? result.at(-2) : last
  const gap = last?.kind === 'same' ? last.text : ''
  if (previous?.kind === 'edit' && bridges(gap, previous, next)) {
    result.splice(result.length - (gap ? 2 : 1))
    result.push(edit(previous.before + gap + next.before, previous.after + gap + next.after, next.restored))
  } else result.push(next)
  return result
}

function mergeSame(result: PassageSegment[], item: PassageSegment): PassageSegment[] {
  if (item.kind === 'same' && !item.text) return result
  const last = result.at(-1)
  if (item.kind === 'same' && last?.kind === 'same') result[result.length - 1] = same(last.text + item.text)
  else result.push(item)
  return result
}

/** Compare whole words so an edit reads as a word, not as scattered letters. */
export function diffPassage(original: string, refined: string, restored = false): PassageDiff {
  const a = words(original), b = words(refined)
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const left = a.slice(head, a.length - tail), right = b.slice(head, b.length - tail)
  const raw: PassageSegment[] = [same(a.slice(0, head).join(''))]
  let i = 0, j = 0
  for (const [x, y] of [...align(left, right), [left.length, right.length] as const]) {
    if (x > i || y > j) raw.push(edit(left.slice(i, x).join(''), right.slice(j, y).join(''), restored))
    if (x < left.length) raw.push(same(left[x]))
    i = x + 1
    j = y + 1
  }
  raw.push(same(a.slice(a.length - tail).join('')))
  return raw.reduce(append, [])
    .flatMap(item => item.kind === 'edit' ? narrow(item) : [item])
    .reduce<PassageSegment[]>(mergeSame, [])
}

/** Join two diffs with an unchanged separator while preserving each edit's restored state. */
export function concatDiff(left: PassageDiff, separator: string, right: PassageDiff): PassageDiff {
  return [...left, ...separator ? [same(separator)] : [], ...right].reduce(mergeSame, [])
}

/** The wording of one segment that is in the draft. */
export function shownText(segment: PassageSegment): string {
  if (segment.kind === 'same') return segment.text
  if (segment.steps && segment.activeStep !== undefined) {
    return segment.steps[segment.activeStep]?.text ?? (segment.restored ? segment.before : segment.after)
  }
  return segment.restored ? segment.before : segment.after
}

/** The passage as currently chosen, edit by edit. */
export function passageText(diff: PassageDiff): string {
  return diff.map(shownText).join('')
}

/** Whether an edit changes more than blanks. Blank-only edits stay unmarked. */
export function isVisibleEdit(segment: PassageSegment): segment is PassageEdit {
  return segment.kind === 'edit' && (
    segment.steps ? segment.steps.some(step => step.text.trim()) : !!(segment.before + segment.after).trim()
  )
}

/** Whether every edit a reader can see has returned to the original wording. */
export function isRestored(diff: PassageDiff): boolean {
  const visible = diff.filter(isVisibleEdit)
  return (visible.length ? visible : diff).every(item => item.kind === 'same' || item.restored)
}

export function restoreAll(diff: PassageDiff, restored: boolean): PassageDiff {
  return diff.map(item => item.kind !== 'edit' ? item : {
    ...item,
    restored,
    ...(item.steps ? { activeStep: restored ? 0 : item.steps.length - 1 } : {}),
  })
}

export function setEditStep(diff: PassageDiff, index: number, step: number): PassageDiff | undefined {
  const item = diff[index]
  if (item?.kind !== 'edit' || !item.steps || !Number.isInteger(step) || step < 0 || step >= item.steps.length) return
  return diff.map((seg, i) => i === index && seg.kind === 'edit' ? { ...seg, activeStep: step, restored: step === 0 } : seg)
}

export function toggleEdit(diff: PassageDiff, index: number): PassageDiff | undefined {
  const item = diff[index]
  if (item?.kind !== 'edit') return
  if (item.steps && item.steps.length >= 2) {
    const current = item.activeStep ?? (item.restored ? 0 : item.steps.length - 1)
    const next = current === 0 ? item.steps.length - 1 : current - 1
    return setEditStep(diff, index, next)
  }
  return diff.map((seg, i) => i === index && seg.kind === 'edit' ? { ...seg, restored: !seg.restored } : seg)
}
