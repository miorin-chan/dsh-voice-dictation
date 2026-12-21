import { encodeAudioBase64, RecordingError, type RecordingFailure, type VoiceRecordingHandle } from './capture.js'
import { insertTranscript, type DraftRange, type InsertResult } from './insert-draft.js'
import {
  createPassageRefinement, preparePassage, type DictationAction, type PassageAnchor,
  type PlanScope, type PreparedPassage, type RefinementSurface, type VoiceRefinement,
} from './refinement.js'
import type { VoiceRuntime, VoiceRefinementPlan } from './runtime.js'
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
  | { phase: 'refining'; model: string; original: string }
  | { phase: 'notice'; reason: VoiceFailure; cloud?: boolean; code?: string }
  | { phase: 'review'; text: string; overflow?: Extract<InsertResult, { kind: 'overflow' }>; canInsert: boolean }

interface PendingPlan {
  readonly scope: PlanScope
  readonly promise: Promise<VoiceRefinement | undefined>
  done: boolean
  value?: VoiceRefinement
}

interface Capture {
  abort: AbortController
  draft: string
  range: DraftRange
  recording?: VoiceRecordingHandle
  timer?: ReturnType<typeof setTimeout>
  target?: Destination & { providerId: string; language: string; maxDurationSeconds: number; maxAudioBytes: number }
  request?: SpeechRequest
  plan?: PendingPlan
  keep?: () => void
  checkPlan?: () => void
  unsubscribe: () => void
}

function toAnchor(result: Extract<InsertResult, { kind: 'inserted' }>): PassageAnchor {
  return { draft: result.text, fragment: result.inserted, start: result.start, end: result.end }
}

/** Read editor callbacks at use time, including after permission prompts and during retries. */
export function createVoiceDictation(runtime: VoiceRuntime, editor: () => DictationEditor) {
  const listeners = new Set<() => void>()
  let state: VoiceState = { phase: 'idle' }
  let current: Capture | undefined
  let destination: Pick<DictationEditor, 'sessionId' | 'workspaceId'> | undefined
  let reviewPrepared: PreparedPassage | undefined

  const surface = (): RefinementSurface => ({
    readDraft: () => ({ text: editor().getDraft() }),
    isLocked: () => !!editor().disabled,
    isPlanCurrent: plan => {
      const next = editor().refinement
      return next?.model === plan.model && next?.revision === plan.revision
    },
    replace(text, range) {
      const target = editor()
      const draft = target.getDraft()
      const preview = insertTranscript(draft, text, range, target.maxLength)
      if (preview.kind === 'overflow') {
        target.onOverflow?.(preview.over)
        return { kind: 'overflow' }
      }
      if (preview.kind !== 'inserted' || preview.text === draft) return { kind: 'failed' }
      const result = target.insertText(text, { range, truncate: false })
      if (result.kind !== 'inserted' || result.truncated) return { kind: 'failed' }
      return { kind: 'applied', anchor: toAnchor(result) }
    },
  })

  const history = createPassageRefinement(surface, action => {
    publish(action ? { phase: 'idle', action } : { phase: 'idle' })
  })

  function publish(next: VoiceState) {
    state = next
    for (const listener of listeners) listener()
  }

  function clearReview() {
    reviewPrepared?.scope?.abort()
    reviewPrepared = undefined
  }

  function release(abortPlan = true) {
    const run = current
    if (!run) return
    current = undefined
    run.unsubscribe()
    clearTimeout(run.timer)
    run.keep = undefined
    run.checkPlan = undefined
    run.abort.abort()
    if (abortPlan) run.plan?.scope.abort()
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
    clearReview()
    release()
    history.clear()
    if (state.phase !== 'idle' || state.action) publish({ phase: 'idle' })
  }

  function keepOriginal() {
    current?.keep?.()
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

  function beginPlan(readPlan: VoiceRefinementPlan, sessionId: string | undefined, workspaceId: string | undefined): PendingPlan {
    const controller = new AbortController()
    const scope: PlanScope = {
      signal: controller.signal,
      abort: () => controller.abort(),
      current: () => runtime.refinementPlan === readPlan && editor().sessionId === sessionId && editor().workspaceId === workspaceId,
    }
    let raw: unknown
    try { raw = readPlan(sessionId ?? '', controller.signal, workspaceId) }
    catch { raw = undefined }
    if (!raw || typeof (raw as PromiseLike<VoiceRefinement | undefined>).then !== 'function') {
      const value = raw as VoiceRefinement | undefined
      return { scope, done: true, value, promise: Promise.resolve(value) }
    }
    const pending: PendingPlan = {
      scope,
      done: false,
      promise: (raw as Promise<VoiceRefinement | undefined>).then(value => {
        pending.done = true
        pending.value = value
        return value
      }, () => {
        pending.done = true
        return undefined
      }),
    }
    return pending
  }

  async function start() {
    if (current || state.phase === 'review' || editor().disabled || !runtime.getSnapshot().available) return
    clearReview()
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
    const { refinement: directBefore, sessionId, workspaceId } = editor()
    run.plan?.scope.abort()
    run.plan = !directBefore && runtime.refinementPlan ? beginPlan(runtime.refinementPlan, sessionId, workspaceId) : undefined
    const result = await runtime.transcribe(run.request, run.abort.signal).catch(() => undefined)
    if (!active(run)) return
    if (!result?.ok) {
      run.plan?.scope.abort()
      run.plan = undefined
      if (result?.error.code === 'speech/invalid-audio') return notice('tooLarge')
      // Keep audio in memory only for an explicit retry with the same destination.
      const details = result?.error.details
      const code = details && typeof details === 'object' && 'code' in details && typeof details.code === 'string'
        ? details.code : result?.error.code
      return publish({ phase: 'notice', reason: 'failed', cloud, code })
    }
    // Release audio bytes immediately once recognition succeeds.
    run.request = undefined
    const original = result.value.text
    if (!original.trim()) return notice('empty')

    const direct = editor().refinement
    let plan: VoiceRefinement | undefined = direct
    let scope: PlanScope | undefined
    let latePlan: PendingPlan | undefined
    if (!plan && run.plan) {
      if (run.plan.done) {
        if (run.plan.value && run.plan.scope.current()) {
          plan = run.plan.value
          scope = run.plan.scope
        } else {
          run.plan.scope.abort()
        }
      } else {
        latePlan = run.plan
      }
      run.plan = undefined
    } else if (run.plan) {
      run.plan.scope.abort()
      run.plan = undefined
    }

    let prepared: PreparedPassage | undefined
    let deliveryText = original
    if (plan) {
      const activePlan = plan
      let invalidated = false
      const stopSignal = scope ? AbortSignal.any([run.abort.signal, scope.signal]) : run.abort.signal
      const preparedRun = await preparePassage(activePlan, original, stopSignal, stop => {
        run.keep = stop
        run.checkPlan = () => {
          const valid = scope ? scope.current()
            : editor().refinement?.model === activePlan.model && editor().refinement?.revision === activePlan.revision
          if (!valid) { invalidated = true; stop() }
        }
        publish({ phase: 'refining', model: activePlan.model, original })
      }, scope)
      if (!active(run)) { scope?.abort(); return }
      run.checkPlan?.()
      run.keep = undefined
      run.checkPlan = undefined
      if (invalidated) {
        scope?.abort()
      } else {
        prepared = preparedRun.prepared
        deliveryText = preparedRun.text
      }
    }

    release(false)
    const target = editor()
    if (target.disabled || target.getDraft() !== run.draft) {
      latePlan?.scope.abort()
      return review(deliveryText, prepared)
    }
    // If an auto-refined suggestion overflows maxLength while the original fits, keep the full original.
    if (prepared?.showing === 'refined' && target.maxLength !== undefined) {
      const refinedPreview = insertTranscript(run.draft, deliveryText, run.range, target.maxLength)
      if (refinedPreview.kind === 'overflow') {
        const rawPreview = insertTranscript(run.draft, original, run.range, target.maxLength)
        if (rawPreview.kind === 'inserted') {
          target.onOverflow?.(refinedPreview.over)
          prepared.scope?.abort()
          return insert(original, run.range, false)
        }
      }
    }
    insert(deliveryText, run.range, false, prepared, latePlan)
  }

  async function retry() {
    if (state.phase !== 'notice' || editor().disabled) return
    const run = current
    if (!run?.target) return start()
    const { cloud, waking } = run.target
    publish({ phase: 'transcribing', cloud, waking })
    await transcribe(run)
  }

  function review(text: string, prepared?: PreparedPassage) {
    if (prepared !== undefined && prepared !== reviewPrepared) {
      clearReview()
      reviewPrepared = prepared
    }
    const target = editor()
    const draft = target.getDraft(), range = target.getRange()
    const preview = insertTranscript(draft, text, range, target.maxLength)
    const overflow = preview.kind === 'overflow' ? preview : undefined
    const canInsert = !overflow || insertTranscript(draft, text, range, target.maxLength, { truncate: true }).kind === 'inserted'
    if (state.phase === 'review' && state.text === text && state.canInsert === canInsert
      && state.overflow?.over === overflow?.over && state.overflow?.remaining === overflow?.remaining) return
    publish({ phase: 'review', text, overflow, canInsert })
  }

  function insert(
    text: string,
    range: DraftRange,
    truncate: boolean,
    prepared?: PreparedPassage,
    latePlan?: PendingPlan,
  ) {
    const result = editor().insertText(text, { range, truncate })
    if (result.kind !== 'inserted') {
      latePlan?.scope.abort()
      return review(text, prepared)
    }
    reviewPrepared = undefined
    if (result.truncated) {
      prepared?.scope?.abort()
      latePlan?.scope.abort()
      publish({ phase: 'idle' })
      return
    }
    if (prepared) {
      history.attach(prepared, { anchor: toAnchor(result) })
    } else if (latePlan) {
      void history.acceptLatePlan(text, toAnchor(result), latePlan.promise, latePlan.scope)
    } else {
      publish({ phase: 'idle' })
    }
  }

  /** Offer to refine the editor's selection while no dictation is running. */
  function select() {
    if (state.phase !== 'idle' || current) return
    const { refinement, sessionId, workspaceId } = editor()
    const range = editor().getRange()
    history.select(range.end > range.start ? range : undefined, () => {
      if (refinement) return { plan: refinement }
      if (!runtime.refinementPlan) return
      const { scope, promise } = beginPlan(runtime.refinementPlan, sessionId, workspaceId)
      return { scope, plan: promise }
    })
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start, stop, retry, cancel, keepOriginal,
    insertPending(truncate = false) {
      if (state.phase !== 'review' || editor().disabled || !active()) return
      const prepared = reviewPrepared
      insert(state.text, editor().getRange(), truncate && !!state.overflow, prepared)
    },
    sync() {
      if (!active()) return
      if (state.phase === 'refining') current?.checkPlan?.()
      else if (state.phase === 'review') review(state.text)
      else if (state.phase === 'idle') history.sync()
    },
    select,
    apply: history.apply,
    toggleEdit: history.toggle,
    review: history.review,
    clearAction: history.clear,
  }
}

export type VoiceDictation = ReturnType<typeof createVoiceDictation>
