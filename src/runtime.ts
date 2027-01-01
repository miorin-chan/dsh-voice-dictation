/**
 * Reactive bridge between Cordis's optional `remote.speech` / `pluginNavigation`
 * services and browser voice dictation controls.
 */

import { Recording, type VoiceRecordingHandle } from './capture.js'
import type { VoiceRefinement } from './refinement.js'
import type { VoicePostProcessOptions } from './utterance.js'
import type {
  SpeechCatalog,
  SpeechRemote,
  SpeechRemoteResult,
  SpeechRequest,
  SpeechTranscript,
} from './types.js'

function unavailableResult<T>(): SpeechRemoteResult<T> {
  return { ok: false, error: { code: 'unavailable', message: 'Voice input is unavailable' } }
}

export interface VoiceRuntimeSnapshot {
  readonly available: boolean
  readonly canOpenSettings: boolean
}

const DISABLED_SNAPSHOT: VoiceRuntimeSnapshot = { available: false, canOpenSettings: false }

/** Optional Cordis plan reader. The signal outlives transcription and covers manual actions. */
export type VoiceRefinementPlan = (
  sessionId: string, signal: AbortSignal, workspaceId?: string,
) => Promise<VoiceRefinement | undefined>

/** Optional Cordis post-processing preferences reader (always active, even in raw mode). */
export type VoicePostProcessPlan = (
  signal: AbortSignal,
) => Promise<VoicePostProcessOptions | undefined> | VoicePostProcessOptions | undefined

export interface GlossaryCandidatePatch {
  readonly start: number
  readonly end: number
  readonly to: string
  readonly preselect: boolean
  readonly source: string
  readonly muteKey?: string
}

export interface GlossaryDraftMatch {
  readonly version: string
  readonly label?: string
  readonly errorNotice?: string
  readonly patches: readonly GlossaryCandidatePatch[]
  readonly sourceTitle?: (source: string) => string
  readonly verify?: (signal: AbortSignal) => Promise<boolean>
}

export interface VoiceGlossaryService {
  subscribe(listener: () => void): () => void
  match(input: {
    readonly sessionId?: string
    readonly workspaceId?: string | null
    readonly text: string
    readonly protectedRanges?: readonly { readonly start: number; readonly end: number }[]
  }): GlossaryDraftMatch | undefined
}

export class VoiceRuntime {
  private speech: SpeechRemote | null = null
  private openSettingsFn: (() => void) | undefined
  private readPlan?: VoiceRefinementPlan
  private readPostProcess?: VoicePostProcessPlan
  private glossaryService: VoiceGlossaryService | null = null
  private unsubscribeGlossary: (() => void) | undefined
  private readonly recordingFactory: () => VoiceRecordingHandle
  private snapshot: VoiceRuntimeSnapshot = DISABLED_SNAPSHOT
  private readonly listeners = new Set<() => void>()

  constructor(createRecording: () => VoiceRecordingHandle = () => new Recording()) {
    this.recordingFactory = createRecording
  }

  attach(speech: SpeechRemote): void {
    this.speech = speech
    this.recompute()
  }

  detach(speech: SpeechRemote): void {
    if (this.speech !== speech) return
    this.speech = null
    this.recompute()
  }

  setOpenSettings(fn: (() => void) | undefined): void {
    if (this.openSettingsFn === fn) return
    this.openSettingsFn = fn
    this.recompute()
  }

  clearOpenSettings(fn: () => void): void {
    if (this.openSettingsFn !== fn) return
    this.openSettingsFn = undefined
    this.recompute()
  }

  openSettings(): void {
    this.openSettingsFn?.()
  }

  setRefinementPlan(readPlan: VoiceRefinementPlan): void {
    this.readPlan = readPlan
  }

  clearRefinementPlan(readPlan: VoiceRefinementPlan): void {
    if (this.readPlan === readPlan) this.readPlan = undefined
  }

  get refinementPlan(): VoiceRefinementPlan | undefined {
    return this.readPlan
  }

  setPostProcessPlan(readPostProcess: VoicePostProcessPlan): void {
    this.readPostProcess = readPostProcess
  }

  clearPostProcessPlan(readPostProcess: VoicePostProcessPlan): void {
    if (this.readPostProcess === readPostProcess) this.readPostProcess = undefined
  }

  get postProcessPlan(): VoicePostProcessPlan | undefined {
    return this.readPostProcess
  }

  attachGlossary(service: VoiceGlossaryService): void {
    if (this.glossaryService === service) return
    this.unsubscribeGlossary?.()
    this.glossaryService = service
    this.unsubscribeGlossary = service.subscribe(() => this.notify())
    this.notify()
  }

  detachGlossary(service: VoiceGlossaryService): void {
    if (this.glossaryService !== service) return
    this.unsubscribeGlossary?.()
    this.unsubscribeGlossary = undefined
    this.glossaryService = null
    this.notify()
  }

  get glossary(): VoiceGlossaryService | undefined {
    return this.glossaryService ?? undefined
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): VoiceRuntimeSnapshot => this.snapshot

  async catalog(): Promise<SpeechRemoteResult<SpeechCatalog>> {
    if (this.speech === null) return Promise.resolve(unavailableResult())
    return this.speech.catalog()
  }

  async transcribe(request: SpeechRequest, signal?: AbortSignal): Promise<SpeechRemoteResult<SpeechTranscript>> {
    if (this.speech === null) return Promise.resolve(unavailableResult())
    return this.speech.transcribe(request, signal)
  }

  prepare(providerId: string): void {
    if (typeof this.speech?.prepare !== 'function') return
    try {
      void this.speech.prepare(providerId).catch(() => {})
    } catch { /* best-effort prewarm */ }
  }

  createRecording(): VoiceRecordingHandle {
    return this.recordingFactory()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  private recompute(): void {
    const available = this.speech !== null
    const canOpenSettings = this.openSettingsFn !== undefined
    if (this.snapshot.available === available && this.snapshot.canOpenSettings === canOpenSettings) return
    this.snapshot = { available, canOpenSettings }
    this.notify()
  }
}

/** The parts of a Cordis Context used here. A local type keeps `@deepseek-ai/*` out of this package. */
export interface VoiceContext {
  get(name: string): any
  serial(name: string, ...args: unknown[]): Promise<any>
  inject(names: string[], mount: (scope: VoiceContext) => void): unknown
  effect(run: () => () => void, label?: string): unknown
}

function isSpeechRemote(service: any): service is SpeechRemote {
  return typeof service?.catalog === 'function' && typeof service.transcribe === 'function'
}

/** Create a runtime that follows DSH's optional voice services until `ctx` is disposed. */
export function connectVoice(ctx: VoiceContext): VoiceRuntime {
  const runtime = new VoiceRuntime()
  ctx.effect(() => {
    const readPlan: VoiceRefinementPlan = (sessionId, signal, workspaceId) =>
      ctx.serial('miorin/dictation-refine/plan', sessionId, signal, workspaceId)
    runtime.setRefinementPlan(readPlan)
    return () => runtime.clearRefinementPlan(readPlan)
  }, 'voice dictation: refinement plan')
  ctx.effect(() => {
    const readPostProcess: VoicePostProcessPlan = signal =>
      ctx.serial('miorin/dictation-refine/post-process', signal)
    runtime.setPostProcessPlan(readPostProcess)
    return () => runtime.clearPostProcessPlan(readPostProcess)
  }, 'voice dictation: post-process plan')
  ctx.inject(['remote.speech'], scope => {
    // Cordis throws on `scope.remote` because only the leaf service is injected.
    const speech = [scope.get('remote.speech'), scope.get('remote')?.speech].find(isSpeechRemote)
    if (!speech) return
    runtime.attach(speech)
    scope.effect(() => () => runtime.detach(speech), 'voice dictation: speech service')
  })
  ctx.inject(['pluginNavigation'], scope => {
    const navigation = scope.get('pluginNavigation')
    if (typeof navigation?.openBundle !== 'function') return
    const open = () => { navigation.openBundle('@deepseek-ai/dsh-experimental-voice-input-bundle') }
    runtime.setOpenSettings(open)
    scope.effect(() => () => runtime.clearOpenSettings(open), 'voice dictation: settings page')
  })
  ctx.inject(['miorinDraftGlossary'], scope => {
    const glossary = scope.get('miorinDraftGlossary')
    if (typeof glossary?.subscribe !== 'function' || typeof glossary?.match !== 'function') return
    runtime.attachGlossary(glossary)
    scope.effect(() => () => runtime.detachGlossary(glossary), 'voice dictation: draft glossary')
  })
  return runtime
}
