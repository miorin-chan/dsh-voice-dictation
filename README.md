# @miorin/dsh-voice-dictation

English | [中文](README.zh.md)

Shared browser microphone capture, `remote.speech` runtime bridge, and cursor-aware draft insertion
for DeepSeek Harness plugins.

See [DESIGN.md](DESIGN.md) for scope, build-time inlining rules, and invariants.

## Installation

Add this package to `devDependencies` so esbuild inlines it into your plugin's `client.js` bundle
with zero runtime dependencies.

```sh
pnpm add -D @miorin/dsh-voice-dictation
```

## Exports

- `Recording`, `RecordingError`, `encodeWave`, `encodeAudioBase64`: browser microphone capture
  with 16 kHz mono PCM16 WAV and base64 encoding.
- `VoiceRuntime`, `createVoiceRuntime`: `useSyncExternalStore`-compatible bridge over optional `remote.speech`
  and settings navigation callbacks.
- `clampRange`, `clampSelectionRange`, `insertTranscript`, `insertVoiceTranscript`:
  pure CJK/Latin boundary-spacing draft insertion with optional length limits and truncation.
- `SpeechRemote`, `SpeechCatalog`, `SpeechTranscript`, `SpeechRequest`, `SpeechRemoteResult` (`RemoteResult`),
  `SpeechProviderView`, `SpeechSelection`.
