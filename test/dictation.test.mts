import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createRefinementStore, createVoiceDictation, insertTranscript, trackTranscription, type SpeechTranscript } from '../dist/index.js'

const ticket = 'a'.repeat(64)
const original = '  do not do it  '
const raw = { text: original, audioSeconds: 1, inferenceSeconds: 0.1, dictationRetry: ticket }
const refined = { text: '提交', dictationAdvisories: [{ before: 'not', after: '' }] }
const request = { providerId: 'qwen3-asr-1.7b', language: 'auto', audioBase64: 'AQ==' }
const range = { start: 4, end: 5 }

test('opt-in local review retains only the exact accepted text, without an empty undo step or retry ticket', async t => {
  const editor = {}, accepted = { start: 3, end: 5, revision: 1 }
  const pending = trackTranscription({ retainText: true })
  const plain = { ok: true, value: { text: '绘画' } }
  const store = createRefinementStore({
    revision: () => 1, replace: () => assert.fail('no edit'), retainText: true,
    finalize: async (_editor, before, result) => { assert.equal(result, before); return result },
  }, async () => Response.json(plain.value))
  await pending.transcribe({}, t.signal, async () => plain)
  store.accept(editor, accepted, pending.take('绘画'))
  const unchanged = store.read(editor)!
  assert.ok('showing' in unchanged && unchanged.original === unchanged.refined)
  store.toggle(editor, unchanged)
  assert.equal(store.read(editor), unchanged)
  await pending.transcribe({}, t.signal, async () => plain)
  assert.equal(pending.take('另一个词'), undefined)
  store.publish(editor, { ...accepted, ticket, text: '绘画' })
  const retry = store.read(editor)!
  assert.ok('ticket' in retry)
  await store.retry(editor, retry)
  assert.deepEqual(store.read(editor), unchanged)
})

test('local review checks for a newer recording or edit after the final asynchronous step', async () => {
  for (const event of ['recording', 'edit', 'ok']) {
    const editor = {}
    let started!: () => void, resolve!: (text: string) => void
    const ready = new Promise<void>(done => { started = done })
    const finish = new Promise<string>(done => { resolve = done })
    let revision = 1, draft = '绘画'
    const store = createRefinementStore<object, number>({
      revision: () => revision,
      replace: (_editor, { start, end }, text) => { draft = text; return { start, end, revision: ++revision } },
      finalize: async () => { started(); return finish },
    }, async () => Response.json({ text: draft }))
    const retry = { start: 0, end: 2, revision, text: draft, ticket }
    store.publish(editor, retry)
    const work = store.retry(editor, retry)
    await ready
    if (event === 'recording') store.publish(editor)
    if (event === 'edit') revision++
    resolve('会话')
    await work
    assert.equal(draft, event === 'ok' ? '会话' : '绘画')
    if (event !== 'ok') assert.equal(store.read(editor), undefined)
  }
})

function editor(initial = 'leftXright', maxLength?: number) {
  let draft = initial
  let writes = 0
  const overflows: number[] = []
  const voice = createVoiceDictation({
    getDraft: () => draft,
    maxLength,
    onOverflow: over => overflows.push(over),
    insertText(text, options) {
      const result = insertTranscript(draft, text, options.range ?? range, maxLength, options)
      if (result.kind === 'inserted') {
        draft = result.text
        writes++
      }
      return result
    },
  })
  return { voice, overflows, read: () => draft, writes: () => writes, edit(text: string) { draft = text; voice.sync() } }
}

function browser(t: TestContext, send: (url: URL, init: RequestInit) => Promise<Response>) {
  Object.defineProperty(globalThis, 'document', { value: { baseURI: 'https://example.invalid/dsh/' }, configurable: true })
  t.after(() => { Reflect.deleteProperty(globalThis, 'document') })
  return t.mock.method(globalThis, 'fetch', send)
}

function speech(value: SpeechTranscript) {
  return { transcribe: async () => ({ ok: true as const, value }) }
}

test('manual refinement submits only the exact transcript, while insertion and history own boundary spaces', async t => {
  const { voice, read } = editor()
  const actions: (string | undefined)[] = []
  const stop = voice.subscribe(() => actions.push(voice.getSnapshot()?.kind))
  const fetch = browser(t, async (url, init) => {
    assert.equal(url.pathname, '/dsh/api/dictation-refine/retry')
    assert.deepEqual(JSON.parse(String(init.body)), { ticket, text: original })
    return Response.json(refined)
  })
  await voice.transcribe(speech(raw), request, t.signal)
  assert.equal(voice.getSnapshot(), undefined)
  voice.insert(original.trim(), { range })
  assert.equal(read(), 'left do not do it right')
  const work = voice.apply()
  assert.equal(voice.getSnapshot()?.kind, 'busy')
  await voice.apply()
  await work
  assert.equal(read(), 'left提交right')
  assert.deepEqual(voice.getSnapshot(), { kind: 'undo', warning: true })
  await voice.apply()
  assert.equal(read(), 'left do not do it right')
  await voice.apply()
  assert.equal(read(), 'left提交right')
  assert.equal(fetch.mock.callCount(), 1)
  stop()
  voice.clear()
  assert.deepEqual(actions, ['refine', 'busy', 'undo', 'redo', 'undo'])
})

test('only an accepted full transcript binds the action, including after a conflict', async t => {
  const { voice, read, edit } = editor('满了', 6)
  const value = { ...raw, text: '五个字测试' }
  await voice.transcribe(speech(value), request, t.signal)
  assert.equal(voice.insert(value.text).kind, 'overflow')
  assert.equal(voice.getSnapshot(), undefined)
  edit('新')
  voice.insert(value.text)
  assert.equal(read(), '新五个字测试')
  assert.equal(voice.getSnapshot()?.kind, 'refine')
  edit('满了')
  assert.equal(voice.getSnapshot(), undefined)
  await voice.transcribe(speech(value), request, t.signal)
  voice.insert(value.text, { truncate: true })
  assert.equal(read(), '满了五个字测')
  assert.equal(voice.getSnapshot(), undefined)
  edit('')
  voice.insert(value.text)
  assert.equal(voice.getSnapshot(), undefined)
})

test('automatic refinement respects length limits and only offers reversible changes', async t => {
  for (const max of [5, 30]) {
    const { voice, read } = editor('前文', max)
    await voice.transcribe(speech({ ...refined, audioSeconds: 1, inferenceSeconds: 1, dictationOriginal: original }), request, t.signal)
    voice.insert(refined.text)
    assert.deepEqual(voice.getSnapshot(), max === 5
      ? { kind: 'warning', warning: true, items: refined.dictationAdvisories }
      : { kind: 'undo', warning: true })
    await voice.apply()
    assert.equal(read(), max === 5 ? '前文提交' : '前文do not do it')
  }
})

test('edits, teardown and new recordings revoke pending manual changes even if the draft returns to its prior text', async t => {
  let resolve!: (value: Response) => void
  const response = new Promise<Response>(done => { resolve = done })
  const signals: AbortSignal[] = []
  browser(t, async (_url, init) => { signals.push(init.signal!); return response })
  const work = []
  for (const event of ['edit', 'clear', 'next']) {
    const { voice, read, edit, writes } = editor()
    await voice.transcribe(speech(raw), request, t.signal)
    voice.insert(original)
    const before = read()
    work.push(voice.apply().then(() => {
      assert.equal(read(), before)
      assert.equal(writes(), 1)
      assert.equal(voice.getSnapshot(), undefined)
    }))
    if (event === 'edit') { edit('changed'); edit(before) }
    if (event === 'clear') voice.clear()
    if (event === 'next') await voice.transcribe(speech(raw), request, t.signal)
  }
  assert.equal(signals.length, 3)
  assert.ok(signals.every(signal => signal.aborted))
  resolve(Response.json(refined))
  await Promise.all(work)
})

test('failed refinement is retryable, expired tickets, unchanged and oversized results never rewrite the draft', async t => {
  let response: Response
  browser(t, async () => response)
  const oversized = Response.json({ text: '长'.repeat(40) })
  for (const final of [new Response(null, { status: 409 }), Response.json({ text: original }), oversized]) {
    const { voice, read, writes, overflows } = editor('前文', 20)
    await voice.transcribe(speech(raw), request, t.signal)
    voice.insert(original)
    for (response of [new Response(null, { status: 503 }), Response.json({ text: ' ' }), final]) {
      await voice.apply()
      assert.equal(voice.getSnapshot()?.kind, response === final ? undefined : 'failed')
      assert.equal(read(), '前文do not do it')
      assert.equal(writes(), 1)
    }
    assert.deepEqual(overflows, final === oversized ? [22] : [])
  }
})

test('explicit non-Qwen engines use the owner route once and only fall back before recognition', async t => {
  const { voice } = editor()
  const other = { ...request, providerId: 'sensevoice-local' }
  let status = 200
  browser(t, async (url, init) => {
    assert.equal(url.pathname, '/dsh/api/dictation-refine/transcribe')
    assert.deepEqual(JSON.parse(String(init.body)), other)
    if (status === 200) return Response.json({ ok: true, value: raw })
    if (status === 201) return Response.json({ ok: true, value: { text: false } })
    if (status === 0) throw Error('network')
    return new Response(null, { status })
  })
  const native = { transcribe: t.mock.fn(speech(raw).transcribe) }
  await voice.transcribe(native, other, t.signal)
  voice.insert(original)
  assert.equal(voice.getSnapshot()?.kind, 'refine')
  status = 201
  await assert.rejects(voice.transcribe(native, other, t.signal), /Invalid transcription response/)
  for (status of [503, 0]) await assert.rejects(voice.transcribe(native, other, t.signal), /503|network/)
  assert.equal(native.transcribe.mock.callCount(), 0)
  for (status of [204, 403, 404]) await voice.transcribe(native, other, t.signal)
  assert.equal(native.transcribe.mock.callCount(), 3)
})
