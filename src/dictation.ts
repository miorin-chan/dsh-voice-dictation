import { encodeAudioBase64, RecordingError, type RecordingFailure, type VoiceRecordingHandle } from './capture.js'
import { insertTranscript, type DraftRange, type InsertResult } from './insert-draft.js'
import {
  createPassageRefinement, preparePassage, type ContinuationPoint, type DictationAction, type PassageAnchor,
  type PlanScope, type PreparedPassage, type RefinementSurface, type VoiceRefinement,
} from './refinement.js'
import type { VoiceRuntime, VoiceRefinementPlan } from './runtime.js'
import type { SpeechRequest } from './types.js'
import {
  DEFAULT_VOICE_POST_PROCESS,
  continuationJoinPrefix,
  isOmittablePeriod,
  postProcessTranscript,
  resolveOmittedTailPeriod,
  type VoicePostProcessOptions,
} from './utterance.js'

export interface DictationEditor {
  getDraft(): string
  getRange(): DraftRange
  insertText(text: string, range: DraftRange): InsertResult | { kind: 'blocked' }
  disabled?: boolean
  composing?: boolean
  sessionId?: string | undefined
  workspaceId?: string | null | undefined
  refinement?: VoiceRefinement
  postProcess?: VoicePostProcessOptions
  singleLine?: boolean
  onGlossaryError?: (message: string) => void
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
  | { phase: 'review'; text: string }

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

interface LastDictation {
  readonly draft: string
  readonly end: number
  readonly omittedTailPeriod: '。' | '.' | ''
}

/** Read editor callbacks at use time, including after permission prompts and during retries. */
export function createVoiceDictation(runtime: VoiceRuntime, editor: () => DictationEditor) {
  const listeners = new Set<() => void>()
  let state: VoiceState = { phase: 'idle' }
  let current: Capture | undefined
  let destination: Pick<DictationEditor, 'sessionId' | 'workspaceId'> | undefined
  let reviewPrepared: PreparedPassage | undefined
  let noticeDraft: string | undefined
  let lastDictation: LastDictation | undefined
  let glossaryTimer: ReturnType<typeof setTimeout> | undefined
  let glossaryActive = false
  let glossaryUnsubscribe: (() => void) | undefined
  let lastGlossaryDraft: string | undefined
  let lastGlossaryService: typeof runtime.glossary | undefined
  let lastGlossaryScope: string | undefined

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
      const preview = insertTranscript(draft, text, range)
      if (preview.kind !== 'inserted' || preview.text === draft) return { kind: 'failed' }
      const result = target.insertText(text, range)
      if (result.kind !== 'inserted') return { kind: 'failed' }
      if (lastDictation && draft === lastDictation.draft) {
        if (range.end <= lastDictation.end) {
          const tailOmitted = range.end === lastDictation.end
            ? resolveOmittedTailPeriod(
                result.inserted,
                lastDictation.omittedTailPeriod,
                Boolean(lastDictation.omittedTailPeriod),
                Boolean(lastDictation.omittedTailPeriod),
              )
            : lastDictation.omittedTailPeriod
          lastDictation = {
            draft: result.text,
            end: lastDictation.end + (result.end - range.end),
            omittedTailPeriod: tailOmitted,
          }
        } else if (range.start < lastDictation.end) {
          lastDictation = undefined
        }
      }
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
    clearTimeout(glossaryTimer)
    glossaryTimer = undefined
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
    reset()
    return false
  }

  function reset() {
    clearTimeout(glossaryTimer)
    glossaryTimer = undefined
    glossaryActive = false
    destination = undefined
    noticeDraft = undefined
    lastDictation = undefined
    clearReview()
    release()
    history.clear()
    if (state.phase !== 'idle' || state.action) publish({ phase: 'idle' })
  }

  function refreshGlossary(immediate = false) {
    clearTimeout(glossaryTimer)
    glossaryTimer = undefined
    const target = editor()
    const service = runtime.glossary
    if (!service || state.phase !== 'idle' || current || target.disabled || target.composing) {
      glossaryActive = false
      history.proactive(undefined)
      return
    }
    const text = target.getDraft()
    const scopeKey = `${target.sessionId ?? ''}\0${target.workspaceId === undefined ? '' : target.workspaceId === null ? '<null>' : target.workspaceId}`
    if (!text) {
      glossaryActive = false
      lastGlossaryDraft = text
      lastGlossaryService = service
      lastGlossaryScope = scopeKey
      history.proactive(undefined)
      return
    }
    const runScan = () => {
      glossaryTimer = undefined
      const currentTarget = editor()
      const currentService = runtime.glossary
      if (!currentService || state.phase !== 'idle' || current || currentTarget.disabled || currentTarget.composing) {
        glossaryActive = false
        history.proactive(undefined)
        return
      }
      const match = currentService.match({
        sessionId: currentTarget.sessionId,
        workspaceId: currentTarget.workspaceId,
        text: currentTarget.getDraft(),
      })
      glossaryActive = Boolean(match && match.patches.length > 0)
      history.proactive(match, currentTarget.onGlossaryError)
    }
    const changedServiceOrScope = lastGlossaryService !== service || lastGlossaryScope !== scopeKey
    lastGlossaryService = service
    lastGlossaryScope = scopeKey
    lastGlossaryDraft = text
    if (immediate || changedServiceOrScope || (glossaryActive && text.length <= 4096)) {
      runScan()
      return
    }
    glossaryTimer = setTimeout(runScan, 160)
  }

  function cancel() {
    destination = undefined
    noticeDraft = undefined
    clearReview()
    release()
    if (state.phase === 'idle') return
    const before = state
    history.sync()
    if (state === before) {
      const action = history.read()
      publish(action ? { phase: 'idle', action } : { phase: 'idle' })
    }
  }

  function keepOriginal() {
    current?.keep?.()
  }

  function notice(reason: VoiceFailure) {
    release()
    noticeDraft = editor().getDraft()
    publish({ phase: 'notice', reason })
  }

  function captureFailed(run: Capture, failure: unknown) {
    if (run !== current) return
    const reason = failure instanceof RecordingError ? failure.kind : 'unavailable'
    if (reason === 'cancelled') cancel()
    else notice(reason)
  }

  function beginPlan(readPlan: VoiceRefinementPlan, sessionId: string | undefined, workspaceId: string | null | undefined): PendingPlan {
    const controller = new AbortController()
    const ws = workspaceId ?? undefined
    const scope: PlanScope = {
      signal: controller.signal,
      abort: () => controller.abort(),
      current: () => runtime.refinementPlan === readPlan && editor().sessionId === sessionId && editor().workspaceId === workspaceId,
    }
    let raw: unknown
    try { raw = readPlan(sessionId ?? '', controller.signal, ws) }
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
    noticeDraft = undefined
    clearReview()
    history.suspend()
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
    const shouldPrewarm = !cloud && provider.preparation.phase === 'standby'
    run.target = {
      providerId: selection.providerId, language: selection.language, cloud, waking,
      maxDurationSeconds: maxDurationSeconds > 0 && Number.isFinite(maxDurationSeconds) ? maxDurationSeconds : 120,
      maxAudioBytes: maxAudioBytes > 0 && Number.isFinite(maxAudioBytes) ? maxAudioBytes : 4 * 1024 * 1024,
    }
    try {
      const recording = run.recording = runtime.createRecording()
      await recording.start(error => captureFailed(run, error))
      if (!active(run)) return
      if (shouldPrewarm) runtime.prepare(selection.providerId)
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
    const { refinement: directBefore, postProcess: directPost, sessionId, workspaceId } = editor()
    run.plan?.scope.abort()
    run.plan = !directBefore && runtime.refinementPlan ? beginPlan(runtime.refinementPlan, sessionId, workspaceId) : undefined
    const postPlan = directPost === undefined && runtime.postProcessPlan
      ? Promise.resolve().then(() => runtime.postProcessPlan!(run.abort.signal)).catch(() => undefined)
      : Promise.resolve(directPost)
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
      noticeDraft = undefined
      return publish({ phase: 'notice', reason: 'failed', cloud, code })
    }
    // Release audio bytes immediately once recognition succeeds.
    run.request = undefined
    const rawText = result.value.text
    if (!rawText.trim()) return notice('empty')

    const readPost = await postPlan
    if (!active(run)) return
    const currentEditor = editor()
    const postOpts: VoicePostProcessOptions = {
      ...DEFAULT_VOICE_POST_PROCESS,
      ...currentEditor.postProcess ?? readPost,
      singleLine: currentEditor.singleLine === true,
    }
    const isContinuation = Boolean(
      lastDictation
      && run.draft === lastDictation.draft
      && run.range.start === lastDictation.end
      && run.range.end === lastDictation.end,
    )
    const { joinPrefix, precededByInlineSentence } = isContinuation && lastDictation
      ? continuationJoinPrefix(lastDictation.omittedTailPeriod, rawText, postOpts)
      : { joinPrefix: '', precededByInlineSentence: false }
    const formatted = postProcessTranscript(rawText, { ...postOpts, precededByInlineSentence })
    const original = formatted.text
    if (!original.trim()) return notice('empty')
    const rawLastSentence = formatted.sentences.at(-1)
    const stage1HadPeriod = Boolean(rawLastSentence && isOmittablePeriod(rawLastSentence.body, rawLastSentence.terminal))

    const direct = currentEditor.refinement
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

    const tailOmitted = deliveryText === original
      ? formatted.omittedTailPeriod
      : resolveOmittedTailPeriod(deliveryText, formatted.omittedTailPeriod, stage1HadPeriod, postOpts.smartOmitPeriod === true)
    const insertedPayload = joinPrefix ? `${joinPrefix}${deliveryText}` : deliveryText

    release(false)
    const target = editor()
    if (target.disabled || target.getDraft() !== run.draft) {
      latePlan?.scope.abort()
      return review(insertedPayload, prepared)
    }
    insert(
      insertedPayload,
      run.range,
      prepared,
      latePlan,
      { draft: run.draft, start: run.range.start, end: run.range.end, ...(joinPrefix ? { joinPrefix } : {}) },
      tailOmitted,
    )
  }

  async function retry() {
    if (state.phase !== 'notice' || editor().disabled) return
    noticeDraft = undefined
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
    if (state.phase !== 'review' || state.text !== text) publish({ phase: 'review', text })
  }

  function insert(
    text: string,
    range: DraftRange,
    prepared?: PreparedPassage,
    latePlan?: PendingPlan,
    continueAt?: ContinuationPoint,
    omittedTailPeriod: '。' | '.' | '' = '',
  ) {
    const result = editor().insertText(text, range)
    if (result.kind !== 'inserted') {
      latePlan?.scope.abort()
      return review(text, prepared)
    }
    reviewPrepared = undefined
    lastDictation = { draft: result.text, end: result.end, omittedTailPeriod }
    const anchor = toAnchor(result)
    if (prepared) {
      history.attach(prepared, { anchor }, false, continueAt)
    } else if (latePlan) {
      const planText = continueAt?.joinPrefix && text.startsWith(continueAt.joinPrefix)
        ? text.slice(continueAt.joinPrefix.length) : text
      void history.acceptLatePlan(planText, anchor, latePlan.promise, latePlan.scope, continueAt)
    } else {
      history.clear()
      publish({ phase: 'idle' })
    }
  }

  /** Offer to refine the editor's selection while no dictation is running. */
  function select() {
    if (state.phase === 'notice' && !current) {
      const target = editor()
      const range = target.getRange()
      if (target.disabled || range.end <= range.start || !target.getDraft().slice(range.start, range.end).trim()) return
      cancel()
    }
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
      if (!glossaryUnsubscribe) {
        glossaryUnsubscribe = runtime.subscribe(() => {
          if (state.phase === 'idle' && !current) refreshGlossary(true)
        })
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          glossaryUnsubscribe?.()
          glossaryUnsubscribe = undefined
          clearTimeout(glossaryTimer)
          glossaryTimer = undefined
        }
      }
    },
    start, stop, retry, cancel, keepOriginal,
    insertPending() {
      if (state.phase !== 'review' || editor().disabled || !active()) return
      insert(state.text, editor().getRange(), reviewPrepared)
    },
    sync() {
      if (!active()) return
      if (lastDictation && editor().getDraft() !== lastDictation.draft) lastDictation = undefined
      if (state.phase === 'refining') current?.checkPlan?.()
      else if (state.phase === 'notice' && !current && noticeDraft !== undefined && editor().getDraft() !== noticeDraft) cancel()
      else if (state.phase === 'idle') {
        history.sync()
        const target = editor()
        const scopeKey = `${target.sessionId ?? ''}\0${target.workspaceId === undefined ? '' : target.workspaceId === null ? '<null>' : target.workspaceId}`
        if (runtime.glossary !== lastGlossaryService || scopeKey !== lastGlossaryScope
          || target.getDraft() !== lastGlossaryDraft || target.disabled || target.composing) {
          refreshGlossary(false)
        }
      }
    },
    select,
    apply: history.apply,
    applyGlossary: history.applyGlossary,
    toggleEdit: history.toggle,
    review: history.review,
    clearAction: history.clear,
  }
}

export type VoiceDictation = ReturnType<typeof createVoiceDictation>
