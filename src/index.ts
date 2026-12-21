export { createVoiceDictation, type DictationEditor, type VoiceDictation, type VoiceState, type VoiceFailure } from './dictation.js'
export {
  createPassageRefinement,
  isVisibleEdit,
  passageText,
  preparePassage,
  reanchorPassage,
  runRefinement,
  type ContinuationPoint,
  type DictationAction,
  type DictationDifference,
  type DraftSnapshot,
  type LocatedRange,
  type PassageAnchor,
  type PassageDiff,
  type PassageRefinement,
  type PassageSegment,
  type PendingAnchor,
  type PlanRequest,
  type PlanScope,
  type PreparedPassage,
  type RefinementActionKind,
  type RefinementOutcome,
  type RefinementSurface,
  type ReplaceOutcome,
  type TextRange,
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
  insertTranscript,
  type DraftRange,
  type InsertResult,
} from './insert-draft.js'
export {
  VoiceRuntime,
  connectVoice,
  type VoiceContext,
  type VoiceRefinementPlan,
  type VoiceRuntimeSnapshot,
} from './runtime.js'
export type {
  SpeechCatalog,
  SpeechProviderView,
  SpeechRemote,
  SpeechRemoteResult,
  SpeechRequest,
  SpeechSelection,
  SpeechTranscript,
} from './types.js'
