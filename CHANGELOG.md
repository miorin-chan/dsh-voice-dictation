# Changelog

All notable changes to `@miorin/dsh-voice-dictation` will be documented in this file.

## 0.2.2 — 2026-12-26

- Add list-based voice transcript post-processing (`utterance.ts`): always cleans cross-engine punctuation artifacts
  and parses sentences before insertion or refinement while verifying strict lexical invariance;
  supports `smartOmitPeriod` (default `false`), `sentenceSeparator` (`'inline' | 'newline'`),
`singleLine` clamping, continuous-dictation period restoration, `alignPolishedPunctuation`,
and pure `groupSpansForModel` windowing.
- Show a pointer over the compared text and close the comparison when unmarked text is clicked.
  Pointing at or pressing that text highlights the passage together with the check button.
- Label the check button "Accept" instead of "Finish comparing" in all eight locales.
- Show term and example counts separately, with per-segment maxima for consecutive automatic dictations.
- Show localized provider notices for both changed and unchanged text, including consecutive dictations.
- Preserve exact pipeline edits and per-segment step titles from `VoiceRefinement.stepTitle`.
  Use the shared word diff for results without a replayable trace.
- Remove a warning from the comparison and summary when its edit or step is undone.

## 0.2.1 — 2026-12-22

- Merge consecutive dictations into one span and place the refine button to the left of the microphone control.
- Align localized labels with formal address and host terminology across all eight locales.

## 0.2.0 — 2026-12-21

- Compare a refinement over the text field itself, with word-level marks, and switch single edits or the whole passage.
  The comparison follows the editor's own undo and redo, and replaces the details window.
- Offer refinement for text selected in the editor, without a dictation.
- **Breaking:** `DictationAction.versions` is replaced by `diff`.
  `createVoiceControls` and `createRefinementControls` take `createPortal` as their third argument,
  and `RefinementControls` requires `toggle`, `review` and `editor`.
- `connectVoice(ctx)` follows the speech service, the voice settings page and the refinement plan in one call.
- **Breaking:** `createVoiceRuntime` is replaced by `connectVoice` or `new VoiceRuntime()`.
  The aliases `clampSelectionRange`, `DraftSelectionRange`, `insertVoiceTranscript`,
  `VoiceInsertOutcome` and `RemoteResult` are removed.
  Use `clampRange`, `DraftRange`, `insertTranscript` and `SpeechRemoteResult`.
- **Breaking:** Dictation always inserts the full text.
  `maxLength`, `onOverflow`, `insertPending(truncate)` and the overflow results are removed,
  and `insertText` receives the range as its second argument.
  Editors with a length limit check it on submit.

## 0.1.0 — 2026-12-10

- Initial shared browser microphone capture, `remote.speech` runtime bridge,
  and cursor-aware draft insertion package extracted from `dsh-acp-agents` and `dsh-sideby-note`.
