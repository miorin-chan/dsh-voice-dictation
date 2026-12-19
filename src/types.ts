/**
 * Minimal client-side contracts for DSH's optional `remote.speech` service.
 *
 * Kept self-contained so plugins consume mounted speech services dynamically
 * without depending on experimental `@deepseek-ai/*` packages.
 */

export interface SpeechProviderView {
  readonly id: string
  readonly name: string
  readonly location: 'host-local' | 'cloud'
  readonly languages: readonly string[]
  readonly preparation: { readonly phase: string }
}

export interface SpeechSelection {
  readonly providerId: string
  readonly language: string
}

export interface SpeechCatalog {
  readonly providers: readonly SpeechProviderView[]
  readonly selection: SpeechSelection
  readonly maxAudioBytes: number
  readonly maxDurationSeconds: number
}

export interface SpeechTranscript {
  readonly text: string
  readonly audioSeconds: number
  readonly inferenceSeconds: number
  readonly dictationRetry?: string
  readonly dictationOriginal?: string
  readonly dictationAdvisories?: readonly { before: string; after: string }[]
}

export interface SpeechRequest {
  readonly audioBase64: string
  readonly providerId?: string
  readonly language?: string
}

export type SpeechRemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code?: string; readonly message: string } }

/** Alias preserved for consumers migrating from `RemoteResult`. */
export type RemoteResult<T> = SpeechRemoteResult<T>

export interface SpeechRemote {
  catalog(): Promise<SpeechRemoteResult<SpeechCatalog>>
  transcribe(request: SpeechRequest, signal?: AbortSignal): Promise<SpeechRemoteResult<SpeechTranscript>>
}
