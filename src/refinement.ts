import { locateExact } from '@miorin/draft-match'
import { applyPatches, buildReviewState, type PipelineTrace } from '@miorin/text-morphisms/core'
import {
  concatDiff, diffPassage, hasReviewableEdit, isRestored, mergePassageDiffs, passageText, rebaseDiff, restoreAll,
  setEditStep, shownText, toggleEdit,
  type AnchoredDiff, type AppliedDiff, type PassageDiff, type PassageEditAdvisory, type PassageSegment,
} from './passage-diff.js'
import type { GlossaryDraftMatch } from './runtime.js'

export {
  hasReviewableEdit, isVisibleEdit, mergePassageDiffs, passageText, setEditStep,
  type AnchoredDiff, type AppliedDiff, type PassageDiff, type PassageEditAdvisory, type PassageEditStep, type PassageSegment,
} from './passage-diff.js'

export interface DictationDifference { readonly before: string; readonly after: string }

/** Structural subset of `@miorin/text-morphisms` `PipelineTrace` (kept self-contained in emitted `.d.ts`). */
export interface RefinementPatch {
  readonly start: number
  readonly end: number
  readonly to?: string
  readonly preselect?: boolean
  readonly meta?: {
    readonly source?: string
    readonly ruleKey?: string
    readonly advisories?: readonly PassageEditAdvisory[]
  }
}

export interface RefinementStepTrace {
  readonly nodeId: string
  readonly morphismId: string
  readonly status: string
  readonly before: string
  readonly after: string
  readonly patches: readonly RefinementPatch[]
  readonly meta: readonly PassageEditAdvisory[]
  readonly durationMs: number
}

export interface RefinementTrace {
  readonly original: string
  readonly output: string
  readonly steps: readonly RefinementStepTrace[]
  readonly aborted: boolean
}

interface RefinementDetails {
  readonly termCount?: number
  readonly exampleCount?: number
  /** Localized by the provider and displayed independently of any text changes. */
  readonly notice?: string
}

export type RefinementOutcome =
  | (RefinementDetails & { readonly status: 'polished'; readonly text: string; readonly items?: readonly DictationDifference[]; readonly trace?: RefinementTrace })
  | (RefinementDetails & { readonly status: 'unchanged' })
  | { readonly status: 'timeout' | 'failed' | 'stale' | 'cancelled' }

/** A consumer supplies this only when text processing is enabled. No audio or draft context is sent. */
export interface VoiceRefinement {
  readonly model: string
  /** Resolve a localized step name, including the actual model for a model step. */
  readonly stepTitle?: (morphismId: string) => string
  readonly revision?: number
  readonly automatic?: boolean
  readonly termsEnabled?: boolean
  refine(text: string, signal: AbortSignal, trigger: 'manual' | 'auto', selection?: boolean): Promise<RefinementOutcome>
}

/**
 * `refine` covers the last dictation, `selection` the text selected in the editor,
 * `glossary` proactive local term/acronym suggestions.
 * `undo` and `redo` say whether the draft holds any refined wording.
 */
export type RefinementActionKind = 'refine' | 'selection' | 'glossary' | 'busy' | 'undo' | 'redo' | 'timeout' | 'failed' | 'unchanged' | 'stale'

export interface DictationAction extends RefinementDetails {
  readonly kind: RefinementActionKind
  /** Each reference count is the maximum for one segment of a continuous automatic dictation. */
  readonly countsPerSegment?: true
  readonly model: string
  readonly original: string
  readonly items: readonly DictationDifference[]
  /** Present once a refinement was applied. Joined, it always equals the passage in the draft. */
  readonly diff?: PassageDiff
  /** Present while the user goes through the edits. It holds the draft around the passage. */
  readonly review?: { readonly head: string; readonly tail: string }
  /** Proactive local glossary suggestions waiting to be folded into the draft. */
  readonly glossary?: { readonly label: string; readonly count: number }
  readonly termsEnabled?: boolean
}

export interface PlainEdit {
  readonly start: number
  readonly end: number
  readonly text: string
}

export interface ComposerOccurrence {
  readonly offset: number
  readonly length: number
  readonly clipboardText: string
  readonly label?: string
}

export interface ComposerInputState {
  readonly draft: string
  readonly draftRev: number
  readonly phase: string
  readonly occurrences: readonly ComposerOccurrence[]
}

export interface ProjectedComposerDraft {
  readonly text: string
  readonly revision: number
  readonly chips: readonly string[]
  readonly protectedRanges: readonly TextRange[]
}

export interface PassageAnchor {
  readonly draft: string
  readonly fragment: string
  readonly start: number
  readonly end: number
  readonly revision?: number
}

export interface PendingAnchor { readonly fragment: string; readonly afterRevision: number }
export interface DraftSnapshot { readonly text: string; readonly revision?: number }
export interface TextRange { readonly start: number; readonly end: number }
export interface LocatedRange { readonly start: number; readonly end: number; readonly revision?: number }
/** Cursor and draft snapshot captured when a follow-up dictation begins. */
export interface ContinuationPoint {
  readonly draft?: string
  readonly start: number
  readonly end: number
  readonly revision?: number
  /** Restored period or newline inserted between the previous and next dictation segments. */
  readonly joinPrefix?: string
}

export type ReplaceOutcome =
  | { readonly kind: 'applied'; readonly anchor: PassageAnchor }
  | { readonly kind: 'pending'; readonly pending: PendingAnchor }
  | { readonly kind: 'failed' }

export interface RefinementSurface {
  readDraft(): DraftSnapshot | undefined
  replace(text: string, range: LocatedRange): ReplaceOutcome
  /** Optional minimal plain-text replacement that preserves inline chips and line breaks. */
  replaceEdits?(edits: readonly PlainEdit[], revision?: number): ReplaceOutcome
  isLocked?(): boolean
  /** Return false when a matched range is unsafe to edit in this editor (e.g. after a block quote). */
  acceptRange?(draft: DraftSnapshot, range: LocatedRange): boolean
  /** Return false when a direct consumer-supplied plan changed before any local version was saved. */
  isPlanCurrent?(plan: VoiceRefinement): boolean
}

export interface PlanScope {
  readonly signal: AbortSignal
  abort(): void
  current(): boolean
}

export interface PreparedPassage {
  readonly plan: VoiceRefinement
  readonly original: string
  readonly outcome?: RefinementOutcome
  readonly showing: 'original' | 'refined'
  readonly scope?: PlanScope
}

/** A plan that may still be loading. The scope ends with the action it was read for. */
export interface PlanRequest {
  readonly plan: VoiceRefinement | Promise<VoiceRefinement | undefined>
  readonly scope?: PlanScope
}

type Polished = Extract<RefinementOutcome, { status: 'polished' }>
type PassageOutcome = (Exclude<RefinementOutcome, Polished> | Omit<Polished, 'trace' | 'text'>)
  & Pick<DictationAction, 'countsPerSegment'>

interface MergedPassage {
  readonly original: string
  readonly outcome?: PassageOutcome
  readonly diff?: PassageDiff
}

interface PriorLedger {
  readonly draft: string
  readonly anchor: PassageAnchor
  readonly diff: PassageDiff
  readonly origStart: number
  readonly origEnd: number
  readonly mode: 'overlay' | 'replace'
}

interface PassageEntry {
  plan: VoiceRefinement
  original: string
  outcome?: PassageOutcome
  diff?: PassageDiff
  /** Came from the editor's selection instead of a dictation. */
  selected?: boolean
  reviewing: boolean
  anchor?: PassageAnchor
  prior?: PriorLedger
  pendingAnchor?: PendingAnchor & {
    readonly expected?: PassageAnchor
    readonly continuation?: MergedPassage & { readonly expected: PassageAnchor }
  }
  pending?: AbortController
  scope?: PlanScope
}

/** Text selected in the editor that could be refined. It has no action until a plan arrives. */
interface SelectionOffer {
  readonly anchor: PassageAnchor
  readonly request: PlanRequest
  readonly plan?: VoiceRefinement
  readonly action?: DictationAction
}

function matchesTrace(trace: RefinementTrace | undefined, original: string, output: string): trace is RefinementTrace {
  return trace?.aborted === false && trace.original === original && trace.output === output && Array.isArray(trace.steps)
}

/** A consumer can supply an incomplete trace. Replay its patches before trusting the edit coordinates. */
function reviewFromTrace(trace: RefinementTrace | undefined, original: string, output: string) {
  if (!matchesTrace(trace, original, output)) return
  let text = original
  try {
    for (const step of trace.steps) {
      if (step.before !== text || typeof step.nodeId !== 'string' || typeof step.morphismId !== 'string'
        || !step.nodeId || !step.morphismId || !Array.isArray(step.meta)) return
      text = applyPatches(text, step.patches)
      if (step.after !== text || (step.status === 'applied') !== (step.before !== text)) return
    }
    if (text === output) return buildReviewState(trace as PipelineTrace)
  } catch {
    // Invalid patches leave the full-text comparison available.
    return
  }
}

/** Project a verified `PipelineTrace` through headless `ReviewState` into step-aware `PassageDiff`. */
function diffFromOutcome(
  plan: VoiceRefinement,
  original: string,
  outcome: Polished,
  restored = false,
): PassageDiff {
  const state = reviewFromTrace(outcome.trace, original, outcome.text)
  if (!state) return diffPassage(original, outcome.text, restored, plan.model)
  const items: { start: number; end: number; seg: PassageSegment }[] = []
  for (const edit of state.edits) {
    const steps = edit.steps.map(({ nodeId, morphismId, text }) => {
      const patchSource = morphismId === 'glossary-suggestions' && nodeId
        ? edit.provenance.find(p => p.nodeId === nodeId)?.meta?.source
        : undefined
      const lookupKey = patchSource || morphismId
      const title = (lookupKey && plan.stepTitle?.(lookupKey)?.trim()) || lookupKey
      return {
        nodeId, morphismId, text,
        ...(title ? { title } : {}),
      }
    })
    const advisories = edit.advisories.map(item => {
      if (steps.length <= 2) return item
      const source = edit.provenance.find(p => p.meta?.advisories?.includes(item))
      const stepIndex = steps.findIndex(step => step.nodeId === source?.nodeId)
      return stepIndex > 0 ? { ...item, stepIndex } : item
    })
    items.push({
      start: edit.start,
      end: edit.end,
      seg: {
        kind: 'edit', before: edit.originalText, after: edit.finalText, restored, steps,
        activeStep: restored ? 0 : steps.length - 1,
        ...(advisories.length ? { advisories } : {}),
      },
    })
  }
  for (const suggestion of state.suggestions) {
    if (suggestion.superseded) continue
    const lookupKey = (suggestion.morphismId === 'glossary-suggestions' && suggestion.meta?.source) || suggestion.morphismId
    const title = (lookupKey && plan.stepTitle?.(lookupKey)?.trim()) || lookupKey
    items.push({
      start: suggestion.start,
      end: suggestion.end,
      seg: {
        kind: 'edit', before: suggestion.from, after: suggestion.to, restored: true, everActive: false,
        steps: [
          { nodeId: null, morphismId: null, text: suggestion.from },
          { nodeId: suggestion.nodeId, morphismId: suggestion.morphismId, ...(title ? { title } : {}), text: suggestion.to },
        ],
        activeStep: 0,
        ...(suggestion.advisories.length ? { advisories: suggestion.advisories } : {}),
      },
    })
  }
  items.sort((a, b) => a.start - b.start || a.end - b.end)
  const segments: PassageSegment[] = []
  let cursor = 0
  for (const item of items) {
    if (item.start < cursor) continue
    if (cursor < item.start) segments.push({ kind: 'same', text: outcome.text.slice(cursor, item.start) })
    segments.push(item.seg)
    cursor = item.end
  }
  if (cursor < outcome.text.length) segments.push({ kind: 'same', text: outcome.text.slice(cursor) })
  return segments
}

const COMPOSER_ATOM = '\ufffc'

function matchesClipboardParts(parts: string[], draft: string) {
  if (parts.length === 1) return parts[0] === draft
  if (!draft.startsWith(parts[0])) return false
  let cursor = parts[0].length
  for (let i = 1; i < parts.length; i++) {
    if (!draft.startsWith('> ', cursor)) return false
    const next = i === parts.length - 1 ? draft.length - parts[i].length : draft.indexOf(parts[i] + '> ', cursor + 2)
    if (next < cursor + 2 || !draft.startsWith(parts[i], next)) return false
    cursor = next + parts[i].length
  }
  return true
}

/**
 * Project a Lexical-backed composer editor DOM into flat text with chip/quote atoms (`U+FFFC`),
 * matching chip labels for `<RefinementReview>`, and protected ranges for read-only text refs.
 */
export function projectComposerDraft(editor: HTMLElement, state: ComposerInputState): ProjectedComposerDraft | undefined {
  if (!editor.isContentEditable || editor.hasAttribute('data-composer-composing')
    || state.phase !== 'plain' || state.draft.startsWith('/')) return
  let text = '', reference = 0
  const fragments = ['']
  const chips: string[] = []
  const protectedRanges: TextRange[] = []
  const append = (value: string) => { fragments[fragments.length - 1] += value }
  function visit(node: Node): boolean {
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? ''
      text += value
      append(value)
      return true
    }
    if (node.nodeType !== 1) return false
    const el = node as Element
    if (el.matches('[data-composer-chip]')) {
      const ref = state.occurrences[reference++]
      if (!ref || state.draft.slice(ref.offset, ref.offset + ref.length) !== ref.clipboardText) return false
      text += COMPOSER_ATOM
      append(ref.clipboardText)
      chips.push(ref.label ?? (el.textContent?.trim() || '…'))
    } else if (el.matches('[data-composer-quote]')) {
      text += COMPOSER_ATOM
      fragments.push('')
      chips.push(el.textContent?.trim() || '…')
    } else if (el.matches('[data-composer-text-ref]')) {
      const value = el.textContent ?? ''
      const start = text.length
      text += value
      append(value)
      if (value.length > 0) protectedRanges.push({ start, end: text.length })
    } else if (el.tagName === 'BR') {
      if (el.nextSibling) { text += '\n'; append('\n') }
    } else if (el.matches('[contenteditable=false],[data-composer-command],[data-lexical-decorator]')) {
      return false
    } else {
      for (const child of el.childNodes) if (!visit(child)) return false
    }
    return true
  }
  for (const block of editor.childNodes) {
    if (block.previousSibling) { text += '\n'; append('\n') }
    if (!visit(block)) return
  }
  if (reference !== state.occurrences.length || !matchesClipboardParts(fragments, state.draft)) return
  return { text, revision: state.draftRev, chips, protectedRanges }
}

/**
 * Derive minimal sorted plain-text edits between two aligned `PassageDiff` views over `beforeDraft`,
 * merging adjacent edits on the same line and returning undefined when any changed span crosses chips or line breaks.
 */
export function planPlainEdits(
  beforeDiff: PassageDiff,
  afterDiff: PassageDiff,
  baseOffset: number,
  beforeDraft: string,
): readonly PlainEdit[] | undefined {
  if (beforeDiff.length !== afterDiff.length) return
  const edits: PlainEdit[] = []
  let cursor = baseOffset
  for (let i = 0; i < beforeDiff.length; i++) {
    const oldText = shownText(beforeDiff[i])
    const newText = shownText(afterDiff[i])
    if (oldText !== newText) {
      if (/[\r\n\ufffc]/.test(oldText) || /[\r\n\ufffc]/.test(newText)) return
      const last = edits.at(-1)
      const gap = last ? beforeDraft.slice(last.end, cursor) : undefined
      if (last && gap !== undefined && !/[\r\n\ufffc]/.test(gap)) {
        edits[edits.length - 1] = { start: last.start, end: cursor + oldText.length, text: last.text + gap + newText }
      } else {
        edits.push({ start: cursor, end: cursor + oldText.length, text: newText })
      }
    }
    cursor += oldText.length
  }
  return edits.length ? edits : undefined
}

function applyPlainEditsToText(draft: string, edits: readonly PlainEdit[]): string {
  let result = draft
  for (let i = edits.length - 1; i >= 0; i--) {
    const edit = edits[i]
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end)
  }
  return result
}

function details(outcome?: PassageOutcome): RefinementDetails {
  if (outcome?.status !== 'polished' && outcome?.status !== 'unchanged') return {}
  const { termCount, exampleCount, notice } = outcome
  return {
    ...(termCount !== undefined ? { termCount } : {}),
    ...(exampleCount !== undefined ? { exampleCount } : {}),
    ...(typeof notice === 'string' && notice.trim() ? { notice: notice.trim() } : {}),
  }
}

/** PassageDiff owns all wording once the provider's trace has been projected. */
function settle(plan: VoiceRefinement, original: string, result: Polished, restored = false) {
  const outcome: PassageOutcome = { status: 'polished', items: result.items, ...details(result) }
  return { outcome, diff: diffFromOutcome(plan, original, result, restored) }
}

/** Normalize model output, abort races, blank text and no-op edits into a single outcome union. */
export async function runRefinement(
  provider: VoiceRefinement,
  original: string,
  signal: AbortSignal,
  trigger: 'manual' | 'auto',
  selection?: boolean,
): Promise<RefinementOutcome> {
  if (signal.aborted) return { status: 'cancelled' }
  let onAbort: (() => void) | undefined
  const cancelled = new Promise<RefinementOutcome>(resolve => {
    onAbort = () => resolve({ status: 'cancelled' })
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const call = Promise.resolve()
    .then(() => selection ? provider.refine(original, signal, trigger, true) : provider.refine(original, signal, trigger))
    .catch((): RefinementOutcome => ({ status: signal.aborted ? 'cancelled' : 'failed' }))
  let result: RefinementOutcome
  try { result = await Promise.race([call, cancelled]) }
  finally { if (onAbort) signal.removeEventListener('abort', onAbort) }
  if (signal.aborted) return { status: 'cancelled' }
  if (result.status === 'polished') {
    if (typeof result.text !== 'string' || !result.text.trim()) return { status: 'failed' }
    const hasSuggestions = reviewFromTrace(result.trace, original, result.text)?.suggestions.some(s => !s.superseded) ?? false
    if (result.text === original && !hasSuggestions) return { status: 'unchanged', ...details(result) }
    const items = Array.isArray(result.items)
      ? result.items.filter(pair => typeof pair?.before === 'string' && typeof pair.after === 'string') : []
    const trace = matchesTrace(result.trace, original, result.text) ? result.trace : undefined
    return { status: 'polished', text: result.text, items, ...details(result), ...(trace ? { trace } : {}) }
  }
  return result.status === 'unchanged' ? { status: 'unchanged', ...details(result) } : { status: result.status }
}

/** Shared pre-insert auto-refinement step: runs once in auto mode, or passes original straight through in manual mode. */
export async function preparePassage(
  plan: VoiceRefinement,
  original: string,
  signal: AbortSignal,
  onPolishing?: (keepOriginal: () => void) => void,
  scope?: PlanScope,
): Promise<{ readonly prepared: PreparedPassage; readonly text: string }> {
  if (!plan.automatic) return { prepared: { plan, original, showing: 'original', scope }, text: original }
  const stop = new AbortController()
  onPolishing?.(() => stop.abort())
  const outcome = await runRefinement(plan, original, AbortSignal.any([signal, stop.signal]), 'auto')
  const polished = outcome.status === 'polished'
  return {
    prepared: { plan, original, outcome, showing: polished ? 'refined' : 'original', scope },
    text: polished ? outcome.text : original,
  }
}

/** Locate an anchored fragment across surrounding edits using Unicode code-point length and one-sided context. */
export function reanchorPassage(anchor: PassageAnchor, draft: DraftSnapshot): PassageAnchor | undefined {
  if (draft.text === anchor.draft) {
    return anchor.revision === draft.revision ? anchor : { ...anchor, revision: draft.revision }
  }
  if (Array.from(anchor.fragment.trim()).length < 4) return
  const previous = locateExact(anchor.draft, anchor.fragment)
  const next = locateExact(draft.text, anchor.fragment)
  if (previous.kind !== 'unique' || previous.start !== anchor.start || next.kind !== 'unique') return
  // A copy elsewhere can be the only match left after editing the original.
  if (anchor.draft.slice(0, anchor.start) !== draft.text.slice(0, next.start)
    && anchor.draft.slice(anchor.end) !== draft.text.slice(next.end)) return
  return { draft: draft.text, fragment: anchor.fragment, start: next.start, end: next.end, revision: draft.revision }
}

/** Keep the length of a manual edit local enough that untouched blocks remain trustworthy. */
const MAX_LOCAL_EDIT = 32

function codePointBoundary(text: string, index: number) {
  return !/[\uDC00-\uDFFF]/.test(text.charAt(index))
}

interface ExternalChange {
  readonly oldStart: number
  readonly oldEnd: number
  readonly newStart: number
  readonly newEnd: number
}

/** One contiguous snapshot change, or undefined when repeats make its location ambiguous. */
function externalChange(before: string, after: string): ExternalChange | undefined {
  if (before === after) return
  const shorter = Math.min(before.length, after.length)
  let prefix = 0, suffix = 0
  while (prefix < shorter && before[prefix] === after[prefix]) prefix++
  while (suffix < shorter && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++
  while (prefix > 0 && (!codePointBoundary(before, prefix) || !codePointBoundary(after, prefix))) prefix--
  while (suffix > 0 && (!codePointBoundary(before, before.length - suffix)
    || !codePointBoundary(after, after.length - suffix))) suffix--
  // Repeats leave more than one possible location for the change. Do not
  // choose an occurrence or carry review state through an ambiguous edit.
  if (prefix + suffix > shorter) return
  return {
    oldStart: prefix, oldEnd: before.length - suffix,
    newStart: prefix, newEnd: after.length - suffix,
  }
}

function localChangeLength(before: string, after: string, change: ExternalChange) {
  return Math.max(
    Array.from(before.slice(change.oldStart, change.oldEnd)).length,
    Array.from(after.slice(change.newStart, change.newEnd)).length,
  )
}

function rebasePassage(anchor: PassageAnchor, diff: PassageDiff, draft: DraftSnapshot, change: ExternalChange) {
  const { start, end } = anchor
  const delta = draft.text.length - anchor.draft.length
  const oldEmpty = change.oldStart === change.oldEnd
  const outside = (nextStart: number, nextEnd: number) => {
    const text = passageText(diff)
    if (draft.text.slice(nextStart, nextEnd) !== text) return
    return {
      diff,
      anchor: { draft: draft.text, fragment: text, start: nextStart, end: nextEnd, revision: draft.revision },
    }
  }
  let nextStart: number, nextEnd: number
  if (oldEmpty) {
    if (change.oldStart <= start || change.oldStart >= end) {
      const shift = change.oldStart <= start ? delta : 0
      return outside(start + shift, end + shift)
    }
    nextStart = start
    nextEnd = end + delta
  } else if (change.oldEnd <= start) {
    return outside(start + delta, end + delta)
  } else if (change.oldStart >= end) {
    return outside(start, end)
  } else if (change.oldStart >= start && change.oldEnd <= end) {
    nextStart = start
    nextEnd = end + delta
  } else return
  if (localChangeLength(anchor.draft, draft.text, change) > MAX_LOCAL_EDIT) return
  const localStart = change.oldStart - start, localEnd = change.oldEnd - start
  const replacement = draft.text.slice(change.newStart, change.newEnd)
  const nextDiff = rebaseDiff(diff, localStart, localEnd, replacement)
  if (!nextDiff || !nextDiff.some(segment => segment.kind === 'edit')) return
  const fragment = passageText(nextDiff)
  if (fragment !== draft.text.slice(nextStart, nextEnd)) return
  return {
    diff: nextDiff,
    anchor: { draft: draft.text, fragment, start: nextStart, end: nextEnd, revision: draft.revision },
  }
}

/** Recognize one switch back or forth (including intermediate pipeline steps), as after an editor undo. */
function traceSwitch({ anchor, diff }: PassageEntry, draft: DraftSnapshot) {
  if (!anchor || !diff) return
  const head = anchor.draft.slice(0, anchor.start), tail = anchor.draft.slice(anchor.end)
  const mixes: (PassageDiff | undefined)[] = [restoreAll(diff, true), restoreAll(diff, false)]
  for (let index = 0; index < diff.length; index++) {
    const seg = diff[index]
    if (seg.kind !== 'edit') continue
    if (seg.steps && seg.steps.length > 2) {
      for (let step = 0; step < seg.steps.length; step++) mixes.push(setEditStep(diff, index, step))
    } else {
      mixes.push(toggleEdit(diff, index))
    }
  }
  const next = mixes.find(mix => mix && draft.text === head + passageText(mix) + tail)
  if (!next) return
  const fragment = passageText(next), { start } = anchor
  return { diff: next, anchor: { draft: draft.text, fragment, start, end: start + fragment.length, revision: draft.revision } }
}

function trimRange(text: string, { start, end }: TextRange): TextRange | undefined {
  const selected = text.slice(start, end)
  if (!selected.trim()) return
  return { start: start + selected.length - selected.trimStart().length, end: end - selected.length + selected.trimEnd().length }
}

function settled(entry: Pick<PassageEntry, 'diff' | 'outcome'>) {
  return !!entry.diff || entry.outcome?.status === 'unchanged'
}

function bodyOf(entry: PassageEntry) {
  return entry.diff ? passageText(entry.diff) : entry.original
}

function edgeSpaces(fragment: string, body: string) {
  const lead = fragment.startsWith(body) ? 0 : fragment.startsWith(` ${body}`) ? 1 : -1
  if (lead < 0) return
  return { left: fragment.slice(0, lead), right: fragment.slice(lead + body.length) }
}

function maxCount(a?: number, b?: number) {
  return a === undefined ? b : b === undefined ? a : Math.max(a, b)
}

function canContinue(
  previous: PassageEntry | undefined,
  point?: ContinuationPoint,
): previous is PassageEntry & { readonly anchor: PassageAnchor } {
  if (!previous || previous.selected || !previous.anchor || !point) return false
  if (point.start !== previous.anchor.end || point.end !== previous.anchor.end) return false
  if (point.draft !== undefined && point.draft !== previous.anchor.draft) return false
  if (point.revision !== undefined && point.revision !== previous.anchor.revision) return false
  return true
}

function mergePrepared(previous: PassageEntry, prepared: PassageEntry, separator: string): MergedPassage | undefined {
  const nextSettled = settled(prepared)
  if (!settled(previous) && !nextSettled) {
    return { original: previous.original + separator + prepared.original, outcome: prepared.outcome }
  }
  if (!prepared.plan.automatic || !settled(previous) || !nextSettled) return
  const leftDiff: PassageDiff = previous.diff ?? [{ kind: 'same', text: previous.original }]
  const rightDiff: PassageDiff = prepared.diff ?? [{ kind: 'same', text: prepared.original }]
  const left = details(previous.outcome), right = details(prepared.outcome)
  const termCount = maxCount(left.termCount, right.termCount)
  const exampleCount = maxCount(left.exampleCount, right.exampleCount)
  const notices = [left.notice, right.notice].flatMap(text => text?.split('\n') ?? [])
  const notice = [...new Set(notices)].join('\n')
  const merged = {
    countsPerSegment: true as const,
    ...(termCount !== undefined ? { termCount } : {}),
    ...(exampleCount !== undefined ? { exampleCount } : {}),
    ...(notice ? { notice } : {}),
  }
  const original = previous.original + separator + prepared.original
  if (!previous.diff && prepared.outcome?.status === 'unchanged') {
    return { original, outcome: { status: 'unchanged', ...merged } }
  }
  const diff = concatDiff(leftDiff, separator, rightDiff)
  const items = [
    ...previous.outcome?.status === 'polished' ? previous.outcome.items ?? [] : [],
    ...prepared.outcome?.status === 'polished' ? prepared.outcome.items ?? [] : [],
  ]
  return { original, diff, outcome: { status: 'polished', items, ...merged } }
}

function mergeAnchored(
  previous: PassageEntry & { readonly anchor: PassageAnchor },
  prepared: PassageEntry,
  anchor: PassageAnchor,
  joinPrefix = '',
) {
  if (anchor.start !== previous.anchor.end) return
  const left = edgeSpaces(previous.anchor.fragment, bodyOf(previous))
  const body = bodyOf(prepared)
  const prefixed = joinPrefix ? edgeSpaces(anchor.fragment, joinPrefix + body) : undefined
  const right = prefixed ?? edgeSpaces(anchor.fragment, body)
  const extraPrefix = prefixed ? joinPrefix : ''
  const merged = left && right ? mergePrepared(previous, prepared, left.right + right.left + extraPrefix) : undefined
  if (!merged) return
  return {
    ...merged,
    anchor: {
      draft: anchor.draft, fragment: previous.anchor.fragment + anchor.fragment,
      start: previous.anchor.start, end: anchor.end, revision: anchor.revision,
    },
  }
}

function mergePending(
  previous: PassageEntry & { readonly anchor: PassageAnchor },
  prepared: PassageEntry,
  pending: PendingAnchor,
  joinPrefix = '',
) {
  const merged = mergePrepared(previous, prepared, joinPrefix)
  if (!merged) return
  const { draft, fragment, start, end } = previous.anchor
  return {
    ...merged,
    expected: {
      draft: draft.slice(0, end) + pending.fragment + draft.slice(end),
      fragment: fragment + pending.fragment,
      start,
      end: end + pending.fragment.length,
    },
  }
}

function toAction({ plan, original, outcome, diff, pending, selected, anchor, reviewing }: PassageEntry): DictationAction | undefined {
  if (!pending && diff && !reviewing && !hasReviewableEdit(diff)) return
  const items = outcome?.status === 'polished' ? outcome.items ?? [] : []
  const kind: RefinementActionKind = pending ? 'busy'
    : diff ? (isRestored(diff) ? 'redo' : 'undo')
    : outcome?.status === 'timeout' || outcome?.status === 'failed'
      || outcome?.status === 'unchanged' || outcome?.status === 'stale' ? outcome.status
    : selected ? 'selection' : 'refine'
  return {
    kind, model: plan.model, original, items,
    ...(diff ? { diff } : {}),
    ...(diff && anchor && reviewing ? { review: { head: anchor.draft.slice(0, anchor.start), tail: anchor.draft.slice(anchor.end) } } : {}),
    ...(plan.termsEnabled !== undefined ? { termsEnabled: plan.termsEnabled } : {}),
    ...(outcome?.countsPerSegment && { countsPerSegment: true }),
    ...details(outcome),
  }
}

function actionSignature(action: DictationAction | undefined): string {
  if (!action) return ''
  return `${action.kind}|${action.model}|${action.review ? 'open' : ''}|${action.glossary?.label ?? ''}|${action.glossary?.count ?? 0}`
}

/** Shared single-passage refinement controller for both native and custom editors. */
export function createPassageRefinement(
  surface: () => RefinementSurface,
  publish: (action?: DictationAction) => void,
) {
  let passage: PassageEntry | undefined
  let pendingScope: PlanScope | undefined
  let offer: SelectionOffer | undefined
  let glossaryMatch: GlossaryDraftMatch | undefined
  let glossaryDraft: string | undefined
  let glossaryError: ((message: string) => void) | undefined
  let glossaryVerifying: AbortController | undefined
  let publishedSignature = ''

  function existingEditSpans(
    entry: PassageEntry | undefined,
    draft: string,
  ): { start: number; end: number; skipped: boolean; after: string }[] {
    if (!entry?.diff || !entry.anchor || entry.anchor.draft !== draft) return []
    const spans: { start: number; end: number; skipped: boolean; after: string }[] = []
    let cursor = entry.anchor.start
    for (const seg of entry.diff) {
      const len = shownText(seg).length
      if (seg.kind === 'edit') {
        spans.push({
          start: cursor,
          end: cursor + len,
          skipped: seg.restored && seg.everActive === false,
          after: seg.after,
        })
      }
      cursor += len
    }
    return spans
  }

  function filteredGlossaryPatches(entry = passage, draft = surface().readDraft()) {
    if (!glossaryMatch || !draft || glossaryDraft !== draft.text || entry?.pending || entry?.reviewing) return []
    const occupied = existingEditSpans(entry, draft.text)
    return glossaryMatch.patches.filter(patch => {
      if (patch.start < 0 || patch.end <= patch.start || patch.end > draft.text.length) return false
      if (draft.text.slice(patch.start, patch.end).includes(COMPOSER_ATOM)) return false
      return !occupied.some(span => {
        if (!(patch.start < span.end && span.start < patch.end)) return false
        if (!span.skipped) return true
        return span.start === patch.start && span.end === patch.end && span.after === patch.to
      })
    })
  }

  /** The selection action, unless the passage is busy, under review or already covers the same text. */
  function offered(): DictationAction | undefined {
    if (!offer?.action || passage?.pending || passage?.reviewing) return
    const { start, end, draft } = offer.anchor
    const covered = passage?.anchor && passage.outcome?.status !== 'stale' && trimRange(passage.anchor.draft, passage.anchor)
    return covered && passage?.anchor?.draft === draft && covered.start === start && covered.end === end ? undefined : offer.action
  }

  function read(): DictationAction | undefined {
    const selected = offered()
    if (selected) return selected
    const base = passage && toAction(passage)
    const filtered = filteredGlossaryPatches()
    const glossary = filtered.length > 0 && glossaryMatch
      ? { label: glossaryMatch.label || '', count: filtered.length } : undefined
    if (base) return glossary && !passage?.pending && !passage?.reviewing ? { ...base, glossary } : base
    if (glossary) return { kind: 'glossary', model: glossary.label, original: '', items: [], glossary }
  }

  const emit = () => {
    const next = read()
    publishedSignature = actionSignature(next)
    publish(next)
  }

  /** Replace the offer and publish only when the visible action changes. */
  function setOffer(next: SelectionOffer | undefined) {
    if (offer && offer.request !== next?.request) offer.request.scope?.abort()
    offer = next
    if (actionSignature(read()) !== publishedSignature) emit()
  }

  function clear() {
    glossaryVerifying?.abort()
    glossaryVerifying = undefined
    pendingScope?.abort()
    pendingScope = undefined
    setOffer(undefined)
    if (!passage) {
      if (publishedSignature) { publishedSignature = ''; publish() }
      return
    }
    const previous = passage
    passage = undefined
    previous.pending?.abort()
    previous.scope?.abort()
    publishedSignature = ''
    publish()
  }

  /** Pause the current passage for a new recording without discarding it until new text lands. */
  function suspend() {
    glossaryVerifying?.abort()
    glossaryVerifying = undefined
    pendingScope?.abort()
    pendingScope = undefined
    setOffer(undefined)
    if (!passage) return
    if (passage.selected && !passage.outcome) return clear()
    const changed = !!passage.pending || passage.reviewing
    if (passage.pending) {
      passage.pending.abort()
      passage.pending = undefined
      if (passage.outcome?.status === 'timeout' || passage.outcome?.status === 'failed') passage.outcome = undefined
    }
    passage.reviewing = false
    if (!sync()) return
    if (changed) emit()
  }

  function resolve(entry: PassageEntry): LocatedRange | undefined {
    const host = surface()
    if (entry.scope && !entry.scope.current()) return
    if (!entry.scope && entry.outcome?.status !== 'polished' && host.isPlanCurrent && !host.isPlanCurrent(entry.plan)) return
    const draft = host.readDraft()
    if (!draft) return
    let next: PassageAnchor | undefined
    const typed = !entry.pendingAnchor && entry.anchor?.draft !== draft.text
    const traced = typed ? traceSwitch(entry, draft) : undefined
    const change = typed && entry.anchor && entry.diff ? externalChange(entry.anchor.draft, draft.text) : undefined
    const ambiguous = !!typed && !!entry.anchor && !!entry.diff && !change
    const rebased = !traced && change && entry.anchor && entry.diff
      ? rebasePassage(entry.anchor, entry.diff, draft, change) : undefined
    const local = !!change && !!entry.anchor && (change.oldStart === change.oldEnd
      ? entry.anchor.start < change.oldStart && change.oldStart < entry.anchor.end
      : change.oldStart < entry.anchor.end && change.oldEnd > entry.anchor.start)
    if (entry.pendingAnchor) {
      if (draft.revision === entry.pendingAnchor.afterRevision) return
      const { expected, fragment, continuation } = entry.pendingAnchor
      if (continuation && draft.text === continuation.expected.draft) {
        entry.original = continuation.original
        entry.outcome = continuation.outcome
        entry.diff = continuation.diff
        next = { ...continuation.expected, revision: draft.revision }
      } else {
        const match = expected?.draft === draft.text ? { ...expected, kind: 'unique' as const } : locateExact(draft.text, fragment)
        if (match.kind !== 'unique') return
        next = { draft: draft.text, fragment, start: match.start, end: match.end, revision: draft.revision }
      }
    } else if (traced) {
      next = traced.anchor
    } else if (rebased) {
      next = rebased.anchor
    } else if (ambiguous || local) {
      return
    } else if (entry.anchor) {
      next = reanchorPassage(entry.anchor, draft)
    }
    if (!next) return
    const range: LocatedRange = { start: next.start, end: next.end, revision: next.revision }
    if (host.acceptRange && !host.acceptRange(draft, range)) return
    entry.anchor = next
    entry.pendingAnchor = undefined
    if (traced) entry.diff = traced.diff
    else {
      if (rebased) entry.diff = rebased.diff
      // Typing around the passage means the user is done reviewing.
      if (typed) entry.reviewing = false
    }
    return range
  }

  function sync(): LocatedRange | undefined {
    if (pendingScope && !pendingScope.current()) { clear(); return }
    if (offer) {
      const { anchor, request: { scope }, plan } = offer
      const host = surface()
      if (host.readDraft()?.text !== anchor.draft || (scope ? !scope.current()
        : plan && host.isPlanCurrent && !host.isPlanCurrent(plan))) setOffer(undefined)
    }
    if (!passage) return
    const { original, outcome, diff, reviewing } = passage
    const range = resolve(passage)
    if (!range) clear()
    else if (original !== passage.original || outcome !== passage.outcome || diff !== passage.diff || reviewing !== passage.reviewing) emit()
    return range
  }

  function replaceDiff(entry: PassageEntry, diff: PassageDiff, outcome = entry.outcome, prior = entry.prior) {
    const text = passageText(diff)
    const range = sync()
    if (!range || passage !== entry) return
    const host = surface()
    if (host.isLocked?.()) return clear()
    const currentDraft = host.readDraft()
    const draft = currentDraft?.text ?? ''
    const merged = prior && prior.draft === draft
      ? mergePassageDiffs(
        prior.draft,
        { start: prior.anchor.start, end: prior.anchor.end, diff: prior.diff },
        { origStart: prior.origStart, origEnd: prior.origEnd, diff },
        prior.mode,
      )
      : undefined
    const nextDiff = merged ? merged.diff : diff
    if (text === draft.slice(range.start, range.end)) {
      entry.anchor = merged
        ? { draft, fragment: passageText(merged.diff), start: merged.start, end: merged.end, revision: currentDraft?.revision }
        : { draft, fragment: text, start: range.start, end: range.end, revision: currentDraft?.revision }
      entry.pendingAnchor = undefined
      entry.prior = undefined
      entry.diff = nextDiff
      entry.outcome = outcome
      emit()
      return
    }
    const slice = draft.slice(range.start, range.end)
    const needsPlainEdits = /[\r\n\ufffc]/.test(slice) || /[\r\n\ufffc]/.test(text)
    const beforeDiff = needsPlainEdits
      ? (entry.diff && passageText(entry.diff) === slice ? entry.diff
        : passageText(restoreAll(diff, true)) === slice ? restoreAll(diff, true) : undefined)
      : undefined
    const planned = host.replaceEdits && beforeDiff ? planPlainEdits(beforeDiff, diff, range.start, draft) : undefined
    const result = planned ? host.replaceEdits!(planned, range.revision) : host.replace(text, range)
    if (passage !== entry) return
    if (result.kind === 'failed') return clear()
    if (result.kind === 'applied') {
      entry.anchor = merged
        ? { draft: result.anchor.draft, fragment: passageText(merged.diff), start: merged.start, end: merged.end, revision: result.anchor.revision }
        : result.anchor
      entry.pendingAnchor = undefined
    } else {
      // The editor reports its new text later. Repeated wording stays traceable while that text matches this edit.
      const { fragment } = result.pending
      const next = planned ? applyPlainEditsToText(draft, planned) : draft.slice(0, range.start) + fragment + draft.slice(range.end)
      const expectedFragment = merged ? passageText(merged.diff) : planned ? text : fragment
      const expectedStart = merged ? merged.start : range.start
      entry.pendingAnchor = {
        ...result.pending,
        fragment: expectedFragment,
        expected: {
          draft: next,
          fragment: expectedFragment,
          start: expectedStart,
          end: expectedStart + expectedFragment.length,
        },
      }
    }
    entry.prior = undefined
    entry.diff = nextDiff
    entry.outcome = outcome
    emit()
  }

  /** Switch one edit, or without an index the whole passage, between both wordings. No model is involved. */
  function toggle(index?: number) {
    const entry = passage
    if (!entry?.diff || entry.pending || surface().isLocked?.() || !sync() || passage !== entry) return
    const diff = index === undefined ? restoreAll(entry.diff, !isRestored(entry.diff)) : toggleEdit(entry.diff, index)
    if (diff) replaceDiff(entry, diff)
  }

  /** Open or close the review of an applied refinement. The draft always holds what the review shows. */
  function review(open: boolean) {
    if (!passage?.diff || passage.reviewing === open || !sync() || !passage) return
    passage.reviewing = open
    emit()
  }

  /** Follow the editor's selection. The plan is read once per selection and nothing is sent before `apply`. */
  function select(selection: TextRange | undefined, request: () => PlanRequest | undefined) {
    const host = surface()
    const draft = selection && host.readDraft()
    const range = draft && trimRange(draft.text, selection)
    if (!draft || !range || host.acceptRange && !host.acceptRange(draft, range)) {
      setOffer(undefined)
      // A cancelled request leaves nothing to undo, so its button ends with the selection.
      if (passage?.selected && !passage.pending && !passage.outcome) clear()
      return
    }
    const anchor: PassageAnchor = {
      draft: draft.text, fragment: draft.text.slice(range.start, range.end), revision: draft.revision, ...range,
    }
    if (offer) return setOffer({ ...offer, anchor })
    const next = request()
    if (!next) return
    const load = (plan: VoiceRefinement | undefined) => {
      if (offer?.request !== next || !plan || next.scope && !next.scope.current()) return
      const { model, termsEnabled } = plan
      const terms = termsEnabled !== undefined ? { termsEnabled } : {}
      setOffer({ ...offer, plan, action: { kind: 'selection', model, original: '', items: [], ...terms } })
    }
    setOffer({ anchor, request: next })
    if ('refine' in next.plan) load(next.plan)
    // Without a plan the offer stays silent until this selection ends.
    else void next.plan.then(load, () => {})
  }

  /** Update the proactive glossary match candidate without mutating the draft. */
  function proactive(match: GlossaryDraftMatch | undefined, onError?: (message: string) => void) {
    glossaryMatch = match
    glossaryDraft = match ? surface().readDraft()?.text : undefined
    glossaryError = onError
    if (actionSignature(read()) !== publishedSignature) emit()
  }

  /** Fold proactive glossary suggestions into the unified diff ledger and open in-place review. */
  async function applyGlossary() {
    if (glossaryVerifying || !glossaryMatch || surface().isLocked?.()) return
    sync()
    if (passage?.pending || passage?.reviewing) return
    const match = glossaryMatch
    const draft = surface().readDraft()
    if (!draft) return
    const patches = filteredGlossaryPatches(passage, draft)
    if (!patches.length) return
    if (patches.some(p => draft.text.slice(p.start, p.end).includes(COMPOSER_ATOM))) return
    if (match.verify) {
      const controller = glossaryVerifying = new AbortController()
      let ok = false
      try { ok = await match.verify(controller.signal) }
      catch { ok = false }
      finally { if (glossaryVerifying === controller) glossaryVerifying = undefined }
      if (controller.signal.aborted) return
      const latest = surface().readDraft()
      if (!ok || !latest || latest.text !== draft.text || surface().isLocked?.()) {
        if (!ok && match.errorNotice) glossaryError?.(match.errorNotice)
        return
      }
    }
    sync()
    const currentDraft = surface().readDraft()
    if (!currentDraft || currentDraft.text !== draft.text || passage?.pending || passage?.reviewing) return
    const sliceStart = patches[0].start
    const sliceEnd = patches[patches.length - 1].end
    const slice = draft.text.slice(sliceStart, sliceEnd)
    const shifted = patches.map(patch => ({
      start: patch.start - sliceStart,
      end: patch.end - sliceStart,
      to: patch.to,
      preselect: patch.preselect,
      meta: { source: patch.source, ...(patch.muteKey ? { ruleKey: patch.muteKey } : {}) },
    }))
    const output = applyPatches(slice, shifted)
    const trace: RefinementTrace = {
      original: slice,
      output,
      aborted: false,
      steps: [{
        nodeId: 'glossary',
        morphismId: 'glossary-suggestions',
        status: output === slice ? 'unchanged' : 'applied',
        before: slice,
        after: output,
        patches: shifted,
        meta: [],
        durationMs: 0,
      }],
    }
    const plan: VoiceRefinement = {
      model: match.label || '',
      stepTitle: id => match.sourceTitle?.(id) ?? id,
      refine: async () => ({ status: 'polished', text: output, trace }),
    }
    const outcome: Polished = { status: 'polished', text: output, trace }
    const prior: PriorLedger | undefined = passage?.diff && passage.anchor && passage.diff.some(s => s.kind === 'edit')
      && passage.anchor.draft === draft.text
      ? { draft: draft.text, anchor: passage.anchor, diff: passage.diff, origStart: sliceStart, origEnd: sliceEnd, mode: 'overlay' }
      : undefined
    const settled = settle(plan, slice, outcome)
    const entry: PassageEntry = {
      plan,
      original: slice,
      outcome: settled.outcome,
      reviewing: true,
      anchor: { draft: draft.text, fragment: slice, start: sliceStart, end: sliceEnd, revision: draft.revision },
      prior,
    }
    pendingScope?.abort()
    pendingScope = undefined
    passage?.pending?.abort()
    passage?.scope?.abort()
    setOffer(undefined)
    passage = entry
    replaceDiff(entry, settled.diff, settled.outcome, prior)
  }

  async function apply(trigger: 'manual' | 'auto' = 'manual') {
    const selected = offered() && offer
    if (selected?.plan) {
      // Preserve any surviving edits so selection refinement accumulates into one ledger.
      const prior: PriorLedger | undefined = passage?.diff && passage.anchor && passage.diff.some(s => s.kind === 'edit')
        && passage.anchor.draft === selected.anchor.draft
        ? {
          draft: selected.anchor.draft, anchor: passage.anchor, diff: passage.diff,
          origStart: selected.anchor.start, origEnd: selected.anchor.end, mode: 'overlay',
        }
        : undefined
      // The new passage takes over the plan scope along with the selected text.
      offer = undefined
      attach({ plan: selected.plan, original: selected.anchor.fragment, showing: 'original', scope: selected.request.scope },
        { anchor: selected.anchor }, true, undefined, prior)
    } else if (!passage || read()?.kind === 'glossary') {
      return applyGlossary()
    }
    if (!passage) return
    const entry = passage
    if (entry.pending) {
      entry.pending.abort()
      entry.pending = undefined
      if (entry !== passage) return
      if (entry.outcome?.status === 'timeout' || entry.outcome?.status === 'failed') entry.outcome = undefined
      emit()
      return
    }
    const range = sync()
    if (!range || passage !== entry || surface().isLocked?.()) return
    const action = toAction(entry)
    if (!action || (action.kind !== 'refine' && action.kind !== 'selection' && action.kind !== 'failed' && action.kind !== 'timeout')) return
    const pending = entry.pending = new AbortController()
    emit()
    const stop = entry.scope ? AbortSignal.any([entry.scope.signal, pending.signal]) : pending.signal
    const outcome = await runRefinement(entry.plan, entry.original, stop, trigger, entry.selected)
    if (pending.signal.aborted || passage !== entry) return
    entry.pending = undefined
    if (!sync() || passage !== entry) return
    if (outcome.status === 'cancelled') {
      if (entry.scope?.signal.aborted) return clear()
      entry.outcome = undefined
      return emit()
    }
    if (outcome.status !== 'polished') {
      entry.outcome = outcome
      return emit()
    }
    entry.reviewing = trigger === 'manual'
    const result = settle(entry.plan, entry.original, outcome)
    replaceDiff(entry, result.diff, result.outcome)
  }

  function attach(
    prepared: PreparedPassage,
    target: { anchor: PassageAnchor } | { pending: PendingAnchor },
    selected = false,
    continueAt?: ContinuationPoint,
    explicitPrior?: PriorLedger,
  ) {
    const previous = !selected && canContinue(passage, continueAt) ? passage : undefined
    const prior: PriorLedger | undefined = explicitPrior ?? (!previous && !selected && passage?.diff && passage.anchor
      && passage.diff.some(s => s.kind === 'edit') && continueAt
      && (continueAt.draft === undefined || continueAt.draft === passage.anchor.draft)
      && continueAt.start >= 0 && continueAt.end <= passage.anchor.draft.length
      ? {
        draft: passage.anchor.draft, anchor: passage.anchor, diff: passage.diff,
        origStart: continueAt.start, origEnd: continueAt.end, mode: 'replace',
      }
      : undefined)
    pendingScope?.abort()
    pendingScope = undefined
    passage?.pending?.abort()
    passage?.scope?.abort()
    const { plan, showing, scope, original, outcome } = prepared
    const entry: PassageEntry = {
      plan, scope, original, selected, reviewing: false,
      ...(outcome?.status === 'polished' ? settle(plan, original, outcome, showing === 'original') : { outcome }),
      ...(prior ? { prior } : {}),
    }
    if ('anchor' in target) {
      entry.anchor = target.anchor
      if (previous) Object.assign(entry, mergeAnchored(previous, entry, target.anchor, continueAt?.joinPrefix))
      else if (prior && entry.diff && target.anchor.fragment === passageText(entry.diff)) {
        const merged = mergePassageDiffs(
          prior.draft,
          { start: prior.anchor.start, end: prior.anchor.end, diff: prior.diff },
          { origStart: prior.origStart, origEnd: prior.origEnd, diff: entry.diff },
          prior.mode,
        )
        if (merged && target.anchor.draft.slice(merged.start, merged.end) === passageText(merged.diff)) {
          entry.diff = merged.diff
          entry.anchor = { ...target.anchor, fragment: passageText(merged.diff), start: merged.start, end: merged.end }
          entry.prior = undefined
        }
      }
    } else {
      const continuation = previous && mergePending(previous, entry, target.pending, continueAt?.joinPrefix)
      if (continuation) {
        entry.pendingAnchor = { ...target.pending, continuation }
      } else if (prior && entry.diff && target.pending.fragment === passageText(entry.diff)) {
        const merged = mergePassageDiffs(
          prior.draft,
          { start: prior.anchor.start, end: prior.anchor.end, diff: prior.diff },
          { origStart: prior.origStart, origEnd: prior.origEnd, diff: entry.diff },
          prior.mode,
        )
        const next = prior.draft.slice(0, prior.origStart) + target.pending.fragment + prior.draft.slice(prior.origEnd)
        if (merged && next.slice(merged.start, merged.end) === passageText(merged.diff)) {
          entry.diff = merged.diff
          entry.prior = undefined
          entry.pendingAnchor = {
            ...target.pending,
            expected: { draft: next, fragment: passageText(merged.diff), start: merged.start, end: merged.end },
          }
        } else {
          entry.pendingAnchor = target.pending
        }
      } else {
        entry.pendingAnchor = target.pending
      }
    }
    passage = entry
    if ('anchor' in target && !sync()) return
    if (passage) emit()
  }

  /** Fallback when an asynchronous plan reader finishes after the transcript was already inserted. */
  async function acceptLatePlan(
    original: string,
    anchor: PassageAnchor,
    planPromise: Promise<VoiceRefinement | undefined>,
    scope: PlanScope,
    continueAt?: ContinuationPoint,
  ) {
    const previous = canContinue(passage, continueAt) ? passage : undefined
    clear()
    pendingScope = scope
    publish()
    let plan: VoiceRefinement | undefined
    try { plan = await planPromise } catch { /* Missing or failing optional plugin means plain dictation. */ }
    if (scope.signal.aborted || pendingScope !== scope) return
    pendingScope = undefined
    if (!plan || !scope.current()) return scope.abort()
    if (!plan.automatic && previous) passage = previous
    attach({ plan, original, showing: 'original', scope }, { anchor }, false, continueAt)
    if (passage?.plan !== plan || !plan.automatic) return
    const entry = passage
    await apply('auto')
    if (passage !== entry || !previous || !settled(previous) || !passage.anchor) return
    if (passage.anchor.draft.slice(0, previous.anchor.end) !== previous.anchor.draft.slice(0, previous.anchor.end)) return
    const merged = mergeAnchored(previous, passage, passage.anchor, continueAt?.joinPrefix)
    if (!merged) return
    Object.assign(passage, merged)
    emit()
  }

  return { clear, suspend, sync, select, proactive, toggle, review, apply: () => apply('manual'), applyGlossary, attach, acceptLatePlan, read }
}

export type PassageRefinement = ReturnType<typeof createPassageRefinement>
