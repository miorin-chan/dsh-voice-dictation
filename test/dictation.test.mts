/// <reference lib="es2024.promise" />
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createPassageRefinement, createVoiceDictation, insertTranscript, passageText, planPlainEdits, preparePassage,
  projectComposerDraft, RecordingError, VoiceRuntime,
  type DictationAction, type DictationEditor, type RefinementOutcome, type RefinementTrace, type SpeechRemote, type SpeechRequest,
  type SpeechTranscript, type VoiceDictation, type VoiceRefinement,
} from '../dist/index.js'

const original = '先别提交，等我确认'
const edited = (restored: boolean, source = 'chosen') => [
  { kind: 'same', text: '先' }, { kind: 'edit', before: '别', after: '', restored, source }, { kind: 'same', text: '提交，等我确认' },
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
  const runtime = new VoiceRuntime(() => recording)
  const provider = { id: 'selected', name: 'test', languages: ['zh'], location: 'cloud' as 'cloud' | 'host-local', preparation: { phase: 'ready' } }
  const selection = { providerId: provider.id, language: 'zh' }
  const catalog = { providers: [provider], selection, maxDurationSeconds: 2, maxAudioBytes: 1 }
  const speech: SpeechRemote = { async catalog() { return { ok: true, value: catalog } }, async transcribe() { return success() } }
  runtime.attach(speech)
  const editor: DictationEditor = {
    getDraft: () => draft, getRange: () => range,
    insertText(text, range) {
      inserts++
      const result = insertTranscript(draft, text, range)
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

test('a changed draft asks before inserting, keeps the text while writes are blocked and uses the latest selection', async () => {
  const { editor, voice, speech, edit, inserts } = fixture()
  editor.refinement = {
    model: 'test', automatic: true,
    refine: async () => ({ status: 'polished', text: '🙂好' }),
  }
  speech.transcribe = async () => success('🙂好啊')
  await voice.start()
  edit('新草稿', { start: 0, end: 0 })
  await voice.stop()
  const pending = { phase: 'review', text: '🙂好' }
  assert.deepEqual(voice.getSnapshot(), pending)
  assert.equal(inserts(), 0)
  edit('新草稿', { start: 1, end: 2 })
  const write = editor.insertText
  editor.insertText = () => ({ kind: 'blocked' })
  voice.insertPending()
  assert.equal(editor.getDraft(), '新草稿')
  assert.deepEqual(voice.getSnapshot(), pending)
  editor.insertText = write
  voice.insertPending()
  assert.equal(editor.getDraft(), '新🙂好稿')
  const { phase, action } = voice.getSnapshot() as { phase: string; action?: DictationAction }
  assert.deepEqual([phase, action?.kind, action?.original], ['idle', 'undo', '🙂好啊'])
})

test('auto refinement runs before a single insertion and preserves original on keepOriginal', async () => {
  // Normal auto mode: enters refining, inserts once with undo and separate reference counts.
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
    pending.resolve({ status: 'polished', text: '先提交，等我确认', items: [{ before: '别', after: '' }], termCount: 2, exampleCount: 1 })
    await work
    assert.equal(inserts(), 1)
    assert.equal(editor.getDraft(), '前先提交，等我确认后')
    assert.deepEqual(voice.getSnapshot(), {
      phase: 'idle',
      action: {
        kind: 'undo', model: 'Apple', original,
        items: [{ before: '别', after: '' }],
        diff: edited(false, 'Apple'),
        termsEnabled: true, termCount: 2, exampleCount: 1,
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

test('one plan handles automatic timeout, manual retry and local history for the normalized transcript', async () => {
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
  assert.equal(editor.getDraft(), `前${original}后`)
  const timedOut = voice.getSnapshot()
  assert.ok(timedOut.phase === 'idle' && timedOut.action?.kind === 'timeout')
  assert.equal(signals[0]?.aborted, false)
  await voice.apply()
  assert.equal(editor.getDraft(), '前改写后的听写后')
  edit('追加。' + editor.getDraft())
  edit(editor.getDraft() + '。再追加')
  voice.toggleEdit()
  assert.equal(editor.getDraft(), `追加。前${original}后。再追加`)
  voice.toggleEdit()
  assert.deepEqual(calls, ['s/w', `auto/${original}`, `manual/${original}`])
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

test('a manual word edit settles its block and leaves the other suggestions reviewable', async () => {
  let draft = '说明：把绘画移到侧边栏，然后提交', revision = 1
  let latest: DictationAction | undefined
  const controller = createPassageRefinement(() => ({
    readDraft: () => ({ text: draft, revision }),
    replace(text, range) {
      if (range.revision !== revision) return { kind: 'failed' }
      draft = draft.slice(0, range.start) + text + draft.slice(range.end)
      const anchor = { draft, fragment: text, start: range.start, end: range.start + text.length, revision: ++revision }
      return { kind: 'applied', anchor }
    },
  }), action => { latest = action })
  const original = '把绘画移到侧边栏，然后提交'
  controller.attach({
    plan: { model: 'm', refine: async () => ({ status: 'polished', text: '把会话移到侧边栏，再提交' }) },
    original, showing: 'original',
  }, { anchor: { draft, fragment: original, start: 3, end: 3 + original.length, revision } })
  await controller.apply()
  controller.sync()
  assert.equal(draft, '说明：把会话移到侧边栏，再提交')
  assert.equal(latest?.kind, 'undo')
  controller.review(true)
  assert.ok(latest?.review)

  // Hand-editing one suggested word closes the overlay and settles only that block.
  draft = draft.replace('会话', '这个')
  revision++
  controller.sync()
  assert.equal(latest?.kind, 'undo')
  assert.equal(latest?.review, undefined)
  assert.deepEqual(latest?.diff?.flatMap(item => item.kind === 'edit' ? [[item.before, item.after, item.restored]] : []),
    [['然后', '再', false]])
  assert.equal(passageText(latest!.diff!), '把这个移到侧边栏，再提交')
  controller.review(true)
  assert.deepEqual(latest?.review, { head: '说明：', tail: '' })

  // The untouched suggestion still switches back without undoing the manual word.
  controller.toggle(latest!.diff!.findIndex(item => item.kind === 'edit'))
  assert.equal(draft, '说明：把这个移到侧边栏，然后提交')
  assert.equal(latest?.kind, 'redo')
  controller.toggle()
  assert.equal(draft, '说明：把这个移到侧边栏，再提交')

  // Editing the surviving suggestion settles the last block and exits review.
  draft = '说明：把这个移到侧边栏，随后提交'
  revision++
  controller.sync()
  assert.equal(latest, undefined)
})

test('ambiguous repeats and oversized manual edits retire the remaining review', async () => {
  const mount = (draft: string, refined: string, start: number, fragment: string) => {
    let text = refined, revision = 1, latest: DictationAction | undefined
    const controller = createPassageRefinement(() => ({
      readDraft: () => ({ text, revision }),
      replace(value, range) {
        text = text.slice(0, range.start) + value + text.slice(range.end)
        return { kind: 'applied', anchor: { draft: text, fragment: value, start: range.start,
          end: range.start + value.length, revision: ++revision } }
      },
    }), action => { latest = action })
    controller.attach({
      plan: { model: 'm', refine: async () => ({ status: 'polished', text: refined }) },
      original: draft.slice(start, start + fragment.length), showing: 'refined',
      outcome: { status: 'polished', text: refined, items: [] },
    }, { anchor: { draft: text, fragment, start, end: start + fragment.length, revision } })
    controller.sync()
    return {
      edit(next: string) { text = next; revision++; controller.sync() },
      read: () => latest,
    }
  }
  for (const rewrite of ['说明：查看  会话后', '说明：查看 会话会话后']) {
    const mounted = mount('说明：查看 绘画后', '说明：查看 会话后', 3, '查看 会话')
    assert.ok(mounted.read()?.diff?.some(item => item.kind === 'edit'))
    mounted.edit(rewrite)
    assert.equal(mounted.read(), undefined, rewrite)
  }
  const long = '甲'.repeat(33)
  const mounted = mount(`前${long}后另看绘画。`, `前${long}后另看会话。`, 0, `前${long}后另看会话。`)
  assert.ok(mounted.read()?.diff?.some(item => item.kind === 'edit'))
  mounted.edit(`前${long}后另看窗口。`)
  assert.equal(mounted.read(), undefined)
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

test('manual consecutive dictations merge until refined or interrupted by typing or cursor movement', async () => {
  const { editor, voice, speech, edit } = fixture()
  const spoken = ['嗯第一段', '然后第二段', '第三段', '第四段', '第五段', '第六段', '第七段']
  const sent: string[] = []
  speech.transcribe = async () => success(spoken.shift()!)
  editor.refinement = {
    model: 'chosen',
    async refine(text) {
      sent.push(text)
      return { status: 'polished', text: text.replace(/嗯|然后/g, ''), exampleCount: 2 }
    },
  }
  let caret = { start: 0, end: 0 }
  const baseInsert = editor.insertText
  editor.getRange = () => caret
  editor.insertText = (text, range) => {
    const result = baseInsert(text, range)
    if (result.kind === 'inserted') caret = { start: result.end, end: result.end }
    return result
  }
  edit('', caret)
  await voice.start(); await voice.stop()
  await voice.start(); await voice.stop()
  await voice.start(); await voice.stop()
  assert.equal(editor.getDraft(), '嗯第一段然后第二段第三段')
  await voice.apply()
  assert.deepEqual(sent, ['嗯第一段然后第二段第三段'])
  const combined = voice.getSnapshot()
  assert.ok(combined.phase === 'idle' && combined.action?.exampleCount === 2)
  assert.equal(combined.action.countsPerSegment, undefined, 'a single manual request covers all segments')
  assert.equal(editor.getDraft(), '第一段第二段第三段')
  voice.toggleEdit()
  assert.equal(editor.getDraft(), '嗯第一段然后第二段第三段')
  voice.toggleEdit()
  assert.equal(editor.getDraft(), '第一段第二段第三段')
  // Once polished, a follow-up manual dictation starts a fresh passage without re-polishing the first.
  await voice.start(); await voice.stop()
  await voice.apply()
  assert.deepEqual(sent, ['嗯第一段然后第二段第三段', '第四段'])
  // Typing even a single space between two unpolished dictations breaks continuity.
  await voice.start(); await voice.stop()
  const typed = editor.getDraft() + ' '
  caret = { start: typed.length, end: typed.length }
  edit(typed, caret)
  await voice.start(); await voice.stop()
  await voice.apply()
  assert.deepEqual(sent, ['嗯第一段然后第二段第三段', '第四段', '第六段'])
  // Moving the cursor away without editing also breaks continuity.
  await voice.start(); await voice.stop()
  const beforeMove = editor.getDraft()
  speech.transcribe = async () => success('插在前面')
  caret = { start: 0, end: 0 }
  await voice.start(); await voice.stop()
  assert.equal(editor.getDraft(), '插在前面' + beforeMove)
  await voice.apply()
  assert.deepEqual(sent, ['嗯第一段然后第二段第三段', '第四段', '第六段', '插在前面'])
})

test('manual consecutive Latin dictations include automatic boundary spaces when merged', async () => {
  const { editor, voice, speech, edit } = fixture()
  const spoken = ['um hello', 'uh world']
  const sent: string[] = []
  speech.transcribe = async () => success(spoken.shift()!)
  editor.refinement = {
    model: 'chosen',
    async refine(text) {
      sent.push(text)
      return { status: 'polished', text: 'Hello world.' }
    },
  }
  let caret = { start: 0, end: 0 }
  const baseInsert = editor.insertText
  editor.getRange = () => caret
  editor.insertText = (text, range) => {
    const result = baseInsert(text, range)
    if (result.kind === 'inserted') caret = { start: result.end, end: result.end }
    return result
  }
  edit('tail', caret)
  await voice.start(); await voice.stop()
  assert.equal(editor.getDraft(), 'um hello tail')
  await voice.start(); await voice.stop()
  assert.equal(editor.getDraft(), 'um hello uh world tail')
  await voice.apply()
  assert.deepEqual(sent, ['um hello uh world'])
  assert.equal(editor.getDraft(), 'Hello world. tail')
  voice.toggleEdit()
  assert.equal(editor.getDraft(), 'um hello uh world tail')
})

test('notices and counts survive no-op normalization and pending continuations and end with their passage', async () => {
  const first = '未能读取本地设置', second = '部分步骤已跳过'
  let draft = '', revision = 0
  const controller = createPassageRefinement(() => ({
    readDraft: () => ({ text: draft, revision }), replace: () => assert.fail('no manual edit expected'),
  }), () => {})
  const append = async (outcome: RefinementOutcome, join = true) => {
    const plan = { model: 'test', automatic: true, refine: async () => outcome }
    const { prepared, text } = await preparePassage(plan, '甲', new AbortController().signal)
    const point = { start: draft.length, end: draft.length, revision }
    controller.attach(prepared, { pending: { fragment: text, afterRevision: revision } }, false, join ? point : undefined)
    draft += text
    revision++
    controller.sync()
    return controller.read()
  }
  const same = await append({ status: 'polished', text: '甲', notice: first, exampleCount: 2 })
  assert.equal(same?.kind, 'unchanged')
  assert.equal(same?.notice, first)
  assert.equal(same?.exampleCount, 2)
  assert.equal(same?.countsPerSegment, undefined)
  const joined = await append({ status: 'unchanged', termCount: 3 })
  assert.equal(joined?.notice, first)
  assert.equal(joined?.termCount, 3)
  assert.equal(joined?.exampleCount, 2)
  assert.equal(joined?.countsPerSegment, true)
  assert.equal((await append({ status: 'unchanged', notice: second }))?.notice, `${first}\n${second}`)
  const changed = await append({ status: 'polished', text: '乙', notice: first })
  assert.equal(changed?.kind, 'undo')
  assert.equal(changed?.notice, `${first}\n${second}`)
  assert.equal(draft, '甲甲甲乙')
  const next = await append({ status: 'unchanged', notice: '  ' }, false)
  assert.equal(next?.notice, undefined)
  assert.equal(next?.termCount, undefined)
  assert.equal(next?.exampleCount, undefined)
  assert.equal(next?.countsPerSegment, undefined)
})

test('auto consecutive dictations refine incrementally and stitch diffs while keeping prior toggles', async () => {
  const { editor, voice, speech, edit } = fixture()
  const spoken = ['嗯第一段', '不变段', '先别发']
  const sent: string[] = []
  speech.transcribe = async () => success(spoken.shift()!)
  editor.refinement = {
    model: 'chosen', automatic: true,
    async refine(text, _signal, trigger) {
      assert.equal(trigger, 'auto')
      sent.push(text)
      if (text === '嗯第一段') return { status: 'polished', text: '第一段', items: [{ before: '嗯', after: '' }], termCount: 1 }
      if (text === '不变段') return { status: 'unchanged', termCount: 0, exampleCount: 3, notice: '部分步骤已跳过' }
      return { status: 'polished', text: '先发', items: [{ before: '别', after: '' }], termCount: 2, exampleCount: 1, notice: '仅处理了正文' }
    },
  }
  let caret = { start: 0, end: 0 }
  const baseInsert = editor.insertText
  editor.getRange = () => caret
  editor.insertText = (text, range) => {
    const result = baseInsert(text, range)
    if (result.kind === 'inserted') caret = { start: result.end, end: result.end }
    return result
  }
  edit('', caret)
  await voice.start(); await voice.stop()
  assert.equal(editor.getDraft(), '第一段')
  // Restore the edit in segment 1 before continuing.
  voice.toggleEdit(0)
  assert.equal(editor.getDraft(), '嗯第一段')
  await voice.start(); await voice.stop()
  assert.equal(editor.getDraft(), '嗯第一段不变段')
  await voice.start(); await voice.stop()
  assert.equal(editor.getDraft(), '嗯第一段不变段先发')
  assert.deepEqual(sent, ['嗯第一段', '不变段', '先别发'])
  const snap = voice.getSnapshot()
  assert.ok(snap.phase === 'idle' && snap.action?.kind === 'undo')
  assert.equal(snap.action.original, '嗯第一段不变段先别发')
  assert.deepEqual(snap.action.items, [{ before: '嗯', after: '' }, { before: '别', after: '' }])
  assert.equal(snap.action.termCount, 2)
  assert.equal(snap.action.exampleCount, 3)
  assert.equal(snap.action.countsPerSegment, true)
  assert.equal(snap.action.notice, '部分步骤已跳过\n仅处理了正文')
  // First segment stayed restored while third segment is refined; whole-passage toggle reverts both.
  assert.deepEqual(snap.action.diff!.filter(s => s.kind === 'edit').map(s => [s.before, s.restored]), [['嗯', true], ['别', false]])
  voice.toggleEdit()
  assert.equal(editor.getDraft(), '嗯第一段不变段先别发')
  voice.toggleEdit()
  assert.equal(editor.getDraft(), '第一段不变段先发')
  const restored = voice.getSnapshot()
  assert.ok(restored.phase === 'idle' && restored.action?.countsPerSegment)
  assert.deepEqual([restored.action.termCount, restored.action.exampleCount], [2, 3])
  assert.deepEqual(sent, ['嗯第一段', '不变段', '先别发'])
})

test('cancelling, empty audio or failed transcription keeps the suspended previous passage intact', async () => {
  const { editor, voice, speech, edit } = fixture()
  const pending = Promise.withResolvers<RefinementOutcome>()
  const started = Promise.withResolvers<AbortSignal>()
  let round = 0
  speech.transcribe = async () => {
    round++
    if (round === 1) return success('嗯第一段')
    if (round === 2) return success('   ')
    return { ok: false, error: { code: 'speech/failed', message: 'offline' } }
  }
  editor.refinement = {
    model: 'chosen',
    refine(_text, signal) {
      started.resolve(signal)
      return pending.promise
    },
  }
  let caret = { start: 0, end: 0 }
  const baseInsert = editor.insertText
  editor.getRange = () => caret
  editor.insertText = (text, range) => {
    const result = baseInsert(text, range)
    if (result.kind === 'inserted') caret = { start: result.end, end: result.end }
    return result
  }
  edit('', caret)
  await voice.start(); await voice.stop()
  const inflight = voice.apply()
  const signal = await started.promise
  // Starting a new recording aborts the in-flight manual refine, and cancelling restores the prior refine action.
  await voice.start()
  assert.equal(signal.aborted, true)
  voice.cancel()
  pending.resolve({ status: 'polished', text: '迟到' })
  await inflight
  const afterCancel = voice.getSnapshot()
  assert.ok(afterCancel.phase === 'idle' && afterCancel.action?.kind === 'refine' && afterCancel.action.original === '嗯第一段')
  // Empty audio followed by closing notice also preserves the prior passage.
  await voice.start(); await voice.stop()
  assert.equal(voice.getSnapshot().phase, 'notice')
  voice.cancel()
  const afterEmpty = voice.getSnapshot()
  assert.ok(afterEmpty.phase === 'idle' && afterEmpty.action?.kind === 'refine')
  // Failed transcription followed by discarding audio also preserves the prior passage.
  await voice.start(); await voice.stop()
  assert.equal(voice.getSnapshot().phase, 'notice')
  voice.cancel()
  const afterFail = voice.getSnapshot()
  assert.ok(afterFail.phase === 'idle' && afterFail.action?.kind === 'refine')
})

test('createPassageRefinement pending continuation merges on exact match and falls back on conflict', async () => {
  let draft = '前。后', revision = 1
  let latest: DictationAction | undefined
  const sent: string[] = []
  const controller = createPassageRefinement(() => ({
    readDraft: () => ({ text: draft, revision }),
    replace(text, range) {
      if (range.revision !== revision) return { kind: 'failed' }
      draft = draft.slice(0, range.start) + text + draft.slice(range.end)
      return { kind: 'pending', pending: { fragment: text, afterRevision: revision++ } }
    },
  }), action => { latest = action })
  const plan: VoiceRefinement = {
    model: 'Apple',
    async refine(text) { sent.push(text); return { status: 'polished', text: text.replace(/嗯/g, '') } },
  }
  // Insert segment 1 at offset 2, then suspend and attach continuous segment 2 (even a short 1-char word).
  controller.attach({ plan, original: '嗯一', showing: 'original' }, { pending: { fragment: '嗯一', afterRevision: 1 } })
  draft = '前。嗯一后'; revision = 2
  controller.sync()
  assert.equal(latest?.original, '嗯一')
  controller.suspend()
  controller.attach({ plan, original: '好', showing: 'original' }, { pending: { fragment: '好', afterRevision: 2 } }, false,
    { start: 4, end: 4, revision: 2 })
  draft = '前。嗯一好后'; revision = 3
  controller.sync()
  assert.equal(latest?.original, '嗯一好')
  await controller.apply()
  controller.sync()
  assert.deepEqual(sent, ['嗯一好'])
  assert.equal(draft, '前。一好后')
  // A conflict that inserts somewhere else does not merge with the prior passage.
  controller.attach({ plan, original: '新段', showing: 'original' }, { pending: { fragment: '新段', afterRevision: 3 } }, false,
    { start: 4, end: 4, revision: 3 })
  draft = '冲突新段前。一好后'; revision = 4
  controller.sync()
  assert.equal(latest?.original, '新段')
})

const spaced = '打开 D S H 的 A P I。', compact = '打开 DSH 的 API。'
const abbreviations = {
  nodeId: 'a', morphismId: 'spaced-acronyms', status: 'applied', before: spaced, after: compact,
  patches: [{ start: 3, end: 8, to: 'DSH' }, { start: 11, end: 16, to: 'API' }], meta: [], durationMs: 1,
}
const exact: RefinementTrace = { original: spaced, output: compact, aborted: false, steps: [abbreviations] }

test('a selection retains both exact patches even when word comparison would bridge the gap', async () => {
  const { editor, voice, edit } = fixture()
  edit(`前${spaced}后`, { start: 1, end: 1 + spaced.length })
  editor.refinement = { model: 'local', refine: async () => ({ status: 'polished', text: compact, trace: exact }) }
  voice.select()
  await voice.apply()
  const snapshot = voice.getSnapshot()
  assert.ok(snapshot.phase === 'idle' && snapshot.action?.review && snapshot.action.diff)
  const edits = snapshot.action.diff.flatMap((item, index) => item.kind === 'edit' ? [[index, item] as const] : [])
  assert.deepEqual(edits.map(([, edit]) => edit.after), ['DSH', 'API'])
  assert.equal(edits[0][1].steps?.[1].title, abbreviations.morphismId, 'no label callback')
  voice.toggleEdit(edits[0][0])
  assert.equal(editor.getDraft(), '前打开 D S H 的 API。后')
  voice.toggleEdit(edits[1][0])
  assert.equal(editor.getDraft(), `前${spaced}后`)
  voice.toggleEdit(edits[0][0])
  assert.equal(editor.getDraft(), '前打开 DSH 的 A P I。后')
})

test('pending continuations project each edit once and keep the titles from insertion time', () => {
  let draft = '前', revision = 1, calls = 0
  const controller = createPassageRefinement(() => ({
    readDraft: () => ({ text: draft, revision }), replace: () => assert.fail(),
  }), () => {})
  const plan: VoiceRefinement = {
    model: 'local', automatic: true, refine: async () => assert.fail(), stepTitle: () => { calls++; return '本段标题' },
  }
  controller.attach({ plan, original: draft, showing: 'original', outcome: { status: 'unchanged' } },
    { anchor: { draft, revision, fragment: draft, start: 0, end: 1 } })
  controller.attach({ plan, original: spaced, showing: 'refined', outcome: { status: 'polished', text: compact, trace: exact } },
    { pending: { fragment: compact, afterRevision: revision } }, false, { start: 1, end: 1, revision })
  draft += compact
  revision++
  controller.sync()
  const joined = controller.read()
  assert.equal(joined?.original, '前' + spaced)
  assert.deepEqual(joined?.diff?.flatMap(s => s.kind === 'edit' ? [s.steps?.[1].title] : []), ['本段标题', '本段标题'])
  assert.equal(calls, 2)
})

test('missing, aborted or inconsistent traces fall back to the same lossless full-text diff', async () => {
  for (const trace of [
    undefined, { ...exact, aborted: true }, { ...exact, original: compact }, { ...exact, output: spaced },
    { ...exact, steps: [] }, { ...exact, steps: [{ ...abbreviations, before: 'other' }] },
    { ...exact, steps: [{ ...abbreviations, patches: [{ start: 100, end: 101, to: 'wrong' }] }] },
    { ...exact, steps: [{ ...abbreviations, patches: abbreviations.patches.slice(0, 1) }] },
  ]) {
    const { voice, editor, speech } = fixture()
    speech.transcribe = async () => success(spaced)
    editor.refinement = { model: 'model', automatic: true, refine: async () => ({ status: 'polished', text: compact, trace }) }
    await voice.start(); await voice.stop()
    const snapshot = voice.getSnapshot()
    assert.ok(snapshot.phase === 'idle' && snapshot.action?.diff)
    assert.equal(passageText(snapshot.action.diff), compact)
    assert.deepEqual(snapshot.action.diff.filter(s => s.kind === 'edit'), [
      { kind: 'edit', before: 'D S H 的 A P I', after: 'DSH 的 API', restored: false, source: 'model' },
    ])
    voice.toggleEdit()
    assert.equal(editor.getDraft(), `前${spaced}后`)
  }
})

test('PipelineTrace supports compound step-by-step rollback, advisories, editor undo sync, and continuous merging', async () => {
  const { voice, editor, speech, edit } = fixture()
  const segment1 = '打开 A P I 设置，别发。'
  const trace1 = {
    original: segment1,
    output: '打开接口配置，发。',
    aborted: false,
    steps: [
      {
        nodeId: 'acronyms',
        morphismId: 'spaced-acronyms',
        status: 'applied',
        before: segment1,
        after: '打开 API 设置，别发。',
        patches: [{ start: 3, end: 8, to: 'API', preselect: true, meta: { source: 'curated', ruleKey: 'a p i' } }],
        meta: [],
        durationMs: 1,
      },
      {
        nodeId: 'llm',
        morphismId: 'llm-polish',
        status: 'applied',
        before: '打开 API 设置，别发。',
        after: '打开接口配置，发。',
        patches: [
          { start: 2, end: 9, to: '接口配置', preselect: true,
            meta: { advisories: [{ severity: 'warn' as const, message: '设置 → 配置' }] } },
          { start: 10, end: 11, to: '', preselect: true, meta: { advisories: [{ severity: 'warn' as const, code: 'advisory', message: '别发 → 发' }] } },
        ],
        meta: [],
        durationMs: 10,
      },
    ],
  }

  let call = 0
  speech.transcribe = async () => success(call++ === 0 ? segment1 : '看 D S H')
  editor.refinement = {
    model: 'Apple',
    stepTitle: id => id === 'llm-polish' ? 'Apple' : '缩写',
    automatic: true,
    async refine(text) {
      if (text === segment1) return { status: 'polished', text: trace1.output, items: [{ before: '别发', after: '发' }], trace: trace1 }
      return {
        status: 'polished',
        text: '查看 DSH。',
        trace: {
          original: '看 D S H',
          output: '查看 DSH。',
          aborted: false,
          steps: [{
            nodeId: 'acronyms', morphismId: 'spaced-acronyms', status: 'applied',
            before: '看 D S H', after: '看 DSH',
            patches: [{ start: 2, end: 7, to: 'DSH', preselect: true }],
            meta: [], durationMs: 1,
          }, {
            nodeId: 'verb', morphismId: 'llm-polish', status: 'applied', before: '看 DSH', after: '查看 DSH',
            patches: [{ start: 0, end: 1, to: '查看' }], meta: [], durationMs: 1,
          }, {
            nodeId: 'stop', morphismId: 'punctuation', status: 'applied', before: '查看 DSH', after: '查看 DSH。',
            patches: [{ start: 6, end: 6, to: '。' }], meta: [], durationMs: 1,
          }],
        },
      }
    },
  }

  let caret = { start: 0, end: 0 }
  const baseInsert = editor.insertText
  editor.getRange = () => caret
  editor.insertText = (text, range) => {
    const result = baseInsert(text, range)
    if (result.kind === 'inserted') caret = { start: result.end, end: result.end }
    return result
  }
  edit('', caret)

  await voice.start(); await voice.stop()
  assert.equal(editor.getDraft(), '打开接口配置，发。')
  const snap1 = voice.getSnapshot()
  assert.ok(snap1.phase === 'idle' && snap1.action?.diff)
  const compoundIdx = snap1.action.diff.findIndex(s => s.kind === 'edit' && s.steps && s.steps.length === 3)
  assert.ok(compoundIdx >= 0, 'compound edit preserves 3 snapshots [original, acronyms, llm]')
  const compound = snap1.action.diff[compoundIdx]
  assert.ok(compound.kind === 'edit')
  assert.deepEqual(compound.advisories, [{ severity: 'warn', message: '设置 → 配置', stepIndex: 2 }])
  const advisoryEdit = snap1.action.diff.find(s => s.kind === 'edit' && s.before === '别')
  assert.ok(advisoryEdit?.kind === 'edit' && advisoryEdit.advisories?.[0].message === '别发 → 发')

  // First click on compound edit steps back from step 2 (LLM) to step 1 (keeps deterministic API merge!).
  voice.toggleEdit(compoundIdx)
  assert.equal(editor.getDraft(), '打开 API 设置，发。')
  // Second click steps back to step 0 (original ' A P I 设置').
  voice.toggleEdit(compoundIdx)
  assert.equal(editor.getDraft(), '打开 A P I 设置，发。')
  // Third click cycles back to step 2 ('接口配置').
  voice.toggleEdit(compoundIdx)
  assert.equal(editor.getDraft(), '打开接口配置，发。')

  // Native editor undo restoring the intermediate step 1 state updates the review cleanly.
  caret = { start: '打开 API 设置，发。'.length, end: '打开 API 设置，发。'.length }
  edit('打开 API 设置，发。', caret)
  const afterUndo = voice.getSnapshot()
  assert.ok(afterUndo.phase === 'idle' && afterUndo.action?.diff)
  const tracked = afterUndo.action.diff[compoundIdx]
  assert.ok(tracked.kind === 'edit' && tracked.activeStep === 1 && tracked.restored === false)

  // Continuous second dictation preserves step-1 state on segment 1 and appends segment 2's traced edit.
  editor.refinement = {
    ...editor.refinement, model: 'B',
    stepTitle: id => id === 'punctuation' ? '句末标点' : id === 'llm-polish' ? 'B' : '缩写',
  }
  await voice.start(); await voice.stop()
  assert.equal(editor.getDraft(), '打开 API 设置，发。查看 DSH。')
  const merged = voice.getSnapshot()
  assert.ok(merged.phase === 'idle' && merged.action?.diff)
  assert.equal(passageText(merged.action.diff), editor.getDraft())
  assert.deepEqual(merged.action.diff.flatMap(seg => seg.kind === 'edit' ? [seg.steps?.slice(1).map(step => step.title)] : []),
    [['缩写', 'Apple'], ['Apple'], ['B'], ['缩写'], ['句末标点']])
  voice.toggleEdit(merged.action.diff.length - 1)
  assert.equal(editor.getDraft(), '打开 API 设置，发。查看 DSH')
})

test('detaching speech mid-capture cancels recording without clearing prior text review', async () => {
  const { editor, voice, runtime, speech, recording, edit } = fixture()
  edit(`前${spaced}后`, { start: 1, end: 1 + spaced.length })
  editor.refinement = { model: 'local', refine: async () => ({ status: 'polished', text: compact, trace: exact }) }
  voice.select()
  await voice.apply()
  assert.equal(editor.getDraft(), `前${compact}后`)
  const blocked = Promise.withResolvers<void>()
  recording.start = () => blocked.promise
  const starting = voice.start()
  await Promise.resolve()
  assert.equal(voice.getSnapshot().phase, 'requesting')
  runtime.detach(speech)
  blocked.resolve()
  await starting
  const snap = voice.getSnapshot()
  assert.ok(snap.phase === 'idle' && snap.action?.kind === 'undo')
  voice.toggleEdit()
  assert.equal(editor.getDraft(), `前${spaced}后`)
})

test('permission denial stays dismissible by editing or non-blank selection while retryable failures keep audio', async () => {
  const { editor, voice, recording, speech, edit } = fixture()
  edit('检查 A P I 文档', { start: 3, end: 8 })
  editor.refinement = { model: 'local', refine: async () => ({ status: 'polished', text: 'API' }) }
  // 1. Existing refinement survives a denied mic attempt when cancelled, edited, or replaced by a new selection.
  voice.select()
  await voice.apply()
  assert.equal(editor.getDraft(), '检查 API 文档')
  recording.start = async () => { throw new RecordingError('permission') }
  await voice.start()
  assert.deepEqual(voice.getSnapshot(), { phase: 'notice', reason: 'permission' })

  // Collapsed or whitespace-only selection, or selection while disabled, leaves the permission notice open.
  edit('检查 API 文档', { start: 2, end: 2 })
  voice.select()
  assert.deepEqual(voice.getSnapshot(), { phase: 'notice', reason: 'permission' })
  edit('检查 API 文档', { start: 2, end: 3 })
  voice.select()
  assert.deepEqual(voice.getSnapshot(), { phase: 'notice', reason: 'permission' })
  editor.disabled = true
  edit('检查 API 文档', { start: 0, end: 2 })
  voice.select()
  assert.deepEqual(voice.getSnapshot(), { phase: 'notice', reason: 'permission' })
  editor.disabled = false

  // Editing text dismisses the permission notice and keeps the untouched refinement synced.
  edit('请检查 API 文档', { start: 1, end: 1 })
  const afterEdit = voice.getSnapshot()
  assert.ok(afterEdit.phase === 'idle' && afterEdit.action?.kind === 'undo')
  voice.toggleEdit()
  assert.equal(editor.getDraft(), '请检查 A P I 文档')

  // Selecting non-blank text dismisses a permission notice and immediately offers selection refinement.
  await voice.start()
  assert.deepEqual(voice.getSnapshot(), { phase: 'notice', reason: 'permission' })
  edit('请检查 A P I 文档', { start: 0, end: 9 })
  voice.select()
  const afterSelect = voice.getSnapshot()
  assert.ok(afterSelect.phase === 'idle' && afterSelect.action?.kind === 'selection')
  await voice.apply()
  assert.equal(editor.getDraft(), 'API 文档')

  // 2. Counterpart: a retryable transcription failure keeps its audio through edits and selections.
  recording.start = async () => {}
  speech.transcribe = async () => ({ ok: false, error: { code: 'speech/failed', message: 'offline' } })
  await voice.start()
  await voice.stop()
  assert.equal(voice.getSnapshot().phase, 'notice')
  edit('请检查 API 文档！', { start: 0, end: 3 })
  voice.select()
  const stillFailed = voice.getSnapshot()
  assert.ok(stillFailed.phase === 'notice' && stillFailed.reason === 'failed')
  voice.cancel()
})

test('standby host-local providers prewarm once recording starts, and failures never block dictation', async () => {
  const { voice, editor, provider, speech, recording } = fixture()
  const prepared: string[] = []
  speech.prepare = async id => { prepared.push(id); return { ok: true, value: undefined } }

  // standby host-local waits until recording.start resolves before calling prepare.
  provider.location = 'host-local'
  provider.preparation.phase = 'standby'
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  recording.start = () => { started.resolve(); return gate.promise }
  const startWork = voice.start()
  await started.promise
  assert.deepEqual([...prepared], [])
  gate.resolve()
  await startWork
  assert.equal(voice.getSnapshot().phase, 'recording')
  assert.deepEqual(prepared, ['selected'])
  voice.cancel()

  // ready, waking, and cloud (even standby) providers never call prepare.
  recording.start = async () => {}
  for (const [location, phase] of [
    ['host-local', 'ready'],
    ['host-local', 'waking'],
    ['cloud', 'standby'],
    ['cloud', 'ready'],
  ] as const) {
    provider.location = location
    provider.preparation.phase = phase
    await voice.start()
    assert.equal(voice.getSnapshot().phase, 'recording')
    voice.cancel()
  }
  assert.deepEqual(prepared, ['selected'])

  // Failed or cancelled recording.start never calls prepare.
  provider.location = 'host-local'
  provider.preparation.phase = 'standby'
  recording.start = async () => { throw new RecordingError('permission') }
  await voice.start()
  assert.deepEqual(voice.getSnapshot(), { phase: 'notice', reason: 'permission' })
  voice.cancel()
  const cancelGate = Promise.withResolvers<void>()
  const cancelStarted = Promise.withResolvers<void>()
  recording.start = () => { cancelStarted.resolve(); return cancelGate.promise }
  const cancelledWork = voice.start()
  await cancelStarted.promise
  voice.cancel()
  cancelGate.resolve()
  await cancelledWork
  assert.deepEqual(prepared, ['selected'])

  // A rejecting prepare promise is swallowed cleanly and dictation completes.
  recording.start = async () => {}
  speech.prepare = async id => { prepared.push(id); throw new Error('warmup failed') }
  await voice.start()
  assert.equal(voice.getSnapshot().phase, 'recording')
  await voice.stop()
  assert.deepEqual(prepared, ['selected', 'selected'])
  assert.equal(voice.getSnapshot().phase, 'idle')
  assert.equal(editor.getDraft(), `前${original}后`)
})

test('stage 1 post-processing runs in raw, manual, and auto modes, restores periods across continuations, and clamps singleLine', async () => {
  const setupCaret = () => {
    const f = fixture()
    let caret = { start: 0, end: 0 }
    const baseInsert = f.editor.insertText
    f.editor.getRange = () => caret
    f.editor.insertText = (text, range) => {
      const result = baseInsert(text, range)
      if (result.kind === 'inserted') caret = { start: result.end, end: result.end }
      return result
    }
    f.edit('', caret)
    return { ...f, setCaret: (start: number, end = start) => { caret = { start, end } } }
  }

  // 1. Raw mode with inline + smartOmitPeriod: 1st sentence omits period; continuous 2nd restores 1st and keeps 2nd.
  {
    const { voice, editor, speech, runtime } = setupCaret()
    runtime.setPostProcessPlan(() => ({ smartOmitPeriod: true, sentenceSeparator: 'inline' }))
    let idx = 0
    speech.transcribe = async () => success(idx++ === 0 ? '第一句。 ' : '第二句。')
    await voice.start(); await voice.stop()
    assert.equal(editor.getDraft(), '第一句')
    await voice.start(); await voice.stop()
    assert.equal(editor.getDraft(), '第一句。第二句。')
  }

  // 2. Newline + smartOmitPeriod omits plain periods on every line, preserving ? and !.
  {
    const { voice, editor, speech, runtime } = setupCaret()
    runtime.setPostProcessPlan(() => ({ smartOmitPeriod: true, sentenceSeparator: 'newline' }))
    let idx = 0
    speech.transcribe = async () => success(idx++ === 0 ? '第一句。 真的吗？' : '第二句。')
    await voice.start(); await voice.stop()
    assert.equal(editor.getDraft(), '第一句\n真的吗？')
    await voice.start(); await voice.stop()
    assert.equal(editor.getDraft(), '第一句\n真的吗？\n第二句')
  }

  // 3. singleLine clamps newline back to inline (keeping periods on multi-sentence inline output).
  {
    const { voice, editor, speech, runtime } = setupCaret()
    editor.singleLine = true
    runtime.setPostProcessPlan(() => ({ smartOmitPeriod: true, sentenceSeparator: 'newline' }))
    let idx = 0
    speech.transcribe = async () => success(idx++ === 0 ? '第一句。' : '第二句。')
    await voice.start(); await voice.stop()
    assert.equal(editor.getDraft(), '第一句')
    await voice.start(); await voice.stop()
    assert.equal(editor.getDraft(), '第一句。第二句。')
  }

  // 4. Manual and auto refinement receive Stage 1 text, and selection polish passes selection=true.
  {
    const { voice, editor, speech, runtime, edit, setCaret } = setupCaret()
    runtime.setPostProcessPlan(() => ({ smartOmitPeriod: true, sentenceSeparator: 'inline' }))
    const seen: { text: string; trigger: string; selection?: boolean }[] = []
    editor.refinement = {
      model: 'mock',
      automatic: false,
      async refine(text, _signal, trigger, selection) {
        seen.push({ text, trigger, selection })
        return { status: 'unchanged' }
      },
    }
    speech.transcribe = async () => success('热词行为。 顺便确认。')
    await voice.start(); await voice.stop()
    assert.equal(editor.getDraft(), '热词行为。顺便确认。')
    await voice.apply()
    assert.deepEqual(seen[0], { text: '热词行为。顺便确认。', trigger: 'manual', selection: undefined })

    // Selection polish sends exact selection with selection=true without Stage 1 normalization.
    setCaret(0, 8)
    edit('保留原文。 空格', { start: 0, end: 8 })
    voice.select()
    await voice.apply()
    assert.deepEqual(seen[1], { text: '保留原文。 空格', trigger: 'manual', selection: true })
  }

  // 5. smartOmitPeriod restores the omitted period after manual polish before an immediate continuation.
  {
    const { voice, editor, speech, runtime, setCaret } = setupCaret()
    runtime.setPostProcessPlan(() => ({ smartOmitPeriod: true, sentenceSeparator: 'inline' }))
    editor.refinement = {
      model: 'Local',
      automatic: false,
      async refine(text) {
        return { status: 'polished', text: text.replace(/^嗯/, '') }
      },
    }
    speech.transcribe = async () => success('嗯第一句。')
    await voice.start(); await voice.stop()
    assert.equal(editor.getDraft(), '嗯第一句')
    await voice.apply()
    assert.equal(editor.getDraft(), '第一句')
    setCaret(editor.getDraft().length)
    speech.transcribe = async () => success('第二句。')
    await voice.start(); await voice.stop()
    assert.equal(editor.getDraft(), '第一句。第二句。')
  }
})

test('proactive glossary opens preselect:false without writing, remembers skipped terms, and accumulates with polish', async () => {
  let draft = '检查 github 和米奥林。'
  let revision = 1
  let writes = 0
  let latest: DictationAction | undefined
  const current = () => latest
  const replaceEditsCalls: { start: number; end: number; text: string }[][] = []
  const controller = createPassageRefinement(() => ({
    readDraft: () => ({ text: draft, revision }),
    replace(text, range) {
      writes++
      draft = draft.slice(0, range.start) + text + draft.slice(range.end)
      return { kind: 'applied', anchor: { draft, fragment: text, start: range.start, end: range.start + text.length, revision: ++revision } }
    },
    replaceEdits(edits) {
      writes++
      replaceEditsCalls.push([...edits])
      for (let i = edits.length - 1; i >= 0; i--) {
        draft = draft.slice(0, edits[i].start) + edits[i].text + draft.slice(edits[i].end)
      }
      const start = edits[0].start
      const end = edits.at(-1)!.end + edits.reduce((sum, e) => sum + e.text.length - (e.end - e.start), 0)
      return { kind: 'applied', anchor: { draft, fragment: draft.slice(start, end), start, end, revision: ++revision } }
    },
  }), action => { latest = action })

  // Alias-only draft: opening review causes zero writes and closing leaves toolbar quiet.
  draft = '介绍米奥林'
  controller.proactive({
    version: 'v1', label: '术语校对',
    patches: [{ start: 2, end: 5, to: 'Miorin', preselect: false, source: 'global' }],
    sourceTitle: s => `术语 · ${s}`,
  })
  assert.deepEqual(current()?.glossary, { label: '术语校对', count: 1 })
  await controller.applyGlossary()
  assert.equal(writes, 0)
  assert.equal(draft, '介绍米奥林')
  assert.equal(current()?.kind, 'redo')
  assert.ok(current()?.review)
  controller.review(false)
  assert.equal(current(), undefined, 'unadopted alias stays skipped without nagging')

  // Adding a preselect:true match elsewhere re-offers only the new match; applying accumulates both.
  draft = '检查 github，介绍米奥林'
  revision++
  controller.sync()
  controller.proactive({
    version: 'v1', label: '术语校对',
    patches: [
      { start: 3, end: 9, to: 'GitHub', preselect: true, source: 'base' },
      { start: 12, end: 15, to: 'Miorin', preselect: false, source: 'global' },
    ],
    sourceTitle: s => `术语 · ${s}`,
  })
  assert.equal(current()?.kind, 'glossary')
  assert.equal(current()?.glossary?.count, 1)
  await controller.applyGlossary()
  assert.equal(writes, 1)
  assert.equal(draft, '检查 GitHub，介绍米奥林')
  assert.equal(replaceEditsCalls.length, 0)
  assert.equal(current()?.diff?.filter(s => s.kind === 'edit').length, 2)
  assert.deepEqual(
    current()?.diff?.filter(s => s.kind === 'edit').map(s => s.steps?.[1]?.title),
    ['术语 · base', '术语 · global'],
  )

  // Outer paste longer than 32 chars strictly after the anchor keeps the ledger alive.
  controller.review(false)
  draft = `${draft} ${'长'.repeat(40)}`
  revision++
  controller.sync()
  assert.equal(current()?.kind, 'undo')

  // Selection polish inside the same interaction preserves the earlier GitHub edit.
  controller.select({ start: 0, end: 9 }, () => ({
    plan: { model: 'Polish', refine: async () => ({ status: 'polished', text: '查看 GitHub' }) },
  }))
  assert.equal(current()?.kind, 'selection')
  await controller.apply()
  assert.equal(draft, `查看 GitHub，介绍米奥林 ${'长'.repeat(40)}`)
  assert.equal(current()?.diff?.filter(s => s.kind === 'edit').some(s => s.before === 'github' && s.after === 'GitHub'), true)
  assert.equal(current()?.diff?.filter(s => s.kind === 'edit').some(s => s.before === '检查' && s.after === '查看'), true)

  // Appending after a skipped alias allows a longer replacement at the same start offset.
  controller.review(false)
  const beforeExtend = draft.indexOf('米奥林')
  draft = draft.slice(0, beforeExtend + 3) + '插件' + draft.slice(beforeExtend + 3)
  revision++
  controller.sync()
  controller.proactive({
    version: 'v1', label: '术语校对',
    patches: [{ start: beforeExtend, end: beforeExtend + 5, to: 'Miorin Plugin', preselect: true, source: 'global' }],
    sourceTitle: s => `术语 · ${s}`,
  })
  assert.equal(current()?.glossary?.count, 1)
  await controller.applyGlossary()
  assert.ok(draft.includes('Miorin Plugin'))
})

test('projectComposerDraft keeps real text-ref characters as protected ranges and aligns chip/quote labels', () => {
  const mkNode = (tag: string, attrs: Record<string, string>, children: unknown[] = [], text = '') => ({
    nodeType: 1, tagName: tag, previousSibling: null as unknown, nextSibling: null as unknown,
    childNodes: children, textContent: text,
    matches: (sel: string) => sel.split(',').some(part => {
      const m = part.trim().match(/^\[([^=\]]+)(?:=([^\]]+))?\]$/)
      return m ? (m[2] !== undefined ? attrs[m[1]] === m[2] : Object.hasOwn(attrs, m[1])) : false
    }),
  })
  const mkText = (value: string) => ({ nodeType: 3, nodeValue: value, previousSibling: null as unknown, nextSibling: null as unknown })
  const chip = mkNode('SPAN', { 'data-composer-chip': '' }, [], '@file')
  const quote = mkNode('SPAN', { 'data-composer-quote': '' }, [], 'quoted summary')
  const ref = mkNode('SPAN', { 'data-composer-text-ref': '' }, [], 'docs/a.ts')
  const p = mkNode('P', {}, [mkText('看 '), chip, mkText(' '), quote, mkText(' '), ref])
  const editor = {
    isContentEditable: true,
    hasAttribute: () => false,
    childNodes: [p],
  } as unknown as HTMLElement
  const projected = projectComposerDraft(editor, {
    draft: '看 @file > quoted text docs/a.ts',
    draftRev: 4,
    phase: 'plain',
    occurrences: [{ offset: 2, length: 5, clipboardText: '@file', label: 'file.ts' }],
  })
  assert.deepEqual(projected, {
    text: '看 \ufffc \ufffc docs/a.ts',
    revision: 4,
    chips: ['file.ts', 'quoted summary'],
    protectedRanges: [{ start: 6, end: 15 }],
  })
  const before = [{ kind: 'same' as const, text: '看 \ufffc ' }, { kind: 'edit' as const, before: 'github', after: 'GitHub', restored: true }]
  const after = [{ kind: 'same' as const, text: '看 \ufffc ' }, { kind: 'edit' as const, before: 'github', after: 'GitHub', restored: false }]
  assert.deepEqual(planPlainEdits(before, after, 0, '看 \ufffc github'), [{ start: 4, end: 10, text: 'GitHub' }])
})

test('createVoiceDictation applies proactive glossary without editor refinement and preserves review across sync', async () => {
  const runtime = new VoiceRuntime(() => { throw new Error('no capture') })
  runtime.attachGlossary({
    subscribe: () => () => {},
    match({ text }) {
      const patches = []
      const gh = text.indexOf('github')
      if (gh >= 0) patches.push({ start: gh, end: gh + 6, to: 'GitHub', preselect: true, source: 'base' })
      const mi = text.indexOf('米奥林')
      if (mi >= 0) patches.push({ start: mi, end: mi + 3, to: 'Miorin', preselect: false, source: 'global' })
      return patches.length ? { version: 'v1', label: '术语校对', patches, sourceTitle: s => `术语 · ${s}` } : undefined
    },
  })
  let draft = '检查 github 和米奥林'
  const dictation = createVoiceDictation(runtime, () => ({
    getDraft: () => draft,
    getRange: () => ({ start: draft.length, end: draft.length }),
    insertText(text, range) {
      const next = insertTranscript(draft, text, range)
      if (next.kind === 'inserted') draft = next.text
      return next
    },
  }))
  const action = () => {
    const snap = dictation.getSnapshot()
    return snap.phase === 'idle' ? snap.action : undefined
  }
  const stop = dictation.subscribe(() => {})
  try {
    dictation.sync()
    assert.equal(action()?.kind, 'glossary')
    await dictation.applyGlossary()
    assert.equal(draft, '检查 GitHub 和米奥林')
    assert.ok(action()?.review)
    dictation.toggleEdit(2)
    assert.equal(draft, '检查 GitHub 和Miorin')
    dictation.sync()
    assert.ok(action()?.review)
    dictation.review(false)
    dictation.sync()
    assert.equal(action()?.kind, 'undo')
  } finally {
    stop()
  }
})
