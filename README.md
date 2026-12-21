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
pnpm --dir ../../packages/dsh-voice-dictation install --frozen-lockfile
pnpm add -D @miorin/dsh-voice-dictation@link:../../packages/dsh-voice-dictation
```

Keep the plugin's `createVoiceRuntime()` bridge.
Attach and detach the optional `remote.speech` service with `runtime.attach(speech)` and `runtime.detach(speech)`.
Pair `setOpenSettings(open)` with `clearOpenSettings(open)`.
Bind controls once at module scope and pass the current UI language as `locale`.

```tsx
import * as React from 'react'
import * as UI from '@deepseek-ai/dsh-client-ui-primitives'
import { insertTranscript } from '@miorin/dsh-voice-dictation'
import { createVoiceControls } from '@miorin/dsh-voice-dictation/react'

const { useVoiceDictation, VoiceControls, VoiceTrigger, VoiceActivity } = createVoiceControls(React, UI)
```

## ACP example

Inside the composer, reuse its current selection reader and controlled textarea writer.
Update the draft ref synchronously, then restore the caret after React commits the new text.

```tsx
const voice = useVoiceDictation({
  runtime, locale, scopeKey: sessionKey, editorRef: textareaRef, disabled: locked,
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
  runtime: voiceRuntime, locale, scopeKey: JSON.stringify([workspaceId, sessionId, closing]),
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

Omit `refinement` for plain dictation. Otherwise supply the model label and a text-only callback.
The adapter owns consent, session context, timeout and transport.
Reject failures so the original stays retryable.

```ts
import type { VoiceRefinement } from '@miorin/dsh-voice-dictation'

const refinement: VoiceRefinement = {
  model: displayName, automatic, revision,
  refine: (text, signal, trigger) => polish({ text, trigger, revision, sessionId }, signal),
}
```

`trigger` is `auto` only for the initial automatic request.
A click always sends `manual`. Resolve with `{ text, items?: [{ before, after }, …] }`.
Undo and redo use local history.
`RefinementButton` and `RecordingMeter` are also available from the factory for custom layouts.

## Without React

Use `createVoiceDictation(runtime, () => editor)` and observe `subscribe` and `getSnapshot`.
Call `start()`, `stop()`, `retry()`, `insertPending(truncate)` or `cancel()` as appropriate.
Call `sync()` on draft, selection and settings changes, `apply()` to activate the current refinement action,
and `cancel()` on teardown.
Browser visibility and keyboard handling belong to the React entry.

Run `npm run check` in this repository to build, type-check, test and compare compiled artifacts.
