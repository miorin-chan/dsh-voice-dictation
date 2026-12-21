import { encodeAudioBase64, RecordingError, type RecordingFailure, type VoiceRecordingHandle } from './capture.js'
import { insertTranscript, type DraftRange, type InsertResult } from './insert-draft.js'
import { createRefinement, type DictationAction, type VoiceRefinement } from './refinement.js'
import type { VoiceRuntime } from './runtime.js'
import type { SpeechRequest } from './types.js'

export interface DictationEditor {
  getDraft(): string
  getRange(): DraftRange
  insertText(text: string, options: { range: DraftRange; truncate: boolean }): InsertResult | { kind: 'blocked' }
  disabled?: boolean
  maxLength?: number
  onOverflow?(over: number): void
  sessionId?: string | undefined
  workspaceId?: string | undefined
  refinement?: VoiceRefinement
}

export type VoiceFailure = Exclude<RecordingFailure, 'cancelled'> | 'disconnected' | 'notReady' | 'tooLarge' | 'failed'
interface Destination { cloud: boolean; waking: boolean }
export type VoiceState =
  | { phase: 'idle'; action?: DictationAction }
  | { phase: 'requesting' }
  | ({ phase: 'recording'; recording: VoiceRecordingHandle; startedAt: number } & Destination)
  | ({ phase: 'transcribing' } & Destination)
  | { phase: 'notice'; reason: VoiceFailure; cloud?: boolean; code?: string }
  | { phase: 'review'; text: string; overflow?: Extract<InsertResult, { kind: 'overflow' }>; canInsert: boolean }

interface Capture {
  abort: AbortController
  draft: string
  range: DraftRange
  recording?: VoiceRecordingHandle
  timer?: ReturnType<typeof setTimeout>
  target?: Destination & { providerId: string; language: string; maxDurationSeconds: number; maxAudioBytes: number }
  request?: SpeechRequest
  unsubscribe: () => void
}

/** Read editor callbacks at use time, including after permission prompts and during retries. */
export function createVoiceDictation(runtime: VoiceRuntime, editor: () => DictationEditor) {
  const listeners = new Set<() => void>()
  let state: VoiceState = { phase: 'idle' }
  let current: Capture | undefined
  let destination: Pick<DictationEditor, 'sessionId' | 'workspaceId'> | undefined
  const history = createRefinement(editor, runtime, action => publish(action ? { phase: 'idle', action } : { phase: 'idle' }))

  function publish(next: VoiceState) {
    state = next
    for (const listener of listeners) listener()
  }

  function release() {
    const run = current
    if (!run) return
    current = undefined
    run.unsubscribe()
    clearTimeout(run.timer)
    run.abort.abort()
    void run.recording?.dispose().catch(() => {})
  }

  function active(run = current) {
    if (current !== run) return false
    if (!destination) return true
    const { sessionId, workspaceId } = editor()
    if (sessionId === destination.sessionId && workspaceId === destination.workspaceId) return true
    cancel()
    return false
  }

  function cancel() {
    destination = undefined
    release()
    history.clear()
    if (state.phase !== 'idle' || state.action) publish({ phase: 'idle' })
  }

  function notice(reason: VoiceFailure) {
    release()
    publish({ phase: 'notice', reason })
  }

  function captureFailed(run: Capture, failure: unknown) {
    if (run !== current) return
    const reason = failure instanceof RecordingError ? failure.kind : 'unavailable'
    if (reason === 'cancelled') cancel()
    else notice(reason)
  }

  async function start() {
    if (current || state.phase === 'review' || editor().disabled || !runtime.getSnapshot().available) return
    history.clear()
    const { sessionId, workspaceId } = editor()
    destination = { sessionId, workspaceId }
    const run: Capture = {
      abort: new AbortController(), draft: editor().getDraft(), range: editor().getRange(),
      unsubscribe: runtime.subscribe(() => { if (!runtime.getSnapshot().available) cancel() }),
    }
    current = run
    publish({ phase: 'requesting' })
    const result = await runtime.catalog().catch(() => undefined)
    if (!active(run)) return
    if (!result?.ok) return notice('disconnected')
    const { selection, providers, maxDurationSeconds, maxAudioBytes } = result.value
    const provider = providers.find(item => item.id === selection.providerId)
    if (!provider || !['ready', 'standby', 'waking'].includes(provider.preparation.phase)) return notice('notReady')
    const cloud = provider.location === 'cloud'
    const waking = provider.preparation.phase === 'waking'
    run.target = {
      providerId: selection.providerId, language: selection.language, cloud, waking,
      maxDurationSeconds: maxDurationSeconds > 0 && Number.isFinite(maxDurationSeconds) ? maxDurationSeconds : 120,
      maxAudioBytes: maxAudioBytes > 0 && Number.isFinite(maxAudioBytes) ? maxAudioBytes : 4 * 1024 * 1024,
    }
    try {
      const recording = run.recording = runtime.createRecording()
      await recording.start(error => captureFailed(run, error))
      if (!active(run)) return
      run.timer = setTimeout(() => { if (current === run) void stop() }, run.target.maxDurationSeconds * 1000)
      publish({ phase: 'recording', recording, startedAt: Date.now(), cloud, waking })
    } catch (error) {
      captureFailed(run, error)
    }
  }

  async function stop() {
    const run = current
    if (!run?.recording || !run.target || state.phase !== 'recording') return
    clearTimeout(run.timer)
    const { cloud, waking, maxDurationSeconds, maxAudioBytes, providerId, language } = run.target
    publish({ phase: 'transcribing', cloud, waking })
    try {
      const wave = await run.recording.stop(maxDurationSeconds)
      if (!active(run)) return
      void run.recording.dispose().catch(() => {})
      run.recording = undefined
      if (!wave.length) return notice('empty')
      if (wave.byteLength > maxAudioBytes) return notice('tooLarge')
      run.request = { audioBase64: encodeAudioBase64(wave), providerId, language }
    } catch (error) {
      return captureFailed(run, error)
    }
    await transcribe(run)
  }

  async function transcribe(run: Capture) {
    if (!run.request || !run.target || !active(run)) return
    const { cloud } = run.target
    const result = await runtime.transcribe(run.request, run.abort.signal).catch(() => undefined)
    if (!active(run)) return
    if (!result?.ok) {
      if (result?.error.code === 'speech/invalid-audio') return notice('tooLarge')
      // Keep audio in memory only for an explicit retry with the same destination.
      const details = result?.error.details
      const code = details && typeof details === 'object' && 'code' in details && typeof details.code === 'string'
        ? details.code : result?.error.code
      return publish({ phase: 'notice', reason: 'failed', cloud, code })
    }
    release()
    const text = result.value.text
    if (!text.trim()) return notice('empty')
    if (editor().disabled || editor().getDraft() !== run.draft) return review(text)
    insert(text, run.range, false)
  }

  async function retry() {
    if (state.phase !== 'notice' || editor().disabled) return
    const run = current
    if (!run?.target) return start()
    const { cloud, waking } = run.target
    publish({ phase: 'transcribing', cloud, waking })
    await transcribe(run)
  }

  function review(text: string) {
    const target = editor()
    const draft = target.getDraft(), range = target.getRange()
    const preview = insertTranscript(draft, text, range, target.maxLength)
    const overflow = preview.kind === 'overflow' ? preview : undefined
    const canInsert = !overflow || insertTranscript(draft, text, range, target.maxLength, { truncate: true }).kind === 'inserted'
    if (state.phase === 'review' && state.text === text && state.canInsert === canInsert
      && state.overflow?.over === overflow?.over && state.overflow?.remaining === overflow?.remaining) return
    publish({ phase: 'review', text, overflow, canInsert })
  }

  function insert(text: string, range: DraftRange, truncate: boolean) {
    const result = editor().insertText(text, { range, truncate })
    if (result.kind !== 'inserted') return review(text)
    if (!result.truncated) void history.accept(text, result)
    else publish({ phase: 'idle' })
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start, stop, retry, cancel,
    insertPending(truncate = false) {
      if (state.phase !== 'review' || editor().disabled || !active()) return
      insert(state.text, editor().getRange(), truncate && !!state.overflow)
    },
    sync() {
      if (!active()) return
      if (state.phase === 'review') review(state.text)
      else if (state.phase === 'idle') history.sync()
    },
    apply: history.apply,
    clearAction: history.clear,
  }
}

export type VoiceDictation = ReturnType<typeof createVoiceDictation>
