import type { DraftRange } from './insert-draft.js'

interface Difference { before: string; after: string }
interface Insertion<R> extends DraftRange { revision: R }
interface Retry<R> extends Insertion<R> { text: string; ticket: string; running?: AbortController; failed?: boolean }
interface Versions<R> extends Insertion<R> {
  original: string
  refined: string
  showing: 'original' | 'refined'
  warning: boolean
}
type Notice<R> = { revision: R; items: Difference[] } | Retry<R> | Versions<R>
export type RetryRequest = (text: string, ticket: string, signal: AbortSignal) => Promise<Response>

function post(path: string, body: object, signal: AbortSignal) {
  return fetch(new URL(`api/dictation-refine/${path}`, document.baseURI), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, cache: 'no-store',
    body: JSON.stringify(body),
  })
}

const requestRetry: RetryRequest = (text, ticket, signal) => post('retry', { text, ticket },
  AbortSignal.any([signal, AbortSignal.timeout(20000)]))

// Qwen supplies the metadata directly. Other explicit engines need the optional
// owner route to issue a ticket for the actual transcript, never for client text.
async function transcribe<T>(request: unknown, signal: AbortSignal, native: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  if (typeof document === 'undefined' || !document.baseURI || typeof fetch !== 'function'
    || !request || typeof request !== 'object' || !('providerId' in request) || typeof request.providerId !== 'string'
    || !request.providerId || request.providerId === 'qwen3-asr-1.7b' || request.providerId === 'auto'
    || !('audioBase64' in request) || typeof request.audioBase64 !== 'string') return native()
  const { providerId, audioBase64 } = request
  const language = 'language' in request && typeof request.language === 'string' ? request.language : undefined
  const response = await post('transcribe', { providerId, audioBase64, language }, signal)
  signal.throwIfAborted()
  // Only a missing route/controller or non-owner response guarantees no recognition ran.
  if ([204, 403, 404].includes(response.status)) return native()
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const result = await response.json()
  signal.throwIfAborted()
  if (result?.ok === true && typeof result.value?.text === 'string') return result
  if (result?.ok === false && typeof result.error?.code === 'string') return result
  throw new Error('Invalid transcription response')
}

function differences(value: unknown) {
  const items: Difference[] = []
  if (!Array.isArray(value)) return items
  for (const pair of value.slice(0, 3)) {
    if (typeof pair?.before === 'string' && typeof pair.after === 'string' && pair.before !== pair.after
      && pair.before.length <= 80 && pair.after.length <= 80) items.push({ before: pair.before, after: pair.after })
  }
  return items
}

function resultWithHints(result: unknown, retainText: boolean) {
  if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true || !('value' in result)) return
  const value = result.value
  if (!value || typeof value !== 'object' || !('text' in value) || typeof value.text !== 'string' || !value.text.trim()) return
  if ('dictationRetry' in value && typeof value.dictationRetry === 'string' && /^[a-f0-9]{64}$/.test(value.dictationRetry)) {
    return { text: value.text, ticket: value.dictationRetry }
  }
  const items = differences('dictationAdvisories' in value && value.dictationAdvisories)
  if ('dictationOriginal' in value && typeof value.dictationOriginal === 'string' && value.dictationOriginal.trim()) {
    if (value.text === value.dictationOriginal && !retainText) return
    return { text: value.text, original: value.dictationOriginal, items }
  }
  if (items.length) return { text: value.text, items }
  if (retainText) return { text: value.text, original: value.text, items }
}

// Keep the pending result through an insertion conflict. Consume it exactly once on commit.
export function trackTranscription({ retainText = false } = {}) {
  let current: { signal: AbortSignal; hints?: ReturnType<typeof resultWithHints> } | undefined
  return {
    clear() { current = undefined },
    async transcribe<T>(request: unknown, signal: AbortSignal, native: () => Promise<T>) {
      const run = { signal }
      current = run
      const result = await transcribe(request, signal, native)
      if (current === run && !signal.aborted) {
        try { current.hints = resultWithHints(result, retainText) } catch { /* Optional metadata cannot invalidate speech. */ }
      }
      return result
    },
    take(text: string) {
      const run = current
      current = undefined
      if (run?.hints && !run.signal.aborted && run.hints.text.trim() === text.trim()) return run.hints
    },
  }
}

function versions<R>(range: Insertion<R>, original: string, refined: string, items: Difference[]): Versions<R> {
  return { ...range, original, refined, showing: 'refined', warning: items.length > 0 }
}

/** Native editors use revision numbers. Plain text editors can compare the accepted draft itself. */
export function createRefinementStore<E extends object, R>(editor: {
  revision(actions: E): R
  replace(actions: E, range: Insertion<R>, text: string): Insertion<R> | undefined
  /** Optional local review of a successful reply, including an unchanged transcript. */
  finalize?(actions: E, original: string, result: string, signal: AbortSignal): Promise<string>
  /** Keep the accepted span for local suggestions even when there is no edit to undo. */
  retainText?: boolean
}, request: RetryRequest = requestRetry) {
  const notices = new WeakMap<E, Notice<R>>()
  const listeners = new Set<() => void>()
  function publish(actions: E, notice?: Notice<R>) {
    const previous = notices.get(actions)
    if (previous && 'ticket' in previous) previous.running?.abort()
    if (notice) notices.set(actions, notice)
    else if (!notices.delete(actions)) return
    for (const listener of listeners) listener()
  }
  function accept(actions: E, range: Insertion<R> | undefined, match: ReturnType<typeof resultWithHints>) {
    if (range && match?.original) publish(actions, versions(range, match.original, match.text, match.items))
    else if (range && match?.ticket) publish(actions, { ...range, text: match.text, ticket: match.ticket })
    else if (match?.items?.length) publish(actions, { revision: editor.revision(actions), items: match.items })
    else publish(actions)
  }
  function toggle(actions: E, notice: Versions<R>) {
    if (notices.get(actions) !== notice || notice.original === notice.refined) return
    if (editor.revision(actions) !== notice.revision) return publish(actions)
    const showing = notice.showing === 'refined' ? 'original' : 'refined'
    const range = editor.replace(actions, notice, notice[showing])
    publish(actions, range && { ...notice, ...range, showing })
  }
  async function retry(actions: E, notice: Retry<R>) {
    if (notice.running || notices.get(actions) !== notice) return
    const { revision, text, ticket } = notice
    if (editor.revision(actions) !== revision) return publish(actions)
    const running = new AbortController()
    const pending = { ...notice, running }
    publish(actions, pending)
    try {
      const response = await request(text, ticket, running.signal)
      if (running.signal.aborted) return
      if (response.status === 409) return publish(actions)
      if (!response.ok) throw new Error('Retry failed')
      const value = await response.json()
      if (running.signal.aborted) return
      if (typeof value?.text !== 'string' || !value.text.trim()) throw new Error('No text')
      if (editor.revision(actions) !== revision) return publish(actions)
      const result = editor.finalize ? await editor.finalize(actions, text, value.text, running.signal) : value.text
      if (running.signal.aborted || notices.get(actions) !== pending) return
      if (!result.trim()) throw new Error('No text')
      if (editor.revision(actions) !== revision) return publish(actions)
      if (result === text) {
        const { start, end } = notice
        return publish(actions, editor.retainText ? versions({ start, end, revision }, text, text, []) : undefined)
      }
      const range = editor.replace(actions, notice, result)
      publish(actions, range && versions(range, text, result, differences(value.dictationAdvisories)))
    } catch {
      if (notices.get(actions) === pending) {
        publish(actions, editor.revision(actions) === revision ? { ...notice, failed: true } : undefined)
      }
    }
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    read: (actions: E) => notices.get(actions),
    publish, accept, retry, toggle,
  }
}
