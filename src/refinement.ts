import { locateExact } from '@miorin/draft-match'
import type { DictationEditor } from './dictation.js'
import { insertTranscript, type DraftRange, type InsertResult } from './insert-draft.js'
import type { VoiceRuntime } from './runtime.js'

export interface DictationDifference { readonly before: string; readonly after: string }
export interface DictationAction {
  readonly kind: 'refine' | 'busy' | 'failed' | 'undo' | 'redo' | 'warning' | 'stale' | 'unchanged'
  readonly model: string
  readonly items?: readonly DictationDifference[]
  readonly versions?: { readonly original: string; readonly refined: string }
}

/** A consumer supplies this only when text processing is enabled. No audio or draft context is sent. */
export interface VoiceRefinement {
  readonly model: string
  readonly revision?: number
  readonly automatic?: boolean
  refine(text: string, signal: AbortSignal, trigger: 'manual' | 'auto'): Promise<{
    text: string; items?: readonly DictationDifference[]
  }>
}

type Inserted = Extract<InsertResult, { kind: 'inserted' }>
interface Passage {
  span: Inserted
  original: string
  provider: VoiceRefinement
  refined?: string
  action: DictationAction
  pending?: AbortController
}

// A change outside a substantial, unique, verbatim insertion can shift both offsets.
function locate(span: Inserted, draft: string): DraftRange | undefined {
  if (draft === span.text) return { start: span.start, end: span.end }
  if (Array.from(span.inserted.trim()).length < 4) return
  const previous = locateExact(span.text, span.inserted)
  const next = locateExact(draft, span.inserted)
  if (previous.kind !== 'unique' || previous.start !== span.start || next.kind !== 'unique') return
  // A copy elsewhere can be the only match left after editing the original.
  if (span.text.slice(0, span.start) !== draft.slice(0, next.start)
    && span.text.slice(span.end) !== draft.slice(next.end)) return
  return { start: next.start, end: next.end }
}

/** History belongs to one accepted insertion. Never replay a model call to switch versions. */
export function createRefinement(editor: () => DictationEditor, runtime: VoiceRuntime, publish: (action?: DictationAction) => void) {
  let passage: Passage | undefined
  let lifetime: { scope: AbortController; current(): boolean } | undefined
  function clear() {
    lifetime?.scope.abort()
    lifetime = undefined
    if (!passage) return
    const previous = passage
    passage = undefined
    previous.pending?.abort()
    publish()
  }
  function update(entry: Passage, kind: DictationAction['kind'], items = entry.action.items) {
    const versions = entry.refined === undefined ? undefined : { original: entry.original, refined: entry.refined }
    entry.action = { kind, model: entry.action.model, items, versions }
    publish(entry.action)
  }
  function sync() {
    if (lifetime && !lifetime.current()) return clear()
    if (!passage) return
    const target = editor()
    const draft = target.getDraft()
    const range = locate(passage.span, draft)
    const changed = !lifetime && (target.refinement?.model !== passage.action.model
      || target.refinement?.revision !== passage.provider.revision)
    if (!range || (passage.refined === undefined && changed)) clear()
    else {
      if (draft !== passage.span.text) passage.span = { ...passage.span, ...range, text: draft }
      return range
    }
  }
  function replace(entry: Passage, text: string, kind: 'undo' | 'redo', items?: readonly DictationDifference[]) {
    const range = sync()
    if (!range) return
    const target = editor()
    if (target.disabled) return clear()
    const draft = target.getDraft()
    const preview = insertTranscript(draft, text, range, target.maxLength)
    if (preview.kind === 'overflow') {
      target.onOverflow?.(preview.over)
      // The original stays intact. A saved local version can still fit after further editing.
      if (entry.action.kind === 'busy') clear()
      return
    }
    if (preview.kind !== 'inserted' || preview.text === draft) return clear()
    const result = target.insertText(text, { range, truncate: false })
    if (passage !== entry || result.kind !== 'inserted' || result.truncated) return clear()
    entry.span = result
    update(entry, kind, items)
  }
  async function apply(trigger: 'manual' | 'auto') {
    if (!sync() || !passage || editor().disabled) return
    const entry = passage
    const { kind } = entry.action
    if (kind === 'undo') return replace(entry, entry.original, 'redo')
    if (kind === 'redo' && entry.refined) return replace(entry, entry.refined, 'undo')
    if (entry.pending) {
      entry.pending.abort()
      entry.pending = undefined
      return update(entry, 'refine')
    }
    if (kind !== 'refine' && kind !== 'failed') return
    const pending = entry.pending = new AbortController()
    update(entry, 'busy')
    let result: Awaited<ReturnType<VoiceRefinement['refine']>>
    try {
      result = await entry.provider.refine(entry.original, pending.signal, trigger)
      if (!result.text.trim()) throw new Error('Empty refinement')
    } catch (error) {
      if (pending.signal.aborted) return
      entry.pending = undefined
      if (entry !== passage || !sync()) return
      if (error instanceof Error && error.message === 'stale') return update(entry, 'stale')
      if (error instanceof Error && error.message === 'cancelled') return clear()
      update(entry, 'failed')
      return
    }
    if (pending.signal.aborted) return
    entry.pending = undefined
    if (entry !== passage || !sync()) return
    if (result.text === entry.original) return update(entry, 'unchanged')
    entry.refined = result.text
    replace(entry, result.text, 'undo', result.items)
  }
  function activate(original: string, span: Inserted, provider: VoiceRefinement) {
    passage = { original, span, provider, action: { kind: 'refine', model: provider.model } }
    if (!sync()) return
    publish(passage.action)
    if (provider.automatic) void apply('auto')
  }
  async function accept(original: string, span: Inserted) {
    const { refinement, sessionId, workspaceId } = editor()
    if (refinement) return activate(original, span, refinement)
    const readPlan = runtime.refinementPlan
    if (!readPlan) return publish()
    // A slow or absent plugin must never hold up the accepted transcript.
    const scope = new AbortController()
    lifetime = {
      scope, current: () => runtime.refinementPlan === readPlan && editor().sessionId === sessionId
        && editor().workspaceId === workspaceId,
    }
    publish()
    let provider: VoiceRefinement | undefined
    try { provider = await readPlan(sessionId ?? '', scope.signal, workspaceId) }
    catch { /* An unavailable optional service means plain dictation. */ }
    if (scope.signal.aborted) return
    if (!provider || !lifetime.current()) return clear()
    activate(original, span, provider)
  }
  return { clear, sync, apply: () => apply('manual'), accept }
}
