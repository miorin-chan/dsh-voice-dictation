/// <reference lib="es2024.promise" />
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createVoiceDictation, createVoiceRuntime, insertTranscript, RecordingError,
  type DictationEditor, type SpeechRemote, type SpeechRequest, type SpeechTranscript, type VoiceRefinement,
} from '../dist/index.js'

const original = '先别提交，等我确认'
const success = (text = original) => ({ ok: true as const, value: { text, audioSeconds: 1, inferenceSeconds: 0.1 } })

function fixture() {
  let draft = '前X后', range = { start: 1, end: 2 }
  let disposed = 0, stopped = 0
  const recording = {
    async start(_interrupt?: (error: RecordingError) => void) {},
    async stop(seconds: number) { stopped++; assert.equal(seconds, 2); return Uint8Array.of(1) },
    amplitude: () => 0, async dispose() { disposed++ },
  }
  const runtime = createVoiceRuntime(() => recording)
  const provider = { id: 'selected', name: 'test', languages: ['zh'], location: 'cloud' as const, preparation: { phase: 'ready' } }
  const selection = { providerId: provider.id, language: 'zh' }
  const catalog = { providers: [provider], selection, maxDurationSeconds: 2, maxAudioBytes: 1 }
  const speech: SpeechRemote = { async catalog() { return { ok: true, value: catalog } }, async transcribe() { return success() } }
  runtime.attach(speech)
  const editor: DictationEditor = {
    getDraft: () => draft, getRange: () => range,
    insertText(text, options) {
      const result = insertTranscript(draft, text, options.range, editor.maxLength, options)
      if (result.kind === 'inserted') draft = result.text
      return result
    },
  }
  const voice = createVoiceDictation(runtime, () => editor)
  return {
    voice, editor, speech, runtime, catalog, provider, recording,
    disposed: () => disposed, stopped: () => stopped,
    edit(text: string, selection = range) { draft = text; range = selection; voice.sync() },
  }
}

test('automatic stop and a double click only send once, retry uses the recorded selection and destination', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { voice, catalog, speech, editor, disposed, stopped } = fixture()
  const requests: SpeechRequest[] = []
  const failed = Promise.withResolvers<void>()
  voice.subscribe(() => { if (voice.getSnapshot().phase === 'notice') failed.resolve() })
  speech.transcribe = async request => {
    requests.push(request)
    if (requests.length === 1) throw new Error('offline')
    return success()
  }
  await Promise.all([voice.start(), voice.start()])
  assert.equal(voice.getSnapshot().phase, 'recording')
  catalog.selection.providerId = 'another'
  t.mock.timers.tick(2000)
  await voice.stop()
  await failed.promise
  assert.equal(stopped(), 1)
  assert.equal(disposed(), 1)
  assert.equal(requests.length, 1)
  assert.equal(editor.getDraft(), '前X后')
  await Promise.all([voice.retry(), voice.retry()])
  assert.deepEqual(requests, Array(2).fill({ providerId: 'selected', language: 'zh', audioBase64: 'AQ==' }))
  assert.equal(editor.getDraft(), `前${original}后`)
  assert.equal(voice.getSnapshot().phase, 'idle')
})

test('cancellation, device interruption and detach invalidate permission grants and late recognition', async () => {
  const { voice, recording, runtime, speech, editor } = fixture()
  const permission = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<void>()
  recording.start = () => { requested.resolve(); return permission.promise }
  const start = voice.start()
  await requested.promise
  voice.cancel()
  permission.resolve()
  await start
  assert.equal(voice.getSnapshot().phase, 'idle')
  recording.start = async interrupt => interrupt?.(new RecordingError('interrupted'))
  await voice.start()
  assert.deepEqual(voice.getSnapshot(), { phase: 'notice', reason: 'interrupted' })
  recording.start = async () => {}
  const sent = Promise.withResolvers<AbortSignal>()
  const reply = Promise.withResolvers<{ ok: true; value: SpeechTranscript }>()
  speech.transcribe = (_, signal) => { sent.resolve(signal!); return reply.promise }
  await voice.retry()
  const work = voice.stop()
  const signal = await sent.promise
  runtime.detach(speech)
  assert.equal(signal.aborted, true)
  reply.resolve(success())
  await work
  assert.equal(editor.getDraft(), '前X后')
  assert.equal(voice.getSnapshot().phase, 'idle')
})

test('unprepared providers and oversized or invalid audio never offer audio replay', async () => {
  const { voice, provider, speech, recording, disposed } = fixture()
  let sent = 0
  speech.transcribe = async () => { sent++; return { ok: false, error: { code: 'speech/invalid-audio', message: 'invalid' } } }
  provider.preparation.phase = 'preparing'
  await voice.start()
  assert.deepEqual(voice.getSnapshot(), { phase: 'notice', reason: 'notReady' })
  assert.equal(disposed(), 0)
  provider.preparation.phase = 'standby'
  for (const size of [2, 1]) {
    recording.stop = async () => new Uint8Array(size)
    await voice.retry()
    assert.equal(voice.getSnapshot().phase, 'recording')
    await voice.stop()
    assert.deepEqual(voice.getSnapshot(), { phase: 'notice', reason: 'tooLarge' })
  }
  assert.equal(sent, 1)
})

test('review uses the new selection, requires explicit truncation and never cuts or refines half an emoji', async () => {
  const { editor, voice, speech, edit } = fixture()
  editor.maxLength = 4
  editor.refinement = { model: 'test', automatic: true, refine: async () => assert.fail('truncated') }
  speech.transcribe = async () => success('🙂好啊')
  await voice.start()
  edit('新草稿', { start: 0, end: 0 })
  await voice.stop()
  assert.deepEqual(voice.getSnapshot(), { phase: 'review', text: '🙂好啊', canInsert: false,
    overflow: { kind: 'overflow', over: 3, remaining: 1 } })
  edit('新草稿', { start: 1, end: 2 })
  voice.insertPending()
  assert.equal(editor.getDraft(), '新草稿')
  voice.insertPending(true)
  assert.equal(editor.getDraft(), '新🙂稿')
  assert.deepEqual(voice.getSnapshot(), { phase: 'idle' })
})

test('text-only refinement preserves the original on failure, toggles locally across prefix edits and retires on ambiguity', async () => {
  const { editor, voice, edit } = fixture()
  const items = [{ before: '别', after: '' }]
  const sent: string[] = []
  editor.refinement = { model: 'chosen', async refine(text) {
    sent.push(text)
    if (sent.length === 1) throw new Error('offline')
    return { text: '先提交，等我确认', items }
  } }
  await voice.start()
  await voice.stop()
  assert.deepEqual(sent, [])
  await voice.apply()
  assert.equal(editor.getDraft(), `前${original}后`)
  await voice.apply()
  const versions = { original, refined: '先提交，等我确认' }
  assert.deepEqual(voice.getSnapshot(), { phase: 'idle', action: { kind: 'undo', model: 'chosen', items, versions } })
  edit('补充。' + editor.getDraft())
  await voice.apply()
  assert.equal(editor.getDraft(), `补充。前${original}后`)
  assert.deepEqual(voice.getSnapshot(), { phase: 'idle', action: { kind: 'redo', model: 'chosen', items, versions } })
  await voice.apply()
  assert.equal(editor.getDraft(), '补充。前先提交，等我确认后')
  edit(editor.getDraft().repeat(2))
  await voice.apply()
  assert.equal(editor.getDraft(), '补充。前先提交，等我确认后'.repeat(2))
  assert.deepEqual(sent, [original, original])
})

test('automatic refinement cannot overwrite a manual edit or outlive a new recording', async () => {
  for (const change of ['edit', 'start', 'settings']) {
    const { editor, voice, edit } = fixture()
    const result = Promise.withResolvers<{ text: string }>()
    let pending: AbortSignal | undefined
    editor.refinement = { model: 'chosen', revision: 1, automatic: true, refine(_, signal, trigger) {
      assert.equal(trigger, 'auto')
      pending = signal
      return result.promise
    } }
    await voice.start()
    await voice.stop()
    if (change === 'edit') edit('手动修改')
    else if (change === 'settings') { editor.refinement = { ...editor.refinement, revision: 2 }; voice.sync() }
    else await voice.start()
    assert.ok(pending?.aborted)
    result.resolve({ text: '迟到的结果' })
    await result.promise
    assert.equal(editor.getDraft(), change === 'edit' ? '手动修改' : `前${original}后`)
    voice.cancel()
  }
})

test('an oversized suggestion leaves the accepted text intact and offers no undo for an unapplied edit', async () => {
  const { editor, voice } = fixture()
  editor.maxLength = original.length + 2
  const overflow: number[] = []
  editor.onOverflow = over => overflow.push(over)
  editor.refinement = { model: 'chosen', async refine(text, _, trigger) {
    assert.equal(trigger, 'manual')
    return { text: text + '，好吗', items: [{ before: '', after: '，好吗' }] }
  } }
  await voice.start()
  await voice.stop()
  await voice.apply()
  assert.deepEqual(overflow, [3])
  assert.equal(editor.getDraft(), `前${original}后`)
  assert.equal(voice.getSnapshot().phase, 'idle')
  await voice.apply()
  assert.deepEqual(overflow, [3])
})

test('one plan handles automatic failure, manual retry and local history for the exact transcript', async () => {
  const { runtime, voice, editor, speech, edit } = fixture()
  editor.sessionId = 's'
  editor.workspaceId = 'w'
  const transcript = `\n${original}  `
  speech.transcribe = async () => success(transcript)
  const calls: string[] = []
  const signals: AbortSignal[] = []
  runtime.setRefinementPlan(async (id, signal, workspace) => {
    calls.push(`${id}/${workspace}`)
    signals.push(signal)
    return { model: 'model', automatic: true, revision: 3, async refine(text, _, trigger) {
      calls.push(`${trigger}/${text}`)
      if (trigger === 'auto') throw new Error('timeout')
      return { text: '改写后的听写' }
    } }
  })
  await voice.start()
  await voice.stop()
  await Promise.resolve()
  assert.equal(editor.getDraft(), `前${transcript}后`)
  assert.equal(signals[0]?.aborted, false)
  await voice.apply()
  assert.equal(editor.getDraft(), '前改写后的听写后')
  edit('追加。' + editor.getDraft())
  edit(editor.getDraft() + '。再追加')
  await voice.apply()
  assert.equal(editor.getDraft(), `追加。前${transcript}后。再追加`)
  await voice.apply()
  assert.deepEqual(calls, ['s/w', `auto/${transcript}`, `manual/${transcript}`])
  voice.clearAction()
  assert.equal(signals[0].aborted, true)
})

test('raw or unavailable plans allow immediate insertion, stale and unchanged plans never resend', async () => {
  for (const mode of ['raw', 'unavailable', 'stale', 'unchanged']) {
    const { runtime, voice, editor } = fixture()
    const calls: string[] = []
    runtime.setRefinementPlan(async (sessionId, _, workspaceId) => {
      calls.push(`plan/${sessionId}/${workspaceId}`)
      if (mode === 'raw') return
      if (mode === 'unavailable') throw new Error('offline')
      return { model: 'apple', revision: 5, async refine(text, _, trigger) {
        calls.push(trigger)
        if (mode === 'stale') throw new Error('stale')
        return { text }
      } }
    })
    await voice.start()
    await voice.stop()
    await voice.apply()
    await voice.apply()
    const model = mode === 'stale' || mode === 'unchanged'
    assert.deepEqual(calls, ['plan//undefined', ...model ? ['manual'] : []])
    const state = voice.getSnapshot()
    assert.ok(state.phase === 'idle')
    assert.equal(state.action?.kind, model ? mode : undefined)
    assert.equal(editor.getDraft(), `前${original}后`)
  }
})

test('late plans cannot act after sending, changing workspace or replacing the inserted passage', async () => {
  for (const change of ['sent', 'workspace', 'copy']) {
    const { runtime, editor, voice, edit } = fixture()
    const plan = Promise.withResolvers<VoiceRefinement>()
    let calls = 0
    editor.workspaceId = 'first'
    runtime.setRefinementPlan(() => plan.promise)
    await voice.start()
    await voice.stop()
    assert.deepEqual(voice.getSnapshot(), { phase: 'idle' })
    if (change === 'sent') voice.clearAction()
    if (change === 'workspace') { editor.workspaceId = 'other'; voice.sync() }
    if (change === 'copy') edit(`前手动写入后，副本${original}。`)
    plan.resolve({ model: 'test', automatic: true, async refine() { calls++; return { text: 'edited' } } })
    await plan.promise
    await voice.apply()
    assert.equal(calls, 0)
    assert.deepEqual(voice.getSnapshot(), { phase: 'idle' })
  }
})

test('cancelling a busy action keeps the original and ignores late model results', async () => {
  const { voice, runtime, editor } = fixture()
  const model = Promise.withResolvers<{ text: string }>()
  const called = Promise.withResolvers<AbortSignal>()
  runtime.setRefinementPlan(async () => ({ model: 'chosen', automatic: true,
    refine(_, signal) { called.resolve(signal); return model.promise },
  }))
  await voice.start()
  await voice.stop()
  const signal = await called.promise
  await voice.apply()
  assert.equal(signal.aborted, true)
  model.resolve({ text: 'ignored' })
  await model.promise
  assert.equal(editor.getDraft(), `前${original}后`)
  const state = voice.getSnapshot()
  assert.ok(state.phase === 'idle' && state.action?.kind === 'refine')
})

test('a changed destination cannot receive recognition or an earlier pending transcript', async () => {
  for (const stage of ['recognition', 'review']) {
    const { runtime, editor, speech, voice, edit } = fixture()
    let reads = 0
    runtime.setRefinementPlan(async () => { reads++; return undefined })
    await voice.start()
    if (stage === 'recognition') speech.transcribe = async () => { editor.sessionId = 'other'; return success() }
    else edit('edited')
    await voice.stop()
    if (stage === 'review') {
      assert.equal(voice.getSnapshot().phase, 'review')
      editor.workspaceId = 'changed'
      voice.insertPending()
    }
    assert.equal(voice.getSnapshot().phase, 'idle')
    assert.equal(reads, 0)
    assert.equal(editor.getDraft(), stage === 'review' ? 'edited' : '前X后')
  }
})
