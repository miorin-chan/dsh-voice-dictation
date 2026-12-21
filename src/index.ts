export { createVoiceDictation, type DictationEditor, type VoiceDictation, type VoiceState, type VoiceFailure } from './dictation.js'
export {
  createPassageRefinement,
  preparePassage,
  reanchorPassage,
  runRefinement,
  type DictationAction,
  type DictationDifference,
  type DraftSnapshot,
  type LocatedRange,
  type PassageAnchor,
  type PassageRefinement,
  type PendingAnchor,
  type PlanScope,
  type PreparedPassage,
  type RefinementActionKind,
  type RefinementOutcome,
  type RefinementSurface,
  type ReplaceOutcome,
  type VoiceRefinement,
} from './refinement.js'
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
  type VoiceRefinementPlan,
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
