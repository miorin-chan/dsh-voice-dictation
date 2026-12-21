# Changelog

All notable changes to `@miorin/dsh-voice-dictation` will be documented in this file.

## Unreleased

- Show a refinement as one passage with word-level marks, and switch single edits between both wordings.
  Marks follow the editor's own undo and redo.
- Offer refinement for text selected in the editor, without a dictation.
- **Breaking:** `DictationAction.versions` is replaced by `diff`, and `RefinementControls` requires `toggle`.

## 0.1.0 — 2026-12-10

- Initial shared browser microphone capture, `remote.speech` runtime bridge,
  and cursor-aware draft insertion package extracted from `dsh-acp-agents` and `dsh-sideby-note`.
