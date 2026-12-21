import assert from 'node:assert/strict'
import { test } from 'node:test'
import { passageMarks, passageText } from '../dist/index.js'
import { diffPassage, isRestored, restoreAll, toggleEdit, type PassageDiff } from '../dist/passage-diff.js'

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
    for (const version of [diff, original]) {
      const shown = passageText(version)
      for (const mark of passageMarks(version)) {
        assert.ok(mark.start < mark.end && mark.end <= shown.length)
        if (!mark.beside) assert.equal(shown.slice(mark.start, mark.end), mark.restored ? mark.before : mark.after)
      }
    }
  }
})

test('a removal is marked on the neighbouring word and moves onto the wording once restored', () => {
  const diff = diffPassage('先别提交，等我确认嗯', '先提交，等我确认')
  const text = passageText(diff)
  const [first, last] = passageMarks(diff)
  assert.deepEqual([text.slice(first.start, first.end), first.beside], ['提交', true])
  assert.deepEqual([text.slice(last.start, last.end), last.beside], ['确认', true])
  const restored = toggleEdit(diff, first.index)!
  const [mark] = passageMarks(restored)
  assert.deepEqual([passageText(restored).slice(mark.start, mark.end), mark.beside, mark.restored], ['别', false, true])
  assert.equal(isRestored(restored), false)
  assert.equal(toggleEdit(diff, 0), undefined)
})

test('blank-only edits stay unmarked and a very large rewrite becomes a single edit', () => {
  const blank = diffPassage('  原话\n', '原话')
  assert.deepEqual(passageMarks(blank), [])
  assert.equal(isRestored(blank), false)
  const before = Array.from({ length: 2100 }, (_, i) => `a${i}`).join(' ')
  const after = Array.from({ length: 2100 }, (_, i) => `b${i}`).join(' ')
  assert.deepEqual(edits(diffPassage(before, after)), [[before, after]])
})
