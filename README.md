# @miorin/dsh-voice-dictation

English | [中文](README.zh.md)

Shared dictation for DeepSeek Harness plugins, with microphone capture, cursor-aware insertion
and optional refinement of the latest dictated passage.

See [DESIGN.md](DESIGN.md) for scope, build-time inlining rules, and invariants.

## Installation

Add this package to `devDependencies` so esbuild inlines it into your plugin's `client.js` bundle
with zero runtime dependencies.

The refinement controller requires the local build until the next release.
From a sibling plugin in this workspace, build and link the package with these commands.

```sh
pnpm --dir ../../packages/dsh-voice-dictation install --frozen-lockfile
pnpm add -D @miorin/dsh-voice-dictation@link:../../packages/dsh-voice-dictation
```

## Dictation and refinement

Create one controller per editor.
Keep the editor callbacks current and return the insertion result after writing.
This example uses an editable text field.
A controlled editor can persist the same result in its own state.

```ts
import { createVoiceDictation, insertTranscript } from '@miorin/dsh-voice-dictation'

const voice = createVoiceDictation({
  getDraft: () => field.value,
  insertText(text, { range, truncate }) {
    const selection = range ?? { start: field.selectionStart, end: field.selectionEnd }
    const result = insertTranscript(field.value, text, selection, Infinity, { truncate })
    if (result.kind === 'inserted') {
      field.value = result.text
      field.setSelectionRange(result.end, result.end)
    }
    return result
  },
})

// After recording, use the draft and selection captured at the start of recording.
const result = await voice.transcribe(runtime, request, signal)
if (result.ok && field.value === initialDraft) voice.insert(result.value.text, { range })
```

If the draft changed, offer explicit insertion at the new selection.
Call `insert` only once accepted.
For bounded editors, pass the same limit to `maxLength` and `insertTranscript` and report `onOverflow(over)`.
Truncated text never acquires a refinement action.

Subscribe with `useSyncExternalStore(voice.subscribe, voice.getSnapshot)` or an equivalent listener.
Show the returned action next to the microphone and call `voice.apply()` for refinement, retry, undo or redo.
Show progress for `busy` and display the `items` of a standalone `warning` for comparison.
Call `voice.sync()` on draft changes and `voice.clear()` on submit, editor disposal, session change or new recording.
Cancel in-flight recording and transcription with the caller's abort signal.

Dictation refine controls model selection and consent.
Qwen supports automatic processing. Other explicit engines can offer manual refinement.
Only the exact transcript and ticket go to the retry endpoint.
History stays in the editor and switching versions makes no model calls.

## Lower-level exports

- `Recording`, `RecordingError`, `encodeWave`, `encodeAudioBase64`: browser microphone capture
  with 16 kHz mono PCM16 WAV and base64 encoding.
- `VoiceRuntime`, `createVoiceRuntime`: `useSyncExternalStore`-compatible bridge over optional `remote.speech`
  and settings navigation callbacks.
- `clampRange`, `clampSelectionRange`, `insertTranscript`, `insertVoiceTranscript`:
  pure CJK/Latin boundary-spacing draft insertion with optional length limits and truncation.
- `SpeechRemote`, `SpeechCatalog`, `SpeechTranscript`, `SpeechRequest`, `SpeechRemoteResult` (`RemoteResult`),
  `SpeechProviderView`, `SpeechSelection`.
