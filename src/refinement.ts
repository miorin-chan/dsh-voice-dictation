import { locateExact } from '@miorin/draft-match'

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

export type RefinementActionKind = 'refine' | 'busy' | 'undo' | 'redo' | 'timeout' | 'failed' | 'unchanged' | 'stale'

export interface DictationAction {
  readonly kind: RefinementActionKind
  readonly model: string
  readonly original: string
  readonly items: readonly DictationDifference[]
  readonly versions?: { readonly original: string; readonly refined: string }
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

interface PassageEntry {
  plan: VoiceRefinement
  original: string
  outcome?: RefinementOutcome
  showing: 'original' | 'refined'
  anchor?: PassageAnchor
  pendingAnchor?: PendingAnchor
  pending?: AbortController
  scope?: PlanScope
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

function toAction({ plan, original, outcome, showing, pending }: PassageEntry): DictationAction {
  const versions = outcome?.status === 'polished' ? { original, refined: outcome.text } : undefined
  const items = outcome?.status === 'polished' ? outcome.items ?? [] : []
  const termCount = outcome && 'termCount' in outcome ? outcome.termCount : undefined
  const kind: RefinementActionKind = pending ? 'busy'
    : versions ? (showing === 'refined' ? 'undo' : 'redo')
    : outcome?.status === 'timeout' || outcome?.status === 'failed'
      || outcome?.status === 'unchanged' || outcome?.status === 'stale' ? outcome.status
    : 'refine'
  return {
    kind, model: plan.model, original, items,
    ...(versions ? { versions } : {}),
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

  function clear() {
    pendingScope?.abort()
    pendingScope = undefined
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
    if (entry.pendingAnchor) {
      if (draft.revision === entry.pendingAnchor.afterRevision) return
      const match = locateExact(draft.text, entry.pendingAnchor.fragment)
      if (match.kind !== 'unique') return
      next = { draft: draft.text, fragment: entry.pendingAnchor.fragment, start: match.start, end: match.end, revision: draft.revision }
    } else if (entry.anchor) {
      next = reanchorPassage(entry.anchor, draft)
    }
    if (!next) return
    const range: LocatedRange = { start: next.start, end: next.end, revision: next.revision }
    if (host.acceptRange && !host.acceptRange(draft, range)) return
    entry.anchor = next
    entry.pendingAnchor = undefined
    return range
  }

  function sync(): LocatedRange | undefined {
    if (pendingScope && !pendingScope.current()) { clear(); return }
    if (!passage) return
    const range = resolve(passage)
    if (!range) clear()
    return range
  }

  function replaceVersion(
    entry: PassageEntry,
    text: string,
    showing: 'original' | 'refined',
    outcome: RefinementOutcome | undefined,
    fromBusy: boolean,
  ) {
    const range = sync()
    if (!range || passage !== entry) return
    const host = surface()
    if (host.isLocked?.()) return clear()
    const result = host.replace(text, range)
    if (passage !== entry) return
    if (result.kind === 'overflow') {
      // Keep an existing local version when a redo temporarily overflows; drop a brand-new oversized result.
      if (fromBusy) clear()
      return
    }
    if (result.kind === 'failed') return clear()
    if (result.kind === 'applied') { entry.anchor = result.anchor; entry.pendingAnchor = undefined }
    else entry.pendingAnchor = result.pending
    entry.showing = showing
    entry.outcome = outcome
    publish(toAction(entry))
  }

  async function apply(trigger: 'manual' | 'auto' = 'manual') {
    if (!passage) return
    const entry = passage
    if (entry.pending) {
      entry.pending.abort()
      entry.pending = undefined
      if (entry !== passage) return
      if (entry.outcome?.status === 'timeout' || entry.outcome?.status === 'failed') entry.outcome = undefined
      publish(toAction(entry))
      return
    }
    const range = sync()
    if (!range || passage !== entry || surface().isLocked?.()) return
    const kind = toAction(entry).kind
    if (kind === 'undo') return replaceVersion(entry, entry.original, 'original', entry.outcome, false)
    if (kind === 'redo' && entry.outcome?.status === 'polished') {
      return replaceVersion(entry, entry.outcome.text, 'refined', entry.outcome, false)
    }
    if (kind !== 'refine' && kind !== 'failed' && kind !== 'timeout') return
    const pending = entry.pending = new AbortController()
    publish(toAction(entry))
    const stop = entry.scope ? AbortSignal.any([entry.scope.signal, pending.signal]) : pending.signal
    const outcome = await runRefinement(entry.plan, entry.original, stop, trigger)
    if (pending.signal.aborted || passage !== entry) return
    entry.pending = undefined
    if (!sync() || passage !== entry) return
    if (outcome.status === 'cancelled') {
      if (entry.scope?.signal.aborted) return clear()
      entry.outcome = undefined
      return publish(toAction(entry))
    }
    if (outcome.status !== 'polished') {
      entry.outcome = outcome
      return publish(toAction(entry))
    }
    replaceVersion(entry, outcome.text, 'refined', outcome, true)
  }

  function attach(prepared: PreparedPassage, target: { anchor: PassageAnchor } | { pending: PendingAnchor }) {
    pendingScope?.abort()
    pendingScope = undefined
    passage?.pending?.abort()
    passage?.scope?.abort()
    passage = { ...prepared, ...('anchor' in target ? { anchor: target.anchor } : { pendingAnchor: target.pending }) }
    if ('anchor' in target && !sync()) return
    if (passage) publish(toAction(passage))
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

  return { clear, sync, apply: () => apply('manual'), attach, acceptLatePlan, read: () => (passage ? toAction(passage) : undefined) }
}

export type PassageRefinement = ReturnType<typeof createPassageRefinement>
