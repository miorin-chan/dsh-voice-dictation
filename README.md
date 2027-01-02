# @miorin/dsh-voice-dictation

English | [中文](README.zh.md)

Shared dictation for DeepSeek Harness editors.
The core handles recording, native speech recognition, review and optional text refinement.
React controls use the consuming plugin's React and DSH primitives.
See [DESIGN.md](DESIGN.md) for the product boundaries.

## Local development

Build and link the current checkout from a sibling plugin.
Bundle this development dependency into the Client.
The new controller and React entry require this local build until release.

```sh
pnpm --dir ../../packages/draft-match install --frozen-lockfile
pnpm --dir ../../packages/dsh-voice-dictation install --frozen-lockfile
pnpm add -D @miorin/dsh-voice-dictation@link:../../packages/dsh-voice-dictation
```

Call `connectVoice(ctx)` once in the Client's `apply` and pass the result to every editor as `runtime`.
It follows the optional `remote.speech` service, the voice settings page,
the always-on speech post-processing preferences (`miorin/dictation-refine/post-process`), the refinement plan,
and the optional `miorinDraftGlossary` service, and releases them with `ctx`.
Every voice transcription runs locally
through the lexical-invariant `UtteranceSentence[]` post-processor (`postProcessTranscript` / `formatUtterance`)
before draft insertion or refinement, even in raw mode.
Editors that reject line breaks pass `singleLine: true` to clamp `sentenceSeparator: 'newline'` to `'inline'`.
Selection refinement bypasses speech post-processing and passes `selection = true` to `refine(...)`.
The microphone stays hidden until the speech service mounts.
Selection refinement and in-place review work without speech, so always render `<VoiceControls>` or `<VoiceTrigger>`.
Do not gate them on `voice.available`, which only reports whether dictation is possible.
The recorder uses the browser's default microphone.
DSH keeps its microphone choice in the native UI.
Bind controls once at module scope and pass the current UI language as `locale`.

```tsx
import * as React from 'react'
import { createPortal } from 'react-dom'
import * as UI from '@deepseek-ai/dsh-client-ui-primitives'
import { insertTranscript } from '@miorin/dsh-voice-dictation'
import { createVoiceControls } from '@miorin/dsh-voice-dictation/react'

const { useVoiceDictation, VoiceControls, VoiceTrigger, VoiceActivity } = createVoiceControls(React, UI, createPortal)
```

## ACP example

Inside the composer, reuse its current selection reader and controlled textarea writer.
Update the draft ref synchronously, then restore the caret after React commits the new text.

```tsx
const voice = useVoiceDictation({
  runtime, locale, sessionId, workspaceId, scopeKey: sessionKey, editorRef: textareaRef, disabled: locked,
  getDraft: () => draftRef.current,
  getRange: () => readTextareaSelection(textareaRef.current, draftRef.current.length),
  insertText(text, range) {
    const result = insertTranscript(draftRef.current, text, range)
    if (result.kind === 'inserted') {
      draftRef.current = result.text
      caretRef.current = result
      onDraftChange(result.text)
    }
    return result
  },
  onCancel: () => focusTextareaAt(textareaRef.current),
})
return voice.expanded ? <VoiceActivity voice={voice} /> : <VoiceTrigger voice={voice} />
```

Keep sibling controls outside the expanded row.
Use `voice.busy` to guard sending during capture and transcription.
On submit, `voice.clearAction()` forgets refinement without losing a separate pending transcript or retry audio.

## Sideby Note example

Use the existing draft writer, current selection and clipboard feedback.
Check any length limit when the note is submitted.
Dictation always inserts the full text.

```tsx
const voice = useVoiceDictation({
  runtime: voiceRuntime, locale, sessionId, workspaceId, scopeKey: JSON.stringify([workspaceId, sessionId, closing]),
  editorRef: addRef, disabled: draftLocked || isSubmitting || isRecalling || storageInUse || !destination,
  getDraft: getDraftText, getRange, insertText: insertDraftText,
  onActiveChange: onVoiceActiveChange,
  copyText: text => { void copyText(text).then(ok => report(ok ? 'copied' : 'copyFailed')) },
})
const blocksSubmitOrRecall = voice.busy || voice.state.phase === 'review'
return <VoiceControls voice={voice} />
```

Return `{ kind: 'blocked' }` if a write is unsafe.
A pending transcript goes to the selection at the moment the user inserts it.
Change `scopeKey` when the target changes.

## Optional refinement

`connectVoice` reads the plan through the Client event `miorin/dictation-refine/plan`.
Pass the actual DSH `sessionId` and `workspaceId` when known.
Omit missing identifiers. `scopeKey` identifies the local editor and stays local.
A refinement plugin answers the event with the `VoiceRefinementPlan` signature:

```ts
import type { VoiceRefinementPlan } from '@miorin/dsh-voice-dictation'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'miorin/dictation-refine/plan': VoiceRefinementPlan
  }
}
```

The controller reads the optional plan in parallel with transcription.
A missing or slow plan never holds up the transcript.
In manual mode, the original is inserted first; in automatic mode, the activity row shows a refining state
with **Keep original** (and `Escape` keeps the original) before inserting once.
The plugin handles consent, model, revision, reference material and timeouts.
`refine(text, signal, trigger)` receives `auto` once or `manual` on demand
and returns a structured `RefinementOutcome` (`polished`, `unchanged`, `timeout`, `failed`, `stale`, or `cancelled`).
A `polished` result can include `items`.
For `polished` and `unchanged`, use `termCount` and `exampleCount` to report the terms and examples sent to the model.
The controls omit zero counts. For consecutive automatic dictations, `action.countsPerSegment` is true
and each count shows the highest value for a single segment.

For `polished` and `unchanged`, the provider can supply a short localized `notice`.
The result button shows a dot and includes the notice in its tooltip and accessible label, even during review.
Custom editors can read `action.notice`.
Consecutive automatic dictations keep distinct notice lines in order.
Timeout and failure are shown distinctly and can be retried manually,
while `unchanged` and `stale` only report the outcome.
A manual refinement opens a comparison over the text field itself, with every change marked.
Click a change to switch only those words, click any other text to accept the result
and close the comparison, or switch the whole passage from the toolbar.
Pointing at or pressing that other text lights the passage together with the check button,
so the supplied `Button` must apply `color` and `background` from `style`.
The field always holds the text shown, keeps focus and returns on typing, Escape or the check button.
It needs a positioned ancestor. Selecting text in the field also offers refinement.
The selection is sent only on click.
After closing the comparison, hand-editing one place settles only the touched change.
The remaining changes stay reviewable and switchable, and switching them back preserves your edit.
Ambiguous repeated text, an oversized edit or an unlocatable passage ends the action and keeps the current draft.

When returning a `polished` result, supply `trace` to keep individual patches and intermediate wording.
Set `VoiceRefinement.stepTitle(morphismId)` to return the localized step name or the model used for this call.
The controller captures each title when it creates the comparison, falling back to the step ID.
When the trace is missing or cannot reproduce the result, the shared word diff compares both texts
and uses the plan's display name.
Continuing with a different model preserves the earlier segment's labels.

For custom integrations, a direct `refinement` takes precedence over the reader.
The build inlines Draft Match for local positioning, and exports `@miorin/dsh-voice-dictation/refinement`
and `@miorin/dsh-voice-dictation/refinement-react` so native and custom editors share one state machine,
localization and UI.
Only the transcript goes to `refine`.
`RefinementControls`, `RefinementActivityRow` and `RecordingMeter` are also available
from the factory for custom layouts.

## Without React

Use `createVoiceDictation(runtime, () => editor)` and observe `subscribe` and `getSnapshot`.
Call `start()`, `stop()`, `keepOriginal()`, `retry()`, `insertPending()` or `cancel()` as appropriate.
Call `sync()` on draft, selection and settings changes, `apply()` to activate the current refinement action,
and `cancel()` on teardown.
Call `select()` when the selection changes to offer refinement for the selected text.
`action.diff` holds the edits and any step snapshots.
Switch one with `toggleEdit(index)` or the whole passage with `toggleEdit()`.
`review(true)` starts a comparison and adds the text around the passage as `action.review`.
Browser visibility and keyboard handling belong to the React entry.

Run `pnpm run check` in this repository to build, type-check, test and compare compiled artifacts.
