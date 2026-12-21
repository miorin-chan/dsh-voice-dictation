/// <reference lib="es2024.promise" />
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createPassageRefinement, createVoiceDictation, createVoiceRuntime, insertTranscript, passageText, RecordingError,
  type DictationAction, type DictationEditor, type RefinementOutcome, type SpeechRemote, type SpeechRequest,
  type SpeechTranscript, type VoiceDictation, type VoiceRefinement,
} from '../dist/index.js'

const original = '先别提交，等我确认'
const edited = (restored: boolean) => [
  { kind: 'same', text: '先' }, { kind: 'edit', before: '别', after: '', restored }, { kind: 'same', text: '提交，等我确认' },
]
const success = (text = original) => ({ ok: true as const, value: { text, audioSeconds: 1, inferenceSeconds: 0.1 } })

const review = (voice: VoiceDictation) => {
  const state = voice.getSnapshot()
  return state.phase === 'idle' ? state.action?.review : undefined
}

function fixture() {
  let draft = '前X后', range = { start: 1, end: 2 }
  let disposed = 0, stopped = 0, inserts = 0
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
      inserts++
      const result = insertTranscript(draft, text, options.range, editor.maxLength, options)
      if (result.kind === 'inserted') draft = result.text
      return result
    },
  }
  const voice = createVoiceDictation(runtime, () => editor)
  return {
    voice, editor, speech, runtime, catalog, provider, recording,
    disposed: () => disposed, stopped: () => stopped, inserts: () => inserts,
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

test('review uses the new selection, requires explicit truncation and drops refinement history on truncation', async () => {
  const { editor, voice, speech, edit } = fixture()
  editor.maxLength = 4
  editor.refinement = {
    model: 'test', automatic: true,
    refine: async text => ({ status: 'polished', text }),
  }
  speech.transcribe = async () => success('🙂好啊')
  await voice.start()
  edit('新草稿', { start: 0, end: 0 })
  await voice.stop()
  assert.deepEqual(voice.getSnapshot(), {
    phase: 'review', text: '🙂好啊', canInsert: false,
    overflow: { kind: 'overflow', over: 3, remaining: 1 },
  })
  edit('新草稿', { start: 1, end: 2 })
  voice.insertPending()
  assert.equal(editor.getDraft(), '新草稿')
  voice.insertPending(true)
  assert.equal(editor.getDraft(), '新🙂稿')
  assert.deepEqual(voice.getSnapshot(), { phase: 'idle' })
})

test('auto refinement runs before a single insertion and preserves original on keepOriginal or overflow', async () => {
  // Normal auto mode: enters refining, inserts once with undo + termCount.
  {
    const { editor, voice, inserts } = fixture()
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<RefinementOutcome>()
    editor.refinement = {
      model: 'Apple', automatic: true, termsEnabled: true,
      refine: async (_text, _signal, trigger) => {
        assert.equal(trigger, 'auto')
        started.resolve()
        return pending.promise
      },
    }
    await voice.start()
    const work = voice.stop()
    await started.promise
    assert.deepEqual(voice.getSnapshot(), { phase: 'refining', model: 'Apple', original })
    assert.equal(editor.getDraft(), '前X后')
    assert.equal(inserts(), 0)
    pending.resolve({ status: 'polished', text: '先提交，等我确认', items: [{ before: '别', after: '' }], termCount: 2 })
    await work
    assert.equal(inserts(), 1)
    assert.equal(editor.getDraft(), '前先提交，等我确认后')
    assert.deepEqual(voice.getSnapshot(), {
      phase: 'idle',
      action: {
        kind: 'undo', model: 'Apple', original,
        items: [{ before: '别', after: '' }],
        diff: edited(false),
        termsEnabled: true, termCount: 2,
      },
    })
  }
  // Pressing keepOriginal during refining inserts the full original once and keeps manual refine ready.
  {
    const { editor, voice, inserts } = fixture()
    const started = Promise.withResolvers<AbortSignal>()
    editor.refinement = {
      model: 'Apple', automatic: true,
      refine: (_text, signal) => {
        started.resolve(signal)
        return new Promise(() => {})
      },
    }
    await voice.start()
    const work = voice.stop()
    const signal = await started.promise
    assert.equal(voice.getSnapshot().phase, 'refining')
    voice.keepOriginal()
    assert.equal(signal.aborted, true)
    await work
    assert.equal(inserts(), 1)
    assert.equal(editor.getDraft(), `前${original}后`)
    const snap = voice.getSnapshot()
    assert.ok(snap.phase === 'idle' && snap.action?.kind === 'refine')
  }
  // Auto-refined text that overflows maxLength while original fits keeps original and reports overflow.
  {
    const { editor, voice, inserts } = fixture()
    editor.maxLength = original.length + 2
    const overflows: number[] = []
    editor.onOverflow = over => overflows.push(over)
    editor.refinement = {
      model: 'Apple', automatic: true,
      refine: async text => ({ status: 'polished', text: text + '，好吗' }),
    }
    await voice.start()
    await voice.stop()
    assert.equal(inserts(), 1)
    assert.deepEqual(overflows, [3])
    assert.equal(editor.getDraft(), `前${original}后`)
    assert.deepEqual(voice.getSnapshot(), { phase: 'idle' })
  }
})

test('text-only refinement preserves the original on failure, toggles locally across prefix edits and retires on ambiguity', async () => {
  const { editor, voice, edit } = fixture()
  const items = [{ before: '别', after: '' }]
  const sent: string[] = []
  editor.refinement = {
    model: 'chosen', termsEnabled: true,
    async refine(text) {
      sent.push(text)
      if (sent.length === 1) return { status: 'timeout' }
      return { status: 'polished', text: '先提交，等我确认', items, termCount: 1 }
    },
  }
  await voice.start()
  await voice.stop()
  assert.deepEqual(sent, [])
  await voice.apply()
  assert.equal(editor.getDraft(), `前${original}后`)
  const afterTimeout = voice.getSnapshot()
  assert.ok(afterTimeout.phase === 'idle' && afterTimeout.action?.kind === 'timeout')
  await voice.apply()
  assert.deepEqual(voice.getSnapshot(), {
    phase: 'idle',
    action: { kind: 'undo', model: 'chosen', original, items, diff: edited(false), termsEnabled: true, termCount: 1,
      review: { head: '前', tail: '后' } },
  })
  // Typing around the passage ends the review and keeps the comparison available.
  edit('补充。' + editor.getDraft())
  assert.equal(review(voice), undefined)
  voice.toggleEdit()
  assert.equal(editor.getDraft(), `补充。前${original}后`)
  assert.deepEqual(voice.getSnapshot(), {
    phase: 'idle',
    action: { kind: 'redo', model: 'chosen', original, items, diff: edited(true), termsEnabled: true, termCount: 1 },
  })
  voice.toggleEdit()
  assert.equal(editor.getDraft(), '补充。前先提交，等我确认后')
  edit(editor.getDraft().repeat(2))
  voice.toggleEdit()
  assert.equal(editor.getDraft(), '补充。前先提交，等我确认后'.repeat(2))
  assert.deepEqual(sent, [original, original])
})

test('automatic refinement cannot overwrite a manual edit or outlive settings change or cancel', async () => {
  for (const change of ['edit', 'cancel', 'settings'] as const) {
    const { editor, voice, edit } = fixture()
    const result = Promise.withResolvers<RefinementOutcome>()
    const started = Promise.withResolvers<AbortSignal>()
    editor.refinement = {
      model: 'chosen', revision: 1, automatic: true,
      refine(_, signal, trigger) {
        assert.equal(trigger, 'auto')
        started.resolve(signal)
        return result.promise
      },
    }
    await voice.start()
    const work = voice.stop()
    const pending = await started.promise
    if (change === 'edit') edit('手动修改')
    else if (change === 'settings') { editor.refinement = { ...editor.refinement, revision: 2 }; voice.sync() }
    else voice.cancel()
    if (change !== 'edit') assert.equal(pending.aborted, true)
    result.resolve({ status: 'polished', text: '迟到的结果' })
    await work
    if (change === 'edit') {
      assert.equal(editor.getDraft(), '手动修改')
      assert.equal(voice.getSnapshot().phase, 'review')
    } else if (change === 'settings') {
      assert.equal(editor.getDraft(), `前${original}后`)
      assert.deepEqual(voice.getSnapshot(), { phase: 'idle' })
    } else {
      assert.equal(editor.getDraft(), '前X后')
      assert.deepEqual(voice.getSnapshot(), { phase: 'idle' })
    }
    voice.cancel()
  }
})

test('an oversized manual suggestion leaves the accepted text intact and offers no undo for an unapplied edit', async () => {
  const { editor, voice } = fixture()
  editor.maxLength = original.length + 2
  const overflow: number[] = []
  editor.onOverflow = over => overflow.push(over)
  editor.refinement = {
    model: 'chosen',
    async refine(text, _, trigger) {
      assert.equal(trigger, 'manual')
      return { status: 'polished', text: text + '，好吗', items: [{ before: '', after: '，好吗' }] }
    },
  }
  await voice.start()
  await voice.stop()
  await voice.apply()
  assert.deepEqual(overflow, [3])
  assert.equal(editor.getDraft(), `前${original}后`)
  assert.equal(voice.getSnapshot().phase, 'idle')
  await voice.apply()
  assert.deepEqual(overflow, [3])
})

test('one plan handles automatic timeout, manual retry and local history for the exact transcript', async () => {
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
    return {
      model: 'model', automatic: true, revision: 3,
      async refine(text, _, trigger) {
        calls.push(`${trigger}/${text}`)
        if (trigger === 'auto') return { status: 'timeout' }
        return { status: 'polished', text: '改写后的听写', termCount: 0 }
      },
    }
  })
  await voice.start()
  await voice.stop()
  assert.equal(editor.getDraft(), `前${transcript}后`)
  const timedOut = voice.getSnapshot()
  assert.ok(timedOut.phase === 'idle' && timedOut.action?.kind === 'timeout')
  assert.equal(signals[0]?.aborted, false)
  await voice.apply()
  assert.equal(editor.getDraft(), '前改写后的听写后')
  edit('追加。' + editor.getDraft())
  edit(editor.getDraft() + '。再追加')
  voice.toggleEdit()
  assert.equal(editor.getDraft(), `追加。前${transcript}后。再追加`)
  voice.toggleEdit()
  assert.deepEqual(calls, ['s/w', `auto/${transcript}`, `manual/${transcript}`])
  voice.clearAction()
  assert.equal(signals[0].aborted, true)
})

test('raw or unavailable plans allow immediate insertion, stale and unchanged plans never resend', async () => {
  for (const mode of ['raw', 'unavailable', 'stale', 'unchanged'] as const) {
    const { runtime, voice, editor } = fixture()
    const calls: string[] = []
    runtime.setRefinementPlan(async (sessionId, _, workspaceId) => {
      calls.push(`plan/${sessionId}/${workspaceId}`)
      if (mode === 'raw') return
      if (mode === 'unavailable') throw new Error('offline')
      return {
        model: 'apple', revision: 5,
        async refine(_text, _, trigger) {
          calls.push(trigger)
          if (mode === 'stale') return { status: 'stale' }
          return { status: 'unchanged', termCount: 2 }
        },
      }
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
    if (mode === 'unchanged') assert.equal(state.action?.termCount, 2)
    assert.equal(editor.getDraft(), `前${original}后`)
  }
})

test('late plans cannot act after sending, changing workspace or replacing the inserted passage', async () => {
  for (const change of ['sent', 'workspace', 'copy'] as const) {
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
    plan.resolve({ model: 'test', automatic: true, async refine() { calls++; return { status: 'polished', text: 'edited' } } })
    await plan.promise
    await voice.apply()
    assert.equal(calls, 0)
    assert.deepEqual(voice.getSnapshot(), { phase: 'idle' })
  }
})

test('cancelling a manual busy action keeps the original and ignores late model results', async () => {
  const { voice, runtime, editor } = fixture()
  const model = Promise.withResolvers<RefinementOutcome>()
  const called = Promise.withResolvers<AbortSignal>()
  runtime.setRefinementPlan(async () => ({
    model: 'chosen', automatic: false,
    refine(_, signal) { called.resolve(signal); return model.promise },
  }))
  await voice.start()
  await voice.stop()
  const work = voice.apply()
  const signal = await called.promise
  await voice.apply()
  assert.equal(signal.aborted, true)
  model.resolve({ status: 'polished', text: 'ignored' })
  await work
  assert.equal(editor.getDraft(), `前${original}后`)
  const state = voice.getSnapshot()
  assert.ok(state.phase === 'idle' && state.action?.kind === 'refine')
})

test('a changed destination cannot receive recognition or an earlier pending transcript', async () => {
  for (const stage of ['recognition', 'review'] as const) {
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
    if (stage === 'recognition') assert.equal(reads, 1)
    assert.equal(editor.getDraft(), stage === 'review' ? 'edited' : '前X后')
  }
})

test('createPassageRefinement supports revision-gated pending anchors for short versions', async () => {
  let draft = '开头。好。末尾。', revision = 2
  let latest: DictationAction | undefined
  const controller = createPassageRefinement(() => ({
    readDraft: () => ({ text: draft, revision }),
    replace(text, range) {
      if (range.revision !== revision) return { kind: 'failed' }
      draft = draft.slice(0, range.start) + text + draft.slice(range.end)
      const afterRevision = revision
      revision++
      return { kind: 'pending', pending: { fragment: text, afterRevision } }
    },
  }), action => { latest = action })

  const plan: VoiceRefinement = {
    model: 'Apple',
    refine: async () => ({ status: 'polished', text: '好。' }),
  }
  controller.attach(
    { plan, original: '好', outcome: { status: 'polished', text: '好。', items: [], termCount: 0 }, showing: 'refined' },
    { pending: { fragment: '好。', afterRevision: 1 } },
  )
  controller.sync()
  assert.equal(latest?.kind, 'undo')
  // An automatic refinement waits to be compared.
  assert.equal(latest?.review, undefined)
  controller.review(true)
  assert.deepEqual(latest?.review, { head: '开头。', tail: '末尾。' })
  controller.toggle()
  controller.sync()
  assert.equal(draft, '开头。好末尾。')
  assert.equal(latest?.kind, 'redo')
  assert.deepEqual(latest?.review, { head: '开头。', tail: '末尾。' })
  controller.toggle()
  controller.sync()
  assert.equal(draft, '开头。好。末尾。')
  assert.equal(latest?.kind, 'undo')
  draft = '另一个开头。好。'
  revision++
  controller.sync()
  assert.equal(latest, undefined)
})

test('one edit switches back and forth in place while the rest of the refinement stays', async () => {
  const { editor, voice, speech, edit } = fixture()
  speech.transcribe = async () => success('把绘画移到侧边栏，然后提交')
  let calls = 0
  editor.refinement = {
    model: 'chosen',
    async refine() { calls++; return { status: 'polished', text: '把会话移到侧边栏，再提交' } },
  }
  await voice.start()
  await voice.stop()
  await voice.apply()
  const action = () => {
    const state = voice.getSnapshot()
    assert.ok(state.phase === 'idle' && state.action)
    return state.action
  }
  const edits = action().diff!.flatMap((item, index) => item.kind === 'edit' ? [{ ...item, index }] : [])
  assert.deepEqual(edits.map(({ before, after }) => [before, after]), [['绘画', '会话'], ['然后', '再']])
  voice.toggleEdit(edits[0].index)
  assert.equal(editor.getDraft(), '前把绘画移到侧边栏，再提交后')
  assert.equal(action().kind, 'undo')
  // Unchanged text and unknown positions are not edits.
  voice.toggleEdit(0)
  voice.toggleEdit(99)
  assert.equal(editor.getDraft(), '前把绘画移到侧边栏，再提交后')
  edit('补充。' + editor.getDraft())
  voice.toggleEdit(edits[1].index)
  assert.equal(editor.getDraft(), '补充。前把绘画移到侧边栏，然后提交后')
  assert.equal(action().kind, 'redo')
  // Without an index every edit goes the same way. Refining again needs a new passage.
  voice.toggleEdit()
  assert.equal(editor.getDraft(), '补充。前把会话移到侧边栏，再提交后')
  await voice.apply()
  assert.equal(editor.getDraft(), '补充。前把会话移到侧边栏，再提交后')
  voice.toggleEdit(edits[0].index)
  voice.toggleEdit()
  assert.equal(editor.getDraft(), '补充。前把绘画移到侧边栏，然后提交后')
  voice.toggleEdit(edits[1].index)
  assert.equal(calls, 1)
  editor.disabled = true
  voice.toggleEdit(edits[0].index)
  assert.equal(editor.getDraft(), '补充。前把绘画移到侧边栏，再提交后')
  editor.disabled = false
  edit('补充。前手动改写了这一段')
  voice.toggleEdit(edits[0].index)
  assert.equal(editor.getDraft(), '补充。前手动改写了这一段')
})

test('a review follows the editor through its own undo and redo, but not through a rewrite', async () => {
  for (const rewrite of ['说明：嗯把这段话移走后', '前言：嗯把这段绘画移走后']) {
    let draft = '说明：嗯把这段绘画移走后', revision = 1, calls = 0
    let latest: DictationAction | undefined
    const controller = createPassageRefinement(() => ({
      readDraft: () => ({ text: draft, revision }),
      replace(text, range) {
        draft = draft.slice(0, range.start) + text + draft.slice(range.end)
        return { kind: 'pending', pending: { fragment: text, afterRevision: revision++ } }
      },
    }), action => { latest = action })
    const change = (text: string) => { draft = text; revision++; controller.sync() }
    const shown = () => latest?.diff && [latest.kind, passageText(latest.diff), latest.review?.head]
    controller.attach({
      plan: { model: 'm', refine: async () => { calls++; return { status: 'polished', text: '把这段会话移走' } } },
      original: '嗯把这段绘画移走', showing: 'original',
    }, { anchor: { draft, fragment: '嗯把这段绘画移走', start: 3, end: 11, revision } })
    await controller.apply()
    controller.sync()
    const refined = draft
    assert.equal(refined, '说明：把这段会话移走后')
    // The refined text also occurs inside this mix, which must not shift the passage.
    controller.toggle(latest!.diff!.findIndex(item => item.kind === 'edit' && item.before === '嗯'))
    controller.sync()
    const mixed = draft
    assert.equal(mixed, '说明：嗯把这段会话移走后')
    change(refined)
    assert.deepEqual(shown(), ['undo', '把这段会话移走', '说明：'])
    change(mixed)
    assert.deepEqual(shown(), ['undo', '嗯把这段会话移走', '说明：'])
    change(refined)
    // Undoing the refinement itself leaves the original with a way back.
    change('说明：嗯把这段绘画移走后')
    assert.deepEqual(shown(), ['redo', '嗯把这段绘画移走', '说明：'])
    controller.toggle()
    controller.sync()
    assert.equal(draft, refined)
    assert.deepEqual(shown(), ['undo', '把这段会话移走', '说明：'])
    controller.review(false)
    assert.deepEqual(shown(), ['undo', '把这段会话移走', undefined])
    controller.review(true)
    // Neither unseen wording nor an earlier mix in changed surroundings is an undo.
    change(rewrite)
    assert.equal(latest, undefined)
    controller.review(true)
    assert.equal(latest, undefined)
    assert.equal(calls, 1)
  }
})

test('selected text can be refined without a dictation, sending only the trimmed selection on demand', async () => {
  const { runtime, editor, voice, edit } = fixture()
  const calls: string[] = []
  const signals: AbortSignal[] = []
  runtime.setRefinementPlan(async (session, signal) => {
    calls.push(`plan/${session}`)
    signals.push(signal)
    return { model: 'model', automatic: true, async refine(text, _, trigger) {
      calls.push(`${trigger}/${text}`)
      return { status: 'polished', text: '先看日志' }
    } }
  })
  const action = () => {
    const state = voice.getSnapshot()
    assert.ok(state.phase === 'idle')
    return state.action
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const draft = '嗯先看日志 \n别的。嗯先看日志'
  edit(draft, { start: 0, end: 0 })
  voice.select()
  await settle()
  assert.deepEqual(calls, [])
  assert.equal(action(), undefined)
  // Growing a selection reuses one plan. Letting it go aborts the plan.
  for (const end of [2, 7]) { edit(draft, { start: 0, end }); voice.select() }
  await settle()
  assert.equal(action()?.kind, 'selection')
  assert.deepEqual(calls, ['plan/'])
  edit(draft, { start: 3, end: 3 })
  voice.select()
  assert.equal(action(), undefined)
  assert.equal(signals[0].aborted, true)
  edit(draft, { start: 0, end: 7 })
  voice.select()
  await settle()
  await voice.apply()
  assert.deepEqual(calls, ['plan/', 'plan/', 'manual/嗯先看日志'])
  assert.equal(editor.getDraft(), '先看日志 \n别的。嗯先看日志')
  assert.equal(action()?.kind, 'undo')
  voice.toggleEdit()
  assert.equal(editor.getDraft(), draft)
  // Another selection takes the button after the review. Dropping it brings the previous edit back.
  edit(draft, { start: 8, end: 11 })
  voice.select()
  await settle()
  assert.equal(action()?.kind, 'redo')
  voice.review(false)
  assert.equal(action()?.kind, 'selection')
  edit(draft, { start: 8, end: 8 })
  voice.select()
  assert.equal(action()?.kind, 'redo')
})

test('a selection offers nothing without a plan, after an edit, during recording or in another session', async () => {
  const settle = () => new Promise(resolve => setImmediate(resolve))
  for (const change of ['none', 'blank', 'edit', 'recording', 'session'] as const) {
    const { runtime, editor, voice, edit } = fixture()
    let sent = 0
    editor.sessionId = 'first'
    runtime.setRefinementPlan(async () => change === 'none' ? undefined : {
      model: 'model', async refine() { sent++; return { status: 'polished', text: '改写' } },
    })
    edit('前 X后', { start: 1, end: change === 'blank' ? 2 : 3 })
    if (change === 'recording') await voice.start()
    voice.select()
    await settle()
    const state = voice.getSnapshot()
    if (change === 'edit' || change === 'session') assert.ok(state.phase === 'idle' && state.action?.kind === 'selection')
    if (change === 'edit') edit('手动改过')
    if (change === 'session') { editor.sessionId = 'second'; voice.sync() }
    if (change === 'recording') assert.equal(voice.getSnapshot().phase, 'recording')
    else assert.deepEqual(voice.getSnapshot(), { phase: 'idle' })
    await voice.apply()
    assert.equal(sent, 0)
    voice.cancel()
  }
})

test('cancelling a selected refinement keeps the text and its button ends with the selection', async () => {
  const { editor, voice, edit } = fixture()
  const called = Promise.withResolvers<AbortSignal>()
  editor.refinement = { model: 'chosen', refine(_, signal) { called.resolve(signal); return new Promise(() => {}) } }
  edit('前文字后', { start: 1, end: 3 })
  voice.select()
  const work = voice.apply()
  const signal = await called.promise
  await voice.apply()
  await work
  assert.equal(signal.aborted, true)
  const state = voice.getSnapshot()
  assert.ok(state.phase === 'idle' && state.action?.kind === 'selection')
  edit('前文字后', { start: 1, end: 1 })
  voice.select()
  assert.deepEqual(voice.getSnapshot(), { phase: 'idle' })
  assert.equal(editor.getDraft(), '前文字后')
})
