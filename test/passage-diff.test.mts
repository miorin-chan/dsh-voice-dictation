import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isVisibleEdit, passageText } from '../dist/index.js'
import {
  concatDiff, diffPassage, hasReviewableEdit, isRestored, mergePassageDiffs, rebaseDiff, restoreAll, setEditStep, toggleEdit, type PassageDiff,
} from '../dist/passage-diff.js'

const edits = (diff: PassageDiff) => diff.flatMap(item => item.kind === 'edit' ? [[item.before, item.after]] : [])

test('edits read as words, with fillers, corrections and additions kept apart', () => {
  for (const [before, after, expected] of [
    ['把当前绘画移到侧边栏', '把当前会话移到侧边栏', [['绘画', '会话']]],
    ['嗯，我觉得可以', '我觉得可以', [['嗯，', '']]],
    ['先别提交，等我确认', '先提交，等我确认', [['别', '']]],
    ['今天发布', '今天发布。', [['', '。']]],
    ['check the github page', 'check the GitHub page', [['github', 'GitHub']]],
    ['run test now', 'run tests now', [['test', 'tests']]],
    ['fix foo bar please', 'fix baz qux please', [['foo bar', 'baz qux']]],
    ['一样的话', '一样的话', []],
    ['研究生命起源', '研究生，命起源', [['', '，']]],
    ['把权限改掉', '把权力改掉', [['权限', '权力']]],
  ] as const) assert.deepEqual(edits(diffPassage(before, after)), expected, `${before} → ${after}`)
})

test('segments always rebuild both versions exactly, including blanks and surrogate pairs', () => {
  const parts = ['然后', '，', ' ', '\n', '🙂', 'GitHub', 'github', '绘画', '会话', '别', '👩‍💻', '。', 'e\u0301', '3.5']
  let seed = 7
  const random = (limit: number) => { seed = seed * 48271 % 2147483647; return seed % limit }
  const text = () => Array.from({ length: random(12) }, () => parts[random(parts.length)]).join('')
  for (let round = 0; round < 500; round++) {
    const before = text(), after = text()
    const diff = diffPassage(before, after)
    assert.equal(passageText(diff), after)
    const original = restoreAll(diff, true)
    assert.equal(passageText(original), before)
    assert.ok(isRestored(original))
    assert.deepEqual(diffPassage(before, after, true), original)
    diff.forEach((item, i) => assert.ok(item.kind === 'edit' ? item.before !== item.after : item.text && diff[i + 1]?.kind !== 'same'))
  }
})

test('switching one edit changes only its own wording', () => {
  const diff = diffPassage('先别提交，等我确认嗯', '先提交，等我确认')
  const [first, last] = diff.flatMap((item, index) => item.kind === 'edit' ? [index] : [])
  const restored = toggleEdit(diff, first)!
  assert.equal(passageText(restored), '先别提交，等我确认')
  assert.equal(isRestored(restored), false)
  assert.ok(isRestored(toggleEdit(restored, last)!))
  assert.deepEqual(toggleEdit(restored, first), diff)
  assert.equal(toggleEdit(diff, 0), undefined)
})

test('blank-only edits stay unmarked and a very large rewrite becomes a single edit', () => {
  const blank = diffPassage('  原话\n', '原话')
  assert.ok(!blank.some(isVisibleEdit))
  assert.equal(isRestored(blank), false)
  const before = Array.from({ length: 2100 }, (_, i) => `a${i}`).join(' ')
  const after = Array.from({ length: 2100 }, (_, i) => `b${i}`).join(' ')
  assert.deepEqual(edits(diffPassage(before, after)), [[before, after]])
})

test('concatDiff joins adjacent same segments while preserving each edit restored flag', () => {
  const first = toggleEdit(diffPassage('先别提交', '先提交'), 1)!
  const second = diffPassage('嗯，谢谢', '谢谢')
  const joined = concatDiff(first, '', second)
  assert.equal(passageText(joined), '先别提交谢谢')
  assert.equal(passageText(restoreAll(joined, true)), '先别提交嗯，谢谢')
  assert.equal(passageText(restoreAll(joined, false)), '先提交谢谢')
  assert.deepEqual(joined.filter(item => item.kind === 'edit').map(item => item.restored), [true, false])
  // Adjacent `same` segments and separator collapse into a single `same` segment.
  const latin = concatDiff(diffPassage('hello', 'Hello'), ' ', diffPassage('world', 'world'))
  assert.deepEqual(latin, [
    { kind: 'edit', before: 'hello', after: 'Hello', restored: false },
    { kind: 'same', text: ' world' },
  ])
})

test('rebasing a local edit keeps untouched suggestions, steps and advisories switchable', () => {
  const first = diffPassage('嗯先看绘画，再检查绘画。', '先看会话，再检查会话。')
  assert.equal(passageText(first), '先看会话，再检查会话。')
  // Replace the first displayed suggestion by hand; the second remains a reviewable machine edit.
  const edited = rebaseDiff(first, 2, 4, '这个')!
  assert.equal(passageText(edited), '先看这个，再检查会话。')
  assert.deepEqual(edited.flatMap(item => item.kind === 'edit' ? [[item.before, item.after]] : []),
    [['嗯', ''], ['绘画', '会话']])
  const index = edited.findIndex(item => item.kind === 'edit' && item.before === '绘画')
  assert.equal(passageText(toggleEdit(edited, index)!), '先看这个，再检查绘画。')
  assert.equal(passageText(restoreAll(edited, true)), '嗯先看这个，再检查绘画。')
  const compound = diffPassage('先看绘画', '先看会话')
  const steps = [{ nodeId: 'one', morphismId: 'a', text: '绘画' }, { nodeId: 'two', morphismId: 'b', text: '会话' }]
  const advisory = [{ severity: 'warn' as const, message: '检查' }]
  const withMeta: PassageDiff = [{ kind: 'same', text: '前' },
    { kind: 'edit', before: '绘画', after: '会话', restored: false, steps, activeStep: 1, advisories: advisory },
    { kind: 'same', text: '后' }]
  const shifted = rebaseDiff(withMeta, 0, 1, '补充。')!
  assert.equal(passageText(shifted), '补充。会话后')
  const kept = shifted.find(item => item.kind === 'edit')
  assert.deepEqual(kept, { kind: 'edit', before: '绘画', after: '会话', restored: false, steps, activeStep: 1, advisories: advisory })
  // An edit touched at either boundary is settled; a deletion mark is settled when text is inserted at its position.
  assert.ok(!rebaseDiff(compound, 2, 4, '这个')!.some(item => item.kind === 'edit'))
  const deleted = diffPassage('先看绘画。', '先看。')
  assert.equal(passageText(rebaseDiff(deleted, 2, 2, '你')!), '先看你。')
  assert.ok(!rebaseDiff(deleted, 2, 2, '你')!.some(item => item.kind === 'edit'))
})

test('everActive keeps unadopted suggestions out of the compare button until adopted once', () => {
  const suggestion: PassageDiff = [{
    kind: 'edit', before: '米奥林', after: 'Miorin', restored: true, everActive: false,
    steps: [{ nodeId: null, morphismId: null, text: '米奥林' }, { nodeId: 'g', morphismId: 'glossary', title: '术语', text: 'Miorin' }],
    activeStep: 0,
  }]
  assert.equal(hasReviewableEdit(suggestion), false)
  const adopted = toggleEdit(suggestion, 0)!
  assert.equal(hasReviewableEdit(adopted), true)
  const restored = setEditStep(adopted, 0, 0)!
  assert.equal(hasReviewableEdit(restored), true, 'once adopted, toggling back keeps the edit reviewable')
  assert.equal(hasReviewableEdit(restoreAll(suggestion, false)), true)
})

test('mergePassageDiffs accumulates edits across overlay and replace spans', () => {
  const initialDraft = '检查 GitHub 的话，然后米奥林。'
  const oldDiff: PassageDiff = [
    { kind: 'edit', before: 'github', after: 'GitHub', restored: false, source: '术语 · 基础词库' },
  ]
  const glossaryOverlay: PassageDiff = [
    { kind: 'edit', before: '米奥林', after: 'Miorin', restored: true, everActive: false, source: '术语 · 已选词库' },
  ]
  const merged = mergePassageDiffs(
    initialDraft,
    { start: 3, end: 9, diff: oldDiff },
    { origStart: 15, origEnd: 18, diff: glossaryOverlay },
    'overlay',
  )!
  assert.equal(merged.start, 3)
  assert.equal(merged.end, 18)
  assert.equal(passageText(merged.diff), 'GitHub 的话，然后米奥林')
  assert.deepEqual(merged.diff.filter(s => s.kind === 'edit').map(s => s.source), ['术语 · 基础词库', '术语 · 已选词库'])

  // A selection polish touching only `然后` inside a wider range keeps `GitHub` intact.
  const wider = mergePassageDiffs(
    initialDraft,
    { start: 3, end: 9, diff: oldDiff },
    { origStart: 0, origEnd: 15, diff: [{ kind: 'same', text: '检查 GitHub 的话，' }, { kind: 'edit', before: '然后', after: '', restored: false, source: 'LLM' }] },
    'overlay',
  )!
  assert.equal(passageText(wider.diff), '检查 GitHub 的话，')
  assert.deepEqual(wider.diff.filter(s => s.kind === 'edit').map(s => s.source), ['术语 · 基础词库', 'LLM'])

  // Replacing a new dictation elsewhere preserves earlier edits outside that span.
  const replaced = mergePassageDiffs(
    'GitHub 前',
    { start: 0, end: 6, diff: oldDiff },
    { origStart: 8, origEnd: 8, diff: [{ kind: 'edit', before: '嗯，', after: '', restored: false, source: 'Dictation' }] },
    'replace',
  )!
  assert.deepEqual(replaced.diff.filter(s => s.kind === 'edit').map(s => s.source), ['术语 · 基础词库', 'Dictation'])
})
