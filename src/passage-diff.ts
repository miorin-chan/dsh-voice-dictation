/**
 * Word-level edits between a transcript and its refinement. The segments are
 * lossless: choosing every `before` rebuilds the transcript, and choosing every
 * `after` rebuilds the refinement, whitespace included.
 */

import { diffToPatches } from '@miorin/text-morphisms/core'

export interface PassageEditStep {
  readonly nodeId: string | null
  readonly morphismId: string | null
  /** Display name captured from this segment's refinement plan. */
  readonly title?: string
  readonly text: string
}

export interface PassageEditAdvisory {
  readonly severity: 'info' | 'warn'
  readonly code?: string
  readonly message: string
  /** First snapshot to which this advisory applies in a compound edit. */
  readonly stepIndex?: number
}

export type PassageSegment =
  | { readonly kind: 'same'; readonly text: string }
  | {
      readonly kind: 'edit'
      readonly before: string
      readonly after: string
      readonly restored: boolean
      /** Provider label for a full-text rewrite without a usable step trace. */
      readonly source?: string
      /** Ordered step snapshots `[original, step1, ..., final]` when backed by a PipelineTrace. */
      readonly steps?: readonly PassageEditStep[]
      /** Current index into `steps` (`0` = original, `steps.length - 1` = final). */
      readonly activeStep?: number
      /** Optional span-level advisories attached to this edit. */
      readonly advisories?: readonly PassageEditAdvisory[]
    }

export type PassageDiff = readonly PassageSegment[]
type PassageEdit = Extract<PassageSegment, { kind: 'edit' }>

export function activeAdvisories(edit: PassageEdit): readonly PassageEditAdvisory[] {
  if (edit.restored || !edit.advisories) return []
  const final = (edit.steps?.length ?? 1) - 1
  return edit.advisories.filter(item => (item.stepIndex ?? final) <= (edit.activeStep ?? final))
}

function same(text: string): PassageSegment { return { kind: 'same', text } }

function mergeSame(result: PassageSegment[], item: PassageSegment): PassageSegment[] {
  if (item.kind === 'same' && !item.text) return result
  const last = result.at(-1)
  if (item.kind === 'same' && last?.kind === 'same') result[result.length - 1] = same(last.text + item.text)
  else result.push(item)
  return result
}

/** Project the shared word diff when a provider only supplies the two texts. */
export function diffPassage(original: string, refined: string, restored = false, source?: string): PassageDiff {
  const result: PassageSegment[] = []
  let cursor = 0
  for (const { start, end, to } of diffToPatches(original, refined)) {
    if (start > cursor) result.push(same(original.slice(cursor, start)))
    result.push({ kind: 'edit', before: original.slice(start, end), after: to!, restored, ...(source ? { source } : {}) })
    cursor = end
  }
  if (cursor < original.length) result.push(same(original.slice(cursor)))
  return result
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

/**
 * Apply one local externally authored replacement to the displayed passage.
 * Edits overlapping the change are settled into the new wording; all others
 * keep their wording, steps and advisories and move with the replacement.
 */
export function rebaseDiff(diff: PassageDiff, start: number, end: number, replacement: string): PassageDiff | undefined {
  const before = passageText(diff)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > before.length)
    return
  const after = before.slice(0, start) + replacement + before.slice(end)
  const delta = replacement.length - (end - start)
  const survivors: { start: number; end: number; segment: PassageEdit }[] = []
  let cursor = 0
  for (const segment of diff) {
    const text = shownText(segment)
    const from = cursor, to = from + text.length
    cursor = to
    if (segment.kind !== 'edit') continue
    const touched = start === end
      ? (from < to ? from < start && start < to : from === start)
      : (from < to ? from < end && to > start : start <= from && from < end)
    if (touched) continue
    const next = to <= start ? from : from >= end ? from + delta : undefined
    if (next === undefined) return
    if (after.slice(next, next + text.length) !== text) return
    survivors.push({ start: next, end: next + text.length, segment })
  }
  const result: PassageSegment[] = []
  const add = (segment: PassageSegment) => mergeSame(result, segment)
  let position = 0
  for (const survivor of survivors) {
    if (survivor.start < position) return
    if (position < survivor.start) add(same(after.slice(position, survivor.start)))
    add(survivor.segment)
    position = survivor.end
  }
  if (position < after.length) add(same(after.slice(position)))
  return result
}
