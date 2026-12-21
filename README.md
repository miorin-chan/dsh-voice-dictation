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

Keep the plugin's `createVoiceRuntime()` bridge.
Attach and detach the optional `remote.speech` service with `runtime.attach(speech)` and `runtime.detach(speech)`.
Pair `setOpenSettings(open)` with `clearOpenSettings(open)`.
The recorder uses the browser's default microphone.
DSH 0.3.0-rc.4 keeps its microphone choice in the native UI.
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
  insertText(text, { range }) {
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

Use the existing bounded writer, current selection and clipboard feedback.
Keep `maxLength` equal to the writer's limit.

```tsx
const voice = useVoiceDictation({
  runtime: voiceRuntime, locale, sessionId, workspaceId, scopeKey: JSON.stringify([workspaceId, sessionId, closing]),
  editorRef: addRef, disabled: draftLocked || isSubmitting || isRecalling || storageInUse || !destination,
  getDraft: getDraftText, getRange, insertText: insertDraftText, maxLength: MAX_TEXT,
  onActiveChange: onVoiceActiveChange,
  copyText: text => { void copyText(text).then(ok => report(ok ? 'copied' : 'copyFailed')) },
  onOverflow: over => report('refinementOverflow', { count: String(over) }),
})
const blocksSubmitOrRecall = voice.busy || voice.state.phase === 'review'
return <VoiceControls voice={voice} />
```

Return `{ kind: 'blocked' }` if a write is unsafe.
The hook observes textarea selection changes during review.
For selection changes outside DOM `select` events, call `voice.sync()`.
Change `scopeKey` when the target changes.

## Optional refinement

Use `remote.speech` directly for recognition. Register the optional plan reader once in the Client.
Pass the actual DSH `sessionId` and `workspaceId` when known.
Omit missing identifiers. `scopeKey` identifies the local editor and stays local.

```ts
import type { VoiceRefinement, VoiceRefinementPlan } from '@miorin/dsh-voice-dictation'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'miorin/dictation-refine/plan'(sessionId: string, signal: AbortSignal, workspaceId?: string): Promise<VoiceRefinement | undefined>
  }
}

const readPlan: VoiceRefinementPlan = (sessionId, signal, workspaceId) =>
  ctx.serial('miorin/dictation-refine/plan', sessionId, signal, workspaceId)
ctx.effect(() => {
  runtime.setRefinementPlan(readPlan)
  return () => runtime.clearRefinementPlan(readPlan)
})
```

The controller reads the optional plan in parallel with transcription.
A missing or slow plan never holds up the transcript.
In manual mode, the original is inserted first; in automatic mode, the activity row shows a refining state
with **Keep original** (and `Escape` keeps the original) before inserting once.
The plugin handles consent, model, revision, term references and timeouts.
`refine(text, signal, trigger)` receives `auto` once or `manual` on demand
and returns a structured `RefinementOutcome` (`polished`, `unchanged`, `timeout`,
`failed`, `stale`, or `cancelled`) with optional `items` and `termCount`.
Timeout and failure are shown distinctly and can be retried manually,
while `unchanged` and `stale` only report the outcome.
A manual refinement opens a comparison over the text field itself, with every change marked.
Click a change to switch only those words, or switch the whole passage from the toolbar.
The field always holds the text shown, keeps focus and returns on typing, Escape or the check button.
It needs a positioned ancestor. Selecting text in the field also offers refinement.
The selection is sent only on click.
For custom integrations, a direct `refinement` takes precedence over the reader.
The build inlines Draft Match for local positioning, and exports `@miorin/dsh-voice-dictation/refinement`
and `@miorin/dsh-voice-dictation/refinement-react` so native and custom editors share one state machine,
localization and UI.
Only the transcript goes to `refine`.
`RefinementControls`, `RefinementActivityRow` and `RecordingMeter` are also available
from the factory for custom layouts.

## Without React

Use `createVoiceDictation(runtime, () => editor)` and observe `subscribe` and `getSnapshot`.
Call `start()`, `stop()`, `keepOriginal()`, `retry()`, `insertPending(truncate)` or `cancel()` as appropriate.
Call `sync()` on draft, selection and settings changes, `apply()` to activate the current refinement action,
and `cancel()` on teardown.
Call `select()` when the selection changes to offer refinement for the selected text.
`action.diff` holds the word-level edits.
Switch one with `toggleEdit(index)` or the whole passage with `toggleEdit()`.
`review(true)` starts a comparison and adds the text around the passage as `action.review`.
Browser visibility and keyboard handling belong to the React entry.

Run `npm run check` in this repository to build, type-check, test and compare compiled artifacts.
