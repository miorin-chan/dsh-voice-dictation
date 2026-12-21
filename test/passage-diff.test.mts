import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isVisibleEdit, passageText } from '../dist/index.js'
import { concatDiff, diffPassage, isRestored, restoreAll, toggleEdit, type PassageDiff } from '../dist/passage-diff.js'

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
