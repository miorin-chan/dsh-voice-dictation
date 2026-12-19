export { createVoiceDictation, type DictationAction, type DictationEditor } from './dictation.js'
export { createRefinementStore, trackTranscription, type RetryRequest } from './refinement.js'
export {
  Recording,
  RecordingError,
  encodeAudioBase64,
  encodeWave,
  type RecordingFailure,
  type VoiceRecordingHandle,
} from './capture.js'
export {
  clampRange,
  clampSelectionRange,
  insertTranscript,
  insertVoiceTranscript,
  type DraftRange,
  type DraftSelectionRange,
  type InsertResult,
  type VoiceInsertOutcome,
} from './insert-draft.js'
export {
  VoiceRuntime,
  createVoiceRuntime,
  type VoiceRuntimeSnapshot,
} from './runtime.js'
export type {
  RemoteResult,
  SpeechCatalog,
  SpeechProviderView,
  SpeechRemote,
  SpeechRemoteResult,
  SpeechRequest,
  SpeechSelection,
  SpeechTranscript,
} from './types.js'
