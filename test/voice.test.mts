import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  Recording,
  RecordingError,
  VoiceRuntime,
  clampRange,
  clampSelectionRange,
  createVoiceRuntime,
  encodeAudioBase64,
  encodeWave,
  insertTranscript,
  insertVoiceTranscript,
  type SpeechRemote,
} from '../dist/index.js'

test('encodeWave writes canonical 16 kHz mono PCM16 RIFF/WAVE bytes and encodeAudioBase64 round-trips', () => {
  const wave = encodeWave(new Float32Array([-1.5, -1, 0, 0.5, 1.5]))
  assert.equal(wave.byteLength, 44 + 10)
  const view = new DataView(wave.buffer, wave.byteOffset, wave.byteLength)
  assert.equal(new TextDecoder().decode(wave.subarray(0, 4)), 'RIFF')
  assert.equal(new TextDecoder().decode(wave.subarray(8, 12)), 'WAVE')
  assert.equal(view.getUint32(24, true), 16000)
  assert.equal(view.getUint16(22, true), 1)
  assert.equal(view.getUint16(34, true), 16)
  assert.equal(view.getInt16(44, true), -32768)
  assert.equal(view.getInt16(46, true), -32768)
  assert.equal(view.getInt16(48, true), 0)
  assert.equal(view.getInt16(50, true), 16384)
  assert.equal(view.getInt16(52, true), 32767)

  const b64 = encodeAudioBase64(wave)
  assert.deepEqual(new Uint8Array(Buffer.from(b64, 'base64')), wave)
})

test('VoiceRuntime tracks speech attachment, settings opener, and unavailable fallbacks', async () => {
  const runtime = createVoiceRuntime()
  let notifications = 0
  const unsubscribe = runtime.subscribe(() => { notifications += 1 })

  assert.deepEqual(runtime.getSnapshot(), { available: false, canOpenSettings: false })
  assert.equal((await runtime.catalog()).ok, false)
  assert.equal((await runtime.transcribe({ audioBase64: 'AA==' })).ok, false)
  assert.ok(runtime.createRecording() instanceof Recording)

  const speech: SpeechRemote = {
    async catalog() {
      return {
        ok: true,
        value: {
          providers: [],
          selection: { providerId: 'local', language: 'auto' },
          maxAudioBytes: 1024,
          maxDurationSeconds: 60,
        },
      }
    },
    async transcribe() {
      return { ok: true, value: { text: 'hello', audioSeconds: 1, inferenceSeconds: 0.2 } }
    },
  }

  runtime.attach(speech)
  assert.deepEqual(runtime.getSnapshot(), { available: true, canOpenSettings: false })
  assert.equal(notifications, 1)
  assert.equal((await runtime.catalog()).ok, true)
  assert.equal((await runtime.transcribe({ audioBase64: 'AA==' })).ok, true)

  let opened = 0
  const open = (): void => { opened += 1 }
  runtime.setOpenSettings(open)
  assert.deepEqual(runtime.getSnapshot(), { available: true, canOpenSettings: true })
  runtime.openSettings()
  assert.equal(opened, 1)

  runtime.clearOpenSettings(() => {})
  assert.equal(runtime.getSnapshot().canOpenSettings, true)
  runtime.clearOpenSettings(open)
  assert.equal(runtime.getSnapshot().canOpenSettings, false)

  runtime.detach({ ...speech })
  assert.equal(runtime.getSnapshot().available, true)
  runtime.detach(speech)
  assert.equal(runtime.getSnapshot().available, false)
  unsubscribe()

  const direct = new VoiceRuntime()
  assert.equal(direct.getSnapshot().available, false)
})

test('insertTranscript and insertVoiceTranscript handle CJK, Latin, punctuation, overflow, and truncation', () => {
  assert.deepEqual(clampRange({ start: 10, end: 2 }, 5), { start: 2, end: 5 })
  assert.deepEqual(clampSelectionRange({ start: -3, end: Number.NaN }, 5), { start: 0, end: 0 })

  assert.deepEqual(insertTranscript('hello', '   ', { start: 5, end: 5 }, 100), { kind: 'empty' })
  assert.deepEqual(insertVoiceTranscript('hello', 'world', { start: 5, end: 5 }), {
    kind: 'inserted',
    text: 'hello world',
    inserted: ' world',
    caret: 11,
  })
  assert.deepEqual(insertVoiceTranscript('你好', '世界', { start: 2, end: 2 }), {
    kind: 'inserted',
    text: '你好世界',
    inserted: '世界',
    caret: 4,
  })
  assert.deepEqual(insertVoiceTranscript('hello', 'world', { start: 5, end: 5 }), {
    kind: 'inserted',
    text: 'hello world',
    inserted: ' world',
    caret: 11,
  })
  assert.deepEqual(insertVoiceTranscript('hello,', 'world', { start: 5, end: 5 }), {
    kind: 'inserted',
    text: 'hello world,',
    inserted: ' world',
    caret: 11,
  })

  const overflow = insertTranscript('abc', 'defgh', { start: 3, end: 3 }, 6)
  assert.deepEqual(overflow, { kind: 'overflow', remaining: 3, over: 3 })

  const truncated = insertTranscript('abc', 'defgh', { start: 3, end: 3 }, 6, { truncate: true })
  assert.deepEqual(truncated, {
    kind: 'inserted',
    text: 'abc de',
    inserted: ' de',
    start: 3,
    end: 6,
    truncated: 3,
  })

  const err = new RecordingError('permission')
  assert.equal(err.kind, 'permission')
  assert.equal(err.name, 'RecordingError')
})

import { refinementMessages, voiceMessages } from '../dist/react.js'

test('all eight DSH locales define complete voice and refinement labels', () => {
  const keys = Object.keys(voiceMessages('en')).sort()
  const refKeys = Object.keys(refinementMessages('en')).sort()
  for (const locale of ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru']) {
    assert.deepEqual(Object.keys(voiceMessages(locale)).sort(), keys, locale)
    assert.deepEqual(Object.keys(refinementMessages(locale)).sort(), refKeys, locale)
  }
})

test('compiled entries stay self-contained and only React UI declarations use React types', async () => {
  const dir = new URL('../dist/', import.meta.url)
  for (const name of await readdir(dir)) {
    const source = await readFile(new URL(name, dir), 'utf8')
    assert.doesNotMatch(source, /(?:from |import\()["'](?:@deepseek-ai\/|@miorin\/|node:)/, name)
    if (name !== 'react.d.ts' && name !== 'refinement-react.d.ts') {
      assert.doesNotMatch(source, /["']react(?:\/[^"']+)?["']/, name)
    }
  }
})
