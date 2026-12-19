import { insertTranscript, type DraftRange, type InsertResult } from './insert-draft.js'
import { createRefinementStore, trackTranscription } from './refinement.js'
import type { SpeechRemote, SpeechRequest } from './types.js'

interface InsertOptions { range?: DraftRange; truncate?: boolean }
export interface DictationEditor {
  getDraft(): string
  insertText(text: string, options: InsertOptions): InsertResult | { kind: 'blocked' }
  maxLength?: number
  /** A manual replacement that exceeds the limit leaves the accepted transcript intact. */
  onOverflow?(over: number): void
}

export interface DictationAction {
  readonly kind: 'refine' | 'busy' | 'failed' | 'undo' | 'redo' | 'warning'
  readonly warning: boolean
  /** Only standalone warnings need snippets. Undo and redo compare in the draft. */
  readonly items?: readonly { before: string; after: string }[]
}

function accepted(result: InsertResult | { kind: 'blocked' }) {
  if (result.kind === 'inserted' && !result.truncated) {
    return { revision: result.text, start: result.start, end: result.end }
  }
}

/** One controller per draft. The editor owns selection, persistence and focus. */
export function createVoiceDictation(editor: DictationEditor) {
  const pending = trackTranscription()
  const store = createRefinementStore<DictationEditor, string>({
    revision: target => target.getDraft(),
    replace(target, { start, end, revision }, text) {
      // Replace the entire insertion including any automatic boundary spaces.
      const range = { start, end }
      const preview = insertTranscript(revision, text, range, target.maxLength)
      if (preview.kind === 'overflow') target.onOverflow?.(preview.over)
      if (preview.kind !== 'inserted' || preview.text === revision) return
      return accepted(target.insertText(text, { range }))
    },
  })
  let snapshot: DictationAction | undefined
  store.subscribe(() => {
    const notice = store.read(editor)
    if (!notice) snapshot = undefined
    else if ('ticket' in notice) snapshot = { kind: notice.running ? 'busy' : notice.failed ? 'failed' : 'refine', warning: false }
    else if ('items' in notice) snapshot = { kind: 'warning', warning: true, items: notice.items }
    else if (notice.showing === 'original') snapshot = { kind: 'redo', warning: false }
    else snapshot = { kind: 'undo', warning: notice.warning }
  })
  function clear() {
    pending.clear()
    store.publish(editor)
  }
  return {
    subscribe: store.subscribe,
    getSnapshot: () => snapshot,
    clear,
    sync() {
      const notice = store.read(editor)
      if (notice && notice.revision !== editor.getDraft()) store.publish(editor)
    },
    transcribe(runtime: Pick<SpeechRemote, 'transcribe'>, request: SpeechRequest, signal: AbortSignal) {
      clear()
      return pending.transcribe(request, signal, () => runtime.transcribe(request, signal))
    },
    insert(text: string, options: InsertOptions = {}) {
      const result = editor.insertText(text, options)
      if (result.kind !== 'inserted') return result
      const range = accepted(result)
      const match = pending.take(text)
      if (!range || !match) store.publish(editor)
      else if (match.original) {
        // Don't offer a toggle if the original would overflow or differ only by trimmed spaces.
        const undo = insertTranscript(result.text, match.original, range, editor.maxLength)
        store.accept(editor, undo.kind === 'inserted' && undo.text !== result.text ? range : undefined, match)
      } else store.accept(editor, range, match)
      return result
    },
    async apply() {
      const notice = store.read(editor)
      if (!notice) return
      if ('ticket' in notice) await store.retry(editor, notice)
      else if ('showing' in notice) store.toggle(editor, notice)
    },
  }
}
