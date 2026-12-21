import { locateExact } from '@miorin/draft-match'
import { diffPassage, isRestored, passageText, restoreAll, toggleEdit, type PassageDiff } from './passage-diff.js'

export {
  isVisibleEdit, passageMarks, passageText, type PassageDiff, type PassageMark, type PassageSegment,
} from './passage-diff.js'

export interface DictationDifference { readonly before: string; readonly after: string }

export type RefinementOutcome =
  | { readonly status: 'polished'; readonly text: string; readonly items?: readonly DictationDifference[]; readonly termCount?: number }
  | { readonly status: 'unchanged'; readonly termCount?: number }
  | { readonly status: 'timeout' | 'failed' | 'stale' | 'cancelled' }

/** A consumer supplies this only when text processing is enabled. No audio or draft context is sent. */
export interface VoiceRefinement {
  readonly model: string
  readonly revision?: number
  readonly automatic?: boolean
  readonly termsEnabled?: boolean
  refine(text: string, signal: AbortSignal, trigger: 'manual' | 'auto'): Promise<RefinementOutcome>
}

/** `refine` covers the last dictation, `selection` the text selected in the editor. */
export type RefinementActionKind = 'refine' | 'selection' | 'busy' | 'undo' | 'redo' | 'timeout' | 'failed' | 'unchanged' | 'stale'

export interface DictationAction {
  readonly kind: RefinementActionKind
  readonly model: string
  readonly original: string
  readonly items: readonly DictationDifference[]
  /** Present once a refinement was applied. Joined, it always equals the passage in the draft. */
  readonly diff?: PassageDiff
  readonly termsEnabled?: boolean
  readonly termCount?: number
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

export type ReplaceOutcome =
  | { readonly kind: 'applied'; readonly anchor: PassageAnchor }
  | { readonly kind: 'pending'; readonly pending: PendingAnchor }
  | { readonly kind: 'overflow' }
  | { readonly kind: 'failed' }

export interface RefinementSurface {
  readDraft(): DraftSnapshot | undefined
  replace(text: string, range: LocatedRange): ReplaceOutcome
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

interface PassageEntry {
  plan: VoiceRefinement
  original: string
  outcome?: RefinementOutcome
  diff?: PassageDiff
  /** Came from the editor's selection instead of a dictation. */
  selected?: boolean
  /** The mix of wordings that undo replaced, so redo returns to it. */
  undone?: PassageDiff
  /** Earlier mixes the editor's own undo and redo can bring back. */
  past?: readonly PassageDiff[]
  anchor?: PassageAnchor
  pendingAnchor?: PendingAnchor & { readonly expected?: PassageAnchor }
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

/** Normalize model output, abort races, blank text and no-op edits into a single outcome union. */
export async function runRefinement(
  provider: VoiceRefinement,
  original: string,
  signal: AbortSignal,
  trigger: 'manual' | 'auto',
): Promise<RefinementOutcome> {
  if (signal.aborted) return { status: 'cancelled' }
  let onAbort: (() => void) | undefined
  const cancelled = new Promise<RefinementOutcome>(resolve => {
    onAbort = () => resolve({ status: 'cancelled' })
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const call = Promise.resolve()
    .then(() => provider.refine(original, signal, trigger))
    .catch((): RefinementOutcome => ({ status: signal.aborted ? 'cancelled' : 'failed' }))
  let result: RefinementOutcome
  try { result = await Promise.race([call, cancelled]) }
  finally { if (onAbort) signal.removeEventListener('abort', onAbort) }
  if (signal.aborted) return { status: 'cancelled' }
  const terms = 'termCount' in result && result.termCount !== undefined ? { termCount: result.termCount } : {}
  if (result.status === 'polished') {
    if (typeof result.text !== 'string' || !result.text.trim()) return { status: 'failed' }
    if (result.text === original) return { status: 'unchanged', ...terms }
    const items = Array.isArray(result.items)
      ? result.items.filter(pair => typeof pair?.before === 'string' && typeof pair.after === 'string') : []
    return { status: 'polished', text: result.text, items, ...terms }
  }
  return result.status === 'unchanged' ? { status: 'unchanged', ...terms } : { status: result.status }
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

/** Recognize an earlier mix in the passage's place while the text around it is unchanged, as after an editor undo. */
function tracePast({ anchor, past = [] }: PassageEntry, draft: DraftSnapshot) {
  if (!anchor || draft.text === anchor.draft) return
  const head = anchor.draft.slice(0, anchor.start), tail = anchor.draft.slice(anchor.end)
  const diff = past.find(mix => draft.text === head + passageText(mix) + tail)
  if (!diff) return
  const fragment = passageText(diff), { start } = anchor
  return { diff, anchor: { draft: draft.text, fragment, start, end: start + fragment.length, revision: draft.revision } }
}

/** Move to another mix and remember the one it replaces. */
function moveTo(entry: PassageEntry, diff: PassageDiff, undone?: PassageDiff) {
  const text = passageText(diff)
  entry.past = [...(entry.past ?? []).filter(mix => passageText(mix) !== text), entry.diff ?? restoreAll(diff, true)]
  entry.diff = diff
  entry.undone = undone
}

function trimRange(text: string, { start, end }: TextRange): TextRange | undefined {
  const selected = text.slice(start, end)
  if (!selected.trim()) return
  return { start: start + selected.length - selected.trimStart().length, end: end - selected.length + selected.trimEnd().length }
}

function toAction({ plan, original, outcome, diff, pending, selected }: PassageEntry): DictationAction {
  const items = outcome?.status === 'polished' ? outcome.items ?? [] : []
  const termCount = outcome && 'termCount' in outcome ? outcome.termCount : undefined
  const kind: RefinementActionKind = pending ? 'busy'
    : diff ? (isRestored(diff) ? 'redo' : 'undo')
    : outcome?.status === 'timeout' || outcome?.status === 'failed'
      || outcome?.status === 'unchanged' || outcome?.status === 'stale' ? outcome.status
    : selected ? 'selection' : 'refine'
  return {
    kind, model: plan.model, original, items,
    ...(diff ? { diff } : {}),
    ...(plan.termsEnabled !== undefined ? { termsEnabled: plan.termsEnabled } : {}),
    ...(termCount !== undefined ? { termCount } : {}),
  }
}

/** Shared single-passage refinement controller for both native and custom editors. */
export function createPassageRefinement(
  surface: () => RefinementSurface,
  publish: (action?: DictationAction) => void,
) {
  let passage: PassageEntry | undefined
  let pendingScope: PlanScope | undefined
  let offer: SelectionOffer | undefined

  /** The selection action, unless the passage is busy or already covers the same text. */
  function offered(): DictationAction | undefined {
    if (!offer?.action || passage?.pending) return
    const { start, end, draft } = offer.anchor
    const covered = passage?.anchor && passage.outcome?.status !== 'stale' && trimRange(passage.anchor.draft, passage.anchor)
    return covered && passage?.anchor?.draft === draft && covered.start === start && covered.end === end ? undefined : offer.action
  }

  function read(): DictationAction | undefined {
    return offered() ?? (passage && toAction(passage))
  }

  const emit = () => publish(read())

  /** Replace the offer and publish only when the visible action changes. */
  function setOffer(next: SelectionOffer | undefined) {
    const before = offered()
    if (offer && offer.request !== next?.request) offer.request.scope?.abort()
    offer = next
    if (offered() !== before) emit()
  }

  function clear() {
    pendingScope?.abort()
    pendingScope = undefined
    setOffer(undefined)
    if (!passage) return
    const previous = passage
    passage = undefined
    previous.pending?.abort()
    previous.scope?.abort()
    publish()
  }

  function resolve(entry: PassageEntry): LocatedRange | undefined {
    const host = surface()
    if (entry.scope && !entry.scope.current()) return
    if (!entry.scope && entry.outcome?.status !== 'polished' && host.isPlanCurrent && !host.isPlanCurrent(entry.plan)) return
    const draft = host.readDraft()
    if (!draft) return
    let next: PassageAnchor | undefined
    const traced = entry.pendingAnchor ? undefined : tracePast(entry, draft)
    if (entry.pendingAnchor) {
      if (draft.revision === entry.pendingAnchor.afterRevision) return
      const { expected, fragment } = entry.pendingAnchor
      const match = expected?.draft === draft.text ? { ...expected, kind: 'unique' as const } : locateExact(draft.text, fragment)
      if (match.kind !== 'unique') return
      next = { draft: draft.text, fragment, start: match.start, end: match.end, revision: draft.revision }
    } else if (traced) {
      next = traced.anchor
    } else if (entry.anchor) {
      next = reanchorPassage(entry.anchor, draft)
    }
    if (!next) return
    const range: LocatedRange = { start: next.start, end: next.end, revision: next.revision }
    if (host.acceptRange && !host.acceptRange(draft, range)) return
    entry.anchor = next
    entry.pendingAnchor = undefined
    if (traced) {
      moveTo(entry, traced.diff, isRestored(traced.diff) ? entry.diff : undefined)
      emit()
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
    const range = resolve(passage)
    if (!range) clear()
    return range
  }

  function replaceDiff(entry: PassageEntry, diff: PassageDiff, change: { outcome?: RefinementOutcome; undone?: PassageDiff } = {}) {
    const text = passageText(diff)
    const range = sync()
    if (!range || passage !== entry) return
    const host = surface()
    if (host.isLocked?.()) return clear()
    const draft = host.readDraft()?.text ?? ''
    const result = host.replace(text, range)
    if (passage !== entry) return
    if (result.kind === 'overflow') {
      // Keep an existing local version when a redo temporarily overflows; drop a brand-new oversized result.
      if (!entry.diff) clear()
      return
    }
    if (result.kind === 'failed') return clear()
    if (result.kind === 'applied') { entry.anchor = result.anchor; entry.pendingAnchor = undefined }
    else {
      // The editor reports its new text later. Repeated wording stays traceable while that text matches this edit.
      const { fragment } = result.pending
      const next = draft.slice(0, range.start) + fragment + draft.slice(range.end)
      entry.pendingAnchor = {
        ...result.pending, expected: { draft: next, fragment, start: range.start, end: range.start + fragment.length },
      }
    }
    moveTo(entry, diff, change.undone)
    if (change.outcome) entry.outcome = change.outcome
    emit()
  }

  /** The applied edits and where the passage sits now. Reads the last `sync` without retiring anything. */
  function locate(): { readonly start: number; readonly end: number; readonly diff: PassageDiff } | undefined {
    if (!passage?.diff || !passage.anchor || passage.pendingAnchor) return
    const { anchor: { draft, start, end }, diff } = passage
    return surface().readDraft()?.text === draft ? { start, end, diff } : undefined
  }

  /** Switch one edit between the original and the refined wording. No model is involved. */
  function toggle(index: number) {
    const entry = passage
    if (!entry?.diff || entry.pending || surface().isLocked?.() || !sync() || passage !== entry) return
    const diff = toggleEdit(entry.diff, index)
    if (diff) replaceDiff(entry, diff)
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

  async function apply(trigger: 'manual' | 'auto' = 'manual') {
    const selected = offered() && offer
    if (selected?.plan) {
      // The new passage takes over the plan scope along with the selected text.
      offer = undefined
      attach({ plan: selected.plan, original: selected.anchor.fragment, showing: 'original', scope: selected.request.scope },
        { anchor: selected.anchor }, true)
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
    const { kind, diff } = toAction(entry)
    if (diff) {
      return kind === 'undo' ? replaceDiff(entry, restoreAll(diff, true), { undone: diff })
        : replaceDiff(entry, entry.undone ?? restoreAll(diff, false))
    }
    if (kind !== 'refine' && kind !== 'selection' && kind !== 'failed' && kind !== 'timeout') return
    const pending = entry.pending = new AbortController()
    emit()
    const stop = entry.scope ? AbortSignal.any([entry.scope.signal, pending.signal]) : pending.signal
    const outcome = await runRefinement(entry.plan, entry.original, stop, trigger)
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
    replaceDiff(entry, diffPassage(entry.original, outcome.text), { outcome })
  }

  function attach(prepared: PreparedPassage, target: { anchor: PassageAnchor } | { pending: PendingAnchor }, selected = false) {
    pendingScope?.abort()
    pendingScope = undefined
    passage?.pending?.abort()
    passage?.scope?.abort()
    const { plan, original, outcome, showing, scope } = prepared
    passage = {
      plan, original, outcome, scope, selected,
      ...(outcome?.status === 'polished' ? { diff: diffPassage(original, outcome.text, showing === 'original') } : {}),
      ...('anchor' in target ? { anchor: target.anchor } : { pendingAnchor: target.pending }),
    }
    if ('anchor' in target && !sync()) return
    if (passage) emit()
  }

  /** Fallback when an asynchronous plan reader finishes after the transcript was already inserted. */
  async function acceptLatePlan(
    original: string,
    anchor: PassageAnchor,
    planPromise: Promise<VoiceRefinement | undefined>,
    scope: PlanScope,
  ) {
    clear()
    pendingScope = scope
    publish()
    let plan: VoiceRefinement | undefined
    try { plan = await planPromise } catch { /* Missing or failing optional plugin means plain dictation. */ }
    if (scope.signal.aborted || pendingScope !== scope) return
    pendingScope = undefined
    if (!plan || !scope.current()) return scope.abort()
    attach({ plan, original, showing: 'original', scope }, { anchor })
    if (passage?.plan === plan && plan.automatic) void apply('auto')
  }

  return { clear, sync, locate, select, toggle, apply: () => apply('manual'), attach, acceptLatePlan, read }
}

export type PassageRefinement = ReturnType<typeof createPassageRefinement>
