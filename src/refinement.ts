import type { DictationEditor } from './dictation.js'
import { insertTranscript, type DraftRange, type InsertResult } from './insert-draft.js'

export interface DictationDifference { readonly before: string; readonly after: string }
export interface DictationAction {
  readonly kind: 'refine' | 'busy' | 'failed' | 'undo' | 'redo' | 'warning'
  readonly model: string
  readonly items?: readonly DictationDifference[]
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
  revision?: number
  refined?: string
  action: DictationAction
  pending?: AbortController
}

// A change outside a substantial, unique, verbatim insertion can shift both offsets.
function locate(span: Inserted, draft: string): DraftRange | undefined {
  if (draft === span.text) return { start: span.start, end: span.end }
  if (Array.from(span.inserted.trim()).length < 4) return
  const start = draft.indexOf(span.inserted)
  if (start < 0 || draft.indexOf(span.inserted, start + 1) >= 0
    || span.text.indexOf(span.inserted) !== span.start || span.text.lastIndexOf(span.inserted) !== span.start) return
  return { start, end: start + span.inserted.length }
}

/** History belongs to one accepted insertion. Never replay a model call to switch versions. */
export function createRefinement(editor: () => DictationEditor, publish: (action?: DictationAction) => void) {
  let passage: Passage | undefined
  function clear() {
    if (!passage) return
    const previous = passage
    passage = undefined
    previous.pending?.abort()
    publish()
  }
  function update(entry: Passage, kind: DictationAction['kind'], items = entry.action.items) {
    entry.action = { kind, model: entry.action.model, items }
    publish(entry.action)
  }
  function sync() {
    if (!passage) return
    const target = editor()
    const range = locate(passage.span, target.getDraft())
    const changed = target.refinement?.model !== passage.action.model || target.refinement?.revision !== passage.revision
    if (!range || (passage.refined === undefined && changed)) clear()
    else return range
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
    const provider = editor().refinement
    if (!provider || kind === 'warning' || entry.pending) return
    const pending = entry.pending = new AbortController()
    update(entry, 'busy')
    let result: Awaited<ReturnType<VoiceRefinement['refine']>>
    try {
      result = await provider.refine(entry.original, pending.signal, trigger)
      if (!result.text.trim()) throw new Error('Empty refinement')
    } catch {
      entry.pending = undefined
      if (entry === passage && sync()) update(entry, 'failed')
      return
    }
    entry.pending = undefined
    if (entry !== passage || !sync()) return
    entry.refined = result.text
    replace(entry, result.text, 'undo', result.items)
  }
  return {
    clear, sync, apply: () => apply('manual'),
    accept(original: string, span: Inserted) {
      const provider = editor().refinement
      if (!provider) return publish()
      passage = { original, span, revision: provider.revision, action: { kind: 'refine', model: provider.model } }
      publish(passage.action)
      if (provider.automatic) void apply('auto')
    },
  }
}
