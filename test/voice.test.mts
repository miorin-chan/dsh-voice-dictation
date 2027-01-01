import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  Recording, VoiceRuntime, connectVoice, createPassageRefinement, encodeAudioBase64, encodeWave, type DictationAction, type SpeechRemote, type VoiceContext,
} from '../dist/index.js'
import { createRefinementControls, createVoiceControls, refinementMessages, voiceMessages } from '../dist/react.js'

test('encodeWave writes 16 kHz mono PCM16 with a RIFF header and clamped samples', () => {
  for (const samples of [[], [-2.5, -1, -0.25, 0, 0.25, 0.5, 1, 3.2]]) {
    const wave = encodeWave(new Float32Array(samples))
    const view = new DataView(wave.buffer, wave.byteOffset, wave.byteLength)
    const ascii = (start: number, end: number) => new TextDecoder().decode(wave.subarray(start, end))
    assert.equal(wave.byteLength, 44 + samples.length * 2)
    assert.deepEqual([ascii(0, 4), ascii(8, 16), ascii(36, 40)], ['RIFF', 'WAVEfmt ', 'data'])
    assert.equal(view.getUint32(4, true), wave.byteLength - 8)
    assert.equal(view.getUint32(16, true), 16, 'format chunk size')
    assert.equal(view.getUint16(20, true), 1, 'PCM')
    assert.equal(view.getUint16(22, true), 1, 'channels')
    assert.equal(view.getUint32(24, true), 16000, 'sample rate')
    assert.equal(view.getUint32(28, true), 32000, 'byte rate')
    assert.equal(view.getUint16(32, true), 2, 'block size')
    assert.equal(view.getUint16(34, true), 16, 'bits per sample')
    assert.equal(view.getUint32(40, true), samples.length * 2)
    assert.deepEqual(samples.map((_, index) => view.getInt16(44 + index * 2, true)),
      samples.length ? [-32768, -32768, -8192, 0, 8192, 16384, 32767, 32767] : [])
    assert.deepEqual(new Uint8Array(Buffer.from(encodeAudioBase64(wave), 'base64')), wave)
  }
})

const catalog = {
  providers: [], selection: { providerId: 'local', language: 'auto' }, maxAudioBytes: 1024, maxDurationSeconds: 60,
}
const speech: SpeechRemote = {
  catalog: async () => ({ ok: true, value: catalog }),
  transcribe: async () => ({ ok: true, value: { text: 'hello', audioSeconds: 1, inferenceSeconds: 0.2 } }),
}
const unavailable = { ok: false, error: { code: 'unavailable', message: 'Voice input is unavailable' } }

test('VoiceRuntime forwards to the attached service and reports unavailable without one', async () => {
  const runtime = new VoiceRuntime()
  const { signal } = new AbortController()
  const seen: unknown[] = []
  let notifications = 0
  const unsubscribe = runtime.subscribe(() => { notifications++ })
  assert.ok(runtime.createRecording() instanceof Recording)
  assert.deepEqual(await runtime.catalog(), unavailable)
  assert.deepEqual(await runtime.transcribe({ audioBase64: 'AA==' }), unavailable)
  assert.doesNotThrow(() => runtime.prepare('local'))

  const prepared: string[] = []
  const service: SpeechRemote = { ...speech, transcribe: (...args) => { seen.push(args); return speech.transcribe(...args) } }
  runtime.attach(service)
  assert.doesNotThrow(() => runtime.prepare('local'))
  service.prepare = async id => { prepared.push(id); return { ok: true, value: undefined } }
  runtime.prepare('local')
  service.prepare = () => { throw new Error('sync failure') }
  assert.doesNotThrow(() => runtime.prepare('local'))
  assert.deepEqual(prepared, ['local'])
  assert.deepEqual(await runtime.catalog(), { ok: true, value: catalog })
  assert.equal((await runtime.transcribe({ audioBase64: 'AA==' }, signal)).ok, true)
  assert.deepEqual(seen, [[{ audioBase64: 'AA==' }, signal]])

  runtime.detach({ ...service })
  assert.equal(runtime.getSnapshot().available, true, 'another service cannot detach this one')
  runtime.detach(service)
  assert.equal(runtime.getSnapshot().available, false)
  assert.equal(notifications, 2)
  unsubscribe()
})

/** Services mount and unmount as in Cordis: each `inject` scope runs its cleanups on unmount. */
function host() {
  const services: Record<string, unknown> = {}
  const mounts = new Map<string, (scope: VoiceContext) => void>()
  const calls: unknown[][] = []
  function scope() {
    const cleanups: (() => void)[] = []
    const ctx: VoiceContext = {
      get: name => services[name],
      serial: async (...args) => { calls.push(args); return undefined },
      inject([name], mount) { mounts.set(name, mount) },
      effect(run) { cleanups.push(run()) },
    }
    return { ctx, dispose: () => { for (const cleanup of cleanups) cleanup() } }
  }
  return {
    ...scope(), calls,
    mount(name: string, provided: Record<string, unknown>) {
      Object.assign(services, provided)
      const child = scope()
      mounts.get(name)!(child.ctx)
      return child.dispose
    },
  }
}

test('connectVoice follows the speech service, whichever way the host exposes it', async () => {
  const { ctx, mount } = host()
  const runtime = connectVoice(ctx)
  for (const services of [
    { 'remote.speech': speech },
    { 'remote.speech': undefined, remote: { speech } },
  ]) {
    assert.equal(runtime.getSnapshot().available, false)
    const unmount = mount('remote.speech', services)
    assert.deepEqual(await runtime.catalog(), { ok: true, value: catalog })
    unmount()
  }
  assert.equal(runtime.getSnapshot().available, false)
  mount('remote.speech', { 'remote.speech': { catalog: speech.catalog }, remote: undefined })
  assert.equal(runtime.getSnapshot().available, false, 'an incomplete service is ignored')
})

test('connectVoice opens the voice bundle settings while navigation is available', () => {
  const { ctx, mount } = host()
  const runtime = connectVoice(ctx)
  const opened: string[] = []
  mount('pluginNavigation', { pluginNavigation: {} })
  assert.equal(runtime.getSnapshot().canOpenSettings, false, 'navigation without openBundle is ignored')
  const unmount = mount('pluginNavigation', { pluginNavigation: { openBundle: (id: string) => opened.push(id) } })
  assert.equal(runtime.getSnapshot().canOpenSettings, true)
  runtime.openSettings()
  unmount()
  runtime.openSettings()
  assert.deepEqual(opened, ['@deepseek-ai/dsh-experimental-voice-input-bundle'])
  assert.equal(runtime.getSnapshot().canOpenSettings, false)
})

test('connectVoice reads the refinement plan and optional draft glossary until its context is disposed', async () => {
  const { ctx, calls, dispose, mount } = host()
  const runtime = connectVoice(ctx)
  const { signal } = new AbortController()
  assert.equal(await runtime.refinementPlan?.('session', signal, 'workspace'), undefined)
  assert.deepEqual(calls, [['miorin/dictation-refine/plan', 'session', signal, 'workspace']])
  let notified = 0
  let listener: (() => void) | undefined
  const unsub = runtime.subscribe(() => { notified++ })
  const glossary = {
    subscribe(fn: () => void) { listener = fn; return () => { if (listener === fn) listener = undefined } },
    match: () => undefined,
  }
  const unmount = mount('miorinDraftGlossary', { miorinDraftGlossary: glossary })
  assert.equal(runtime.glossary, glossary)
  assert.equal(notified, 1)
  listener?.()
  assert.equal(notified, 2)
  unmount()
  assert.equal(runtime.glossary, undefined)
  assert.equal(listener, undefined)
  unsub()
  dispose()
  assert.equal(runtime.refinementPlan, undefined)
})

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

interface ControlNode { props: Record<string, unknown>; children: ControlNode[] }

function refinementControl(action: DictationAction, locale: string) {
  const { RefinementControls } = createRefinementControls({
    useState: () => [undefined, () => {}],
    createElement: (_: unknown, props: unknown, ...children: unknown[]) => ({ props: props ?? {}, children }),
  } as never, {} as never, child => child as never)
  const tree = RefinementControls({
    action, apply() {}, toggle() {}, review() {}, editor: () => null, messages: refinementMessages(locale),
  }) as unknown as ControlNode
  const [,, tooltip, status] = tree.children
  const [button] = tooltip.children
  return { tooltip, status, button, labels: [tooltip.props.label, button.props['aria-label'], status.children[0]] }
}

test('glossary triggers standalone or beside compare without distinguishing interaction mode', () => {
  const calls: string[] = []
  const { RefinementControls } = createRefinementControls({
    useState: () => [undefined, () => {}],
    createElement: (_: unknown, props: unknown, ...children: unknown[]) => ({ props: props ?? {}, children }),
  } as never, {} as never, child => child as never)
  const solo = RefinementControls({
    action: { kind: 'glossary', model: '术语校对', original: '', items: [], glossary: { label: '术语校对', count: 2 } },
    apply() { calls.push('apply') }, applyGlossary() { calls.push('glossary') },
    toggle() {}, review() {}, editor: () => null, messages: refinementMessages('zh'),
  }) as unknown as ControlNode
  const soloTip = solo.children[2]
  const soloButton = soloTip.children[0]
  assert.equal(soloTip.props.label, '术语校对 · 2')
  assert.equal(soloButton.props['data-voice-action'], 'glossary')
  ;(soloButton.props.onClick as () => void)()
  assert.deepEqual(calls, ['glossary'])

  const paired = RefinementControls({
    action: {
      kind: 'undo', model: 'model', original: 'a', items: [],
      diff: [{ kind: 'edit', before: 'a', after: 'A', restored: false }],
      glossary: { label: '术语校对', count: 1 },
    },
    apply() { calls.push('apply') }, applyGlossary() { calls.push('glossary') },
    toggle() {}, review() {}, editor: () => null, messages: refinementMessages('zh'),
  }) as unknown as ControlNode
  const glossaryTip = paired.children[0]
  const compareTip = paired.children[2]
  assert.equal(glossaryTip.props.label, '术语校对 · 1')
  assert.equal(glossaryTip.children[0].props['data-voice-action'], 'glossary')
  assert.equal(compareTip.children[0].props['data-voice-action'], 'compare')
})

test('reference counts are separate, omit zeros and label only automatic continuations as maxima', () => {
  const base = { kind: 'unchanged' as const, model: 'test', original: 'A', items: [] }
  for (const [counts, suffix] of [
    [{}, ''],
    [{ termCount: 0, exampleCount: 0, countsPerSegment: true }, ''],
    [{ termCount: 3, exampleCount: 0 }, ' · 术语 3'],
    [{ termCount: 0, exampleCount: 1 }, ' · 例句 1'],
    [{ termCount: 3, exampleCount: 1 }, ' · 术语 3 · 例句 1'],
    [{ termCount: 3, countsPerSegment: true }, ' · 每段最多 · 术语 3'],
    [{ exampleCount: 1, countsPerSegment: true }, ' · 每段最多 · 例句 1'],
    [{ termCount: 3, exampleCount: 1, countsPerSegment: true }, ' · 每段最多 · 术语 3 · 例句 1'],
  ] as const) {
    const { labels } = refinementControl({ ...base, ...counts }, 'zh')
    for (const label of labels) assert.equal(label, `原文未改动 · test${suffix}`)
  }
  for (const locale of ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru']) {
    const m = refinementMessages(locale)
    const { labels } = refinementControl({
      ...base, kind: 'undo', diff: [{ kind: 'edit', before: 'A', after: 'B', restored: false }],
      review: { head: '', tail: '' }, termCount: 3, exampleCount: 1, countsPerSegment: true,
    }, locale)
    for (const label of labels) assert.equal(label, `${m.done} · ${m.maxPerSegment} · ${m.termsIncluded} 3 · ${m.examplesIncluded} 1`)
  }
})

test('refinement notices use the existing button, tooltip and accessible status with or without edits', () => {
  const notice = 'Une étape a été ignorée.'
  for (const kind of ['unchanged', 'undo', 'redo'] as const) {
    for (const show of [true, false]) {
      const { tooltip, status, button, labels } = refinementControl({
        kind, model: 'test', original: 'A', items: [], notice: show ? notice : undefined,
        diff: kind === 'unchanged' ? undefined : [{ kind: 'edit', before: 'A', after: 'B', restored: kind === 'redo' }],
        review: kind === 'redo' ? { head: '', tail: '' } : undefined,
      }, 'fr')
      const [icon] = button.children
      assert.equal(tooltip.props.openOnClick, kind === 'unchanged')
      assert.equal(status.props.role, 'status')
      for (const label of labels) {
        assert.equal(String(label).includes(notice), show)
      }
      assert.equal(icon.children.some(child => child && child.props['data-voice-warning'] === ''), show)
    }
  }
})

test('the action summarizes only active positioned warnings, including intermediate snapshots', () => {
  interface Node { props: Record<string, unknown>; children: Node[] }
  const { RefinementControls } = createRefinementControls({
    useState: () => [undefined, () => {}],
    createElement: (_: unknown, props: unknown, ...children: unknown[]) => ({ props: props ?? {}, children }),
  } as never, {} as never, child => child as never)
  const messages = refinementMessages('zh')
  const warn = (message: string) => ({ severity: 'warn' as const, message })
  const risk = '先别提交 → 先提交'
  const summary = (activeStep: number, extra: string[] = [], positioned = true) => {
    const tree = RefinementControls({
      action: {
        kind: 'undo', model: 'test', original: 'A P I 先别提交', items: [{ before: '先别提交', after: '先提交' }],
        diff: [
          { kind: 'edit', restored: false, before: 'A P I', after: 'API', advisories: extra.map(warn) },
          { kind: 'edit', restored: activeStep === 0, before: ' 先别提交', after: '先提交', activeStep,
            steps: [
              { nodeId: null, morphismId: null, text: ' 先别提交' },
              { nodeId: 'trim', morphismId: 'trim', text: '先别提交' },
              { nodeId: 'rewrite', morphismId: 'rewrite', text: '先提交' },
            ],
            advisories: positioned ? [{ ...warn(risk), stepIndex: 2 }, { severity: 'info', message: 'info' }] : [],
          },
        ],
      },
      apply() {}, toggle() {}, review() {}, editor: () => null, messages,
    }) as unknown as Node
    const tooltip = tree.children[2], button = tooltip.children[0]
    const hint = String(tooltip.props.label)
    assert.equal(String(button.props['aria-label']), hint.replaceAll('\n', ' · '))
    const dot = button.children[0].children.some(node => node && node.props['data-voice-warning'] === '')
    assert.equal(dot, hint.includes(messages.warning))
    return hint.split('\n').slice(1)
  }
  assert.deepEqual(summary(2), [risk])
  assert.deepEqual(summary(1), [], 'undo the step that introduced the risk')
  assert.deepEqual(summary(0), [], 'the unrelated API edit remains in the draft')
  assert.deepEqual(summary(2, ['a', 'a', 'b', 'c', 'd']), ['a', 'b', 'c'])
  assert.deepEqual(summary(0, ['a']), ['a'])
  assert.deepEqual(summary(2, [], false), [risk], 'without positioned warnings use the provider summary')
})

test('review names each model and third-party step from the segment that produced it', () => {
  interface Node { props: Record<string, unknown>; children: Node[] }
  let index = 0
  const { RefinementControls } = createRefinementControls({
    useState: () => [{ index, left: 0, bottom: 0 }], useRef: () => ({}), useLayoutEffect() {}, useEffect() {},
    createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props: props ?? {}, children }),
  } as never, {} as never, child => child as never)
  const edit = (title: string, extra = false, activeStep = extra ? 2 : 1) => ({
    kind: 'edit' as const, before: 'a', after: extra ? 'A。' : 'A', restored: false,
    activeStep, advisories: extra ? [{ severity: 'warn' as const, message: 'check punctuation', stepIndex: 2 }] : [],
    steps: [
      { nodeId: null, morphismId: null, text: 'a' },
      { nodeId: 'step', morphismId: 'rewrite', title, text: 'A' },
      ...extra ? [{ nodeId: 'stop', morphismId: 'punctuation', title: '句末标点', text: 'A。' }] : [],
    ],
  })
  const bubble = (...diff: ReturnType<typeof edit>[]) => {
    const tree = RefinementControls({
      action: { kind: 'undo', model: 'latest', original: 'a', items: [], diff, review: { head: '', tail: '' } },
      apply() {}, toggle() {}, review() {}, editor: () => ({} as HTMLElement), messages: refinementMessages('zh'),
    }) as unknown as Node
    const overlay = tree.children.at(-1)! as Node & { type: (props: Node['props']) => Node }
    const tooltip = overlay.type(overlay.props).children.find(child => child?.props?.role === 'tooltip')
    return JSON.stringify(tooltip?.children)
  }
  assert.match(bubble(edit('first')), /first/, 'single edit always names its source')
  assert.match(bubble(edit('first'), edit('second')), /first/)
  index = 1
  assert.match(bubble(edit('first'), edit('second')), /second/)
  const compound = bubble(edit('first'), edit('second', true))
  assert.match(compound, /原文.*second.*句末标点.*check punctuation/)
  assert.doesNotMatch(compound, /first|latest/)
  assert.doesNotMatch(bubble(edit('first'), edit('second', true, 1)), /check punctuation/)
})

test('RefinementReview mirrors editor geometry, overflow, wrapping and DSH file-diff tokens', t => {
  interface VNode { type: unknown; props: Record<string, unknown>; children: unknown[] }
  const layout: (() => void | (() => void))[] = []
  let refBox: { current: unknown } | undefined
  const stubReact = {
    Fragment: Symbol('Fragment'),
    useState: (initial?: unknown) => [initial, () => {}],
    useRef: (initial: unknown) => (refBox = { current: initial }),
    useEffect() {},
    useLayoutEffect: (setup: () => void | (() => void)) => { layout.push(setup) },
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
      type, props: props ?? {}, children: children.flat(Infinity),
    }),
  }
  const noop = () => null
  const { RefinementControls } = createRefinementControls(stubReact as never, {
    Button: noop, Tooltip: noop, StateDot: noop,
    IconCheckOutlineRegular: noop, IconRefreshOutlineRegular: noop, IconSparkleRegular: noop,
  } as never, child => child as never)

  const prevComputed = globalThis.getComputedStyle
  t.after(() => { globalThis.getComputedStyle = prevComputed })
  const mount = (computed: Record<string, string>, editorRect: { left: number; top: number; right: number; width: number },
    parentRect: { left: number; top: number; right: number }, tail = '') => {
    layout.length = 0
    const parent = { clientLeft: 0, clientTop: 0, scrollLeft: 0, scrollTop: 0, getBoundingClientRect: () => parentRect }
    const editor = {
      style: { opacity: '', minHeight: '' }, offsetLeft: Math.round(editorRect.left - parentRect.left),
      offsetTop: Math.round(editorRect.top - parentRect.top), offsetWidth: Math.round(editorRect.width), scrollTop: 18,
      parentElement: parent, offsetParent: parent, contains: () => true,
      ownerDocument: { activeElement: null, body: null }, getBoundingClientRect: () => editorRect,
    }
    const node = {
      style: {} as Record<string, string>, offsetParent: parent, scrollTop: 0,
      querySelector: () => null, getBoundingClientRect: () => ({ height: 36.5 }),
    }
    globalThis.getComputedStyle = (() => computed) as unknown as typeof getComputedStyle
    const tree = RefinementControls({
      action: {
        kind: 'undo', model: 'test', original: '嗯，绘画', items: [],
        diff: [
          { kind: 'edit', before: '嗯，', after: '', restored: false },
          { kind: 'edit', before: '绘画', after: '会话', restored: false },
          { kind: 'edit', before: '保留', after: '改写', restored: true },
        ],
        review: { head: '', tail },
      },
      apply() {}, toggle() {}, review() {}, editor: () => editor as never, messages: refinementMessages('zh'),
    }) as unknown as VNode
    const reviewEl = tree.children.find((c): c is VNode => !!c && typeof c === 'object' && typeof (c as VNode).type === 'function' && (c as VNode).type !== noop)!
    const rendered = (reviewEl.type as (props: Record<string, unknown>) => VNode)(reviewEl.props)
    refBox!.current = node
    const cleanup = layout[0]()
    return { rendered, editor, node, cleanup }
  }

  // Native composer: fills offsetParent on a fractional Retina width without creating a scroll box or rounding up.
  const native = mount(
    { overflowY: 'visible', wordBreak: 'break-word', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', padding: '4px 8px 0px 14px' },
    { left: 20, top: 10, right: 716.5, width: 696.5 },
    { left: 20, top: 10, right: 716.5 },
    '\n',
  )
  assert.equal(native.node.style.left, '0')
  assert.equal(native.node.style.right, '0')
  assert.equal(native.node.style.width, 'auto')
  assert.equal(native.node.style.top, '0px')
  assert.equal(native.node.style.overflowX, 'clip')
  assert.equal(native.node.style.overflowY, 'visible')
  assert.equal(native.editor.style.minHeight, '36.5px')
  assert.equal(native.node.scrollTop, 0)
  const passage = native.rendered.children.find((c): c is VNode => !!c && typeof c === 'object' && 'data-voice-aim' in (c as VNode).props)!
  const spans = passage.children.filter((c): c is VNode => !!c && typeof c === 'object' && (c as VNode).type === 'span')
  assert.equal((spans[0].props.style as Record<string, string>).color, 'var(--dsw-alias-file-diff-deleted-marker)')
  assert.equal((spans[0].props.style as Record<string, string>).background, 'var(--dsw-alias-file-diff-deleted-bg)')
  assert.equal((spans[1].props.style as Record<string, string>).color, 'var(--dsw-alias-file-diff-added-marker)')
  assert.equal((spans[1].props.style as Record<string, string>).background, 'var(--dsw-alias-file-diff-added-bg)')
  assert.equal((spans[2].props.style as Record<string, string>).textDecoration, 'underline dashed var(--dsw-alias-label-secondary)')
  assert.ok(native.rendered.children.some(c => !!c && typeof c === 'object' && (c as VNode).type === 'br'))
  native.cleanup?.()
  assert.equal(native.editor.style.minHeight, '')

  // Inset textarea: keeps sub-pixel coordinates, textarea wrap rules, vertical scroll sync and hidden horizontal overflow.
  const textarea = mount(
    { overflowY: 'auto', wordBreak: 'normal', overflowWrap: 'break-word', whiteSpace: 'pre-wrap' },
    { left: 48.5, top: 22.5, right: 745, width: 696.5 },
    { left: 20, top: 10, right: 760 },
  )
  assert.equal(textarea.node.style.left, '28.5px')
  assert.equal(textarea.node.style.top, '12.5px')
  assert.equal(textarea.node.style.width, '696.5px')
  assert.equal(textarea.node.style.overflowX, 'hidden')
  assert.equal(textarea.node.style.overflowY, 'auto')
  assert.equal(textarea.node.style.wordBreak, 'normal')
  assert.equal(textarea.node.style.overflowWrap, 'break-word')
  assert.equal(textarea.node.scrollTop, 18)
  textarea.node.scrollTop = 42
  textarea.cleanup?.()
  assert.equal(textarea.editor.scrollTop, 42)
})

test('reviewed text announces and accepts a click, while an edit only switches itself', () => {
  interface VNode { type: unknown; props: Record<string, (event?: unknown) => void>; children: VNode[] }
  const calls: unknown[] = []
  const { RefinementControls } = createRefinementControls({
    useState: (initial: unknown) => [initial, (aim: unknown) => { calls.push(['aim', aim]) }],
    useRef: () => ({}), useLayoutEffect() {}, useEffect() {},
    createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props: props ?? {}, children: children.flat() }),
  } as never, {} as never, child => child as never)
  /** Point, press and click on the plain text or on the edit, bubbling as the browser would. */
  const click = (on: 'text' | 'edit', disabled = false) => {
    calls.length = 0
    const tree = RefinementControls({
      action: {
        kind: 'undo', model: 'test', original: '绘画', items: [], review: { head: '打开', tail: '' },
        diff: [{ kind: 'edit', before: '绘画', after: '会话', restored: false }],
      },
      apply() {}, toggle: index => { calls.push(['toggle', index]) }, review: open => { calls.push(['review', open]) },
      editor: () => ({} as HTMLElement), messages: refinementMessages('zh'), disabled,
    }) as unknown as VNode
    const overlay = tree.children.at(-1)!
    const layer = (overlay.type as (props: VNode['props']) => VNode)(overlay.props)
    const edit = layer.children.flatMap(child => child?.children ?? []).find(child => child?.props?.['data-voice-edit'] !== undefined)!
    const target = { closest: () => on === 'edit' ? edit : null }
    layer.props.onPointerOver({ target, buttons: 0 })
    layer.props.onPointerDown({ target, buttons: 1 })
    if (on === 'edit') edit.props.onClick()
    layer.props.onClick({ target })
    return [...calls]
  }
  const idle = [['aim', undefined], ['aim', undefined]]
  assert.deepEqual(click('text'), [['aim', 'over'], ['aim', 'down'], ['review', false]])
  assert.deepEqual(click('edit'), [...idle, ['toggle', 0]])
  assert.deepEqual(click('edit', true), idle, 'a locked edit neither switches nor closes the review')
})

test('VoiceTrigger renders refinement controls to the left of the microphone trigger', () => {
  interface VNode { type: unknown; props: Record<string, unknown>; children: unknown[] }
  const stubReact = {
    Fragment: Symbol('Fragment'),
    useState: (initial?: unknown) => [initial, () => {}],
    useRef: (initial: unknown) => ({ current: initial }),
    useEffect() {},
    useLayoutEffect() {},
    useCallback: <T,>(fn: T) => fn,
    useMemo: <T,>(fn: () => T) => fn(),
    useSyncExternalStore: (_s: unknown, read: () => unknown) => read(),
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
      type, props: props ?? {}, children: children.flat(Infinity),
    }),
  }
  const noop = () => null
  const { VoiceTrigger } = createVoiceControls(stubReact as never, {
    Button: 'Button', Tooltip: 'Tooltip', StateDot: noop,
    IconCheckOutlineRegular: noop, IconRefreshOutlineRegular: noop, IconSparkleRegular: noop,
    IconCloseOutlineRegular: noop, IconMicrophoneOutlineRegular: noop, IconStopFillRegular: noop,
  } as never, child => child as never)
  const tree = VoiceTrigger({
    voice: {
      available: true, disabled: false, expanded: false, busy: false,
      state: { phase: 'idle', action: { kind: 'refine', model: 'Apple', original: '测试', items: [] } },
      messages: voiceMessages('zh'),
      triggerRef: { current: null }, rowRef: { current: null }, editorRef: { current: null },
      start() {}, stop() {}, retry() {}, cancel() {}, keepOriginal() {}, insertPending() {},
      sync() {}, select() {}, apply() {}, toggleEdit() {}, review() {}, clearAction() {},
      getSnapshot: () => ({ phase: 'idle' }), subscribe: () => () => {},
    } as never,
  }) as unknown as VNode
  assert.equal(tree.children.length, 2)
  assert.equal(typeof (tree.children[0] as VNode).type, 'function', 'RefinementControls comes first')
  assert.equal((tree.children[1] as VNode).type, 'Tooltip', 'microphone trigger stays rightmost')
})

test('the activity row takes focus through the host helper, which keeps automatic focus free of a ring', () => {
  const layout: (() => void)[] = []
  const stubReact = {
    Fragment: Symbol('Fragment'),
    useLayoutEffect: (setup: () => void) => { layout.push(setup) },
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props, children }),
  }
  const focusOn = (active: 'editor' | 'elsewhere' | 'body', phase: string, helper: boolean) => {
    const calls: unknown[][] = []
    const stop = { focus: (options: unknown) => { calls.push(['plain', options]) } }
    const editor = {}, body = {}
    const ownerDocument = { body, activeElement: { editor, elsewhere: {}, body }[active] }
    const row = { ownerDocument, contains: () => false, querySelector: () => stop }
    const { VoiceActivity } = createVoiceControls(stubReact as never, {
      ...helper && { focusWithoutRing: (element: unknown, options: unknown) => {
        assert.equal(element, stop)
        calls.push(['ringless', options])
      } },
    } as never, child => child as never)
    layout.length = 0
    VoiceActivity({ voice: {
      available: true, disabled: false, busy: true, state: { phase }, messages: voiceMessages('en'),
      rowRef: { current: row }, editorRef: { current: editor },
    } as never })
    layout[0]()
    return calls
  }
  const options = { preventScroll: true }
  assert.deepEqual(focusOn('editor', 'requesting', true), [['ringless', options]])
  assert.deepEqual(focusOn('body', 'recording', true), [['ringless', options]])
  assert.deepEqual(focusOn('body', 'recording', false), [['plain', options]], 'hosts without the helper still move focus')
  assert.deepEqual(focusOn('editor', 'recording', true), [], 'a deliberate move back to the editor is respected')
  assert.deepEqual(focusOn('elsewhere', 'requesting', true), [])
})

test('full-round shapes opt out of the smooth corners the host theme gives every element', async () => {
  const unpaired = (source: string) => (source.match(/\{[^{}]*borderRadius: '(?:50%|9+px)'[^{}]*\}/g) ?? [])
    .filter(style => !style.includes("cornerShape: 'round'"))
  assert.equal(unpaired("{ width: 32, borderRadius: '50%' }").length, 1)
  assert.equal(unpaired("{ borderRadius: '50%', cornerShape: 'round' }").length, 0)
  for (const name of ['react.js', 'refinement-react.js']) {
    const source = await readFile(new URL(`../dist/${name}`, import.meta.url), 'utf8')
    assert.match(source, /borderRadius: '50%'/, name)
    assert.deepEqual(unpaired(source), [], name)
  }
})

test('partial replaceEdits returning pending preserves the full passage anchor across subsequent toggles', async () => {
  let draft = '检查 github\n和米奥林'
  let revision = 1
  const controller = createPassageRefinement(
    () => ({
      readDraft: () => ({ text: draft, revision }),
      replace() { return { kind: 'failed' } },
      replaceEdits(edits, rev) {
        assert.equal(rev, revision)
        let next = draft
        for (let i = edits.length - 1; i >= 0; i--) {
          next = next.slice(0, edits[i].start) + edits[i].text + next.slice(edits[i].end)
        }
        const fragment = edits.length === 1 ? edits[0].text : next.slice(edits[0].start, edits[edits.length - 1].end)
        draft = next
        revision += 1
        return { kind: 'pending', pending: { fragment, afterRevision: rev ?? revision - 1 } }
      },
    }),
    () => {},
  )
  controller.proactive({
    version: 'v1',
    label: '术语校对',
    patches: [
      { start: 3, end: 9, to: 'GitHub', preselect: true, source: 'base' },
      { start: 11, end: 14, to: 'Miorin', preselect: false, source: 'global' },
    ],
  })
  await controller.applyGlossary()
  assert.equal(draft, '检查 GitHub\n和米奥林')
  controller.sync()
  controller.toggle(2)
  assert.equal(draft, '检查 GitHub\n和Miorin')
  controller.sync()
  controller.toggle()
  assert.equal(draft, '检查 github\n和米奥林')
})

test('spaced-acronyms trace prefers morphism stepTitle over internal meta.source', () => {
  let draft = 'a p i'
  const controller = createPassageRefinement(
    () => ({
      readDraft: () => ({ text: draft }),
      replace(text, range) {
        draft = draft.slice(0, range.start) + text + draft.slice(range.end)
        return { kind: 'applied', anchor: { draft, fragment: text, start: range.start, end: range.start + text.length } }
      },
    }),
    () => {},
  )
  controller.attach({
    plan: {
      model: 'acronyms',
      stepTitle: id => id === 'spaced-acronyms' ? 'Acronym Join' : id,
      refine: async () => ({ status: 'unchanged' }),
    },
    original: 'a p i',
    showing: 'refined',
    outcome: {
      status: 'polished',
      text: 'API',
      trace: {
        original: 'a p i',
        output: 'API',
        aborted: false,
        steps: [{
          nodeId: 'n1',
          morphismId: 'spaced-acronyms',
          status: 'applied',
          before: 'a p i',
          after: 'API',
          patches: [{ start: 0, end: 5, to: 'API', preselect: true, meta: { source: 'curated' } }],
          meta: [],
          durationMs: 0,
        }],
      },
    },
  }, { anchor: { draft, fragment: 'API', start: 0, end: 3 } })
  const edit = controller.read()?.diff?.find(seg => seg.kind === 'edit')
  assert.equal(edit?.steps?.at(-1)?.title, 'Acronym Join')
})
