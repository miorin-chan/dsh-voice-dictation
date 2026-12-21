import assert from 'node:assert/strict'
import test from 'node:test'
import { clampRange, insertTranscript } from '../dist/index.js'

/** `‹›` marks the selection in a draft, and the inserted passage in a result. */
function parse(marked: string) {
  return { text: marked.replace(/[‹›]/g, ''), start: marked.indexOf('‹'), end: marked.indexOf('›') - 1 }
}

function insert(draft: string, spoken: string) {
  const { text, ...range } = parse(draft)
  return insertTranscript(text, spoken, range)
}

function inserted(result: string) {
  const { text, start, end } = parse(result)
  return { kind: 'inserted', text, inserted: text.slice(start, end), start, end }
}

const placements: Record<string, [draft: string, spoken: string, result: string][]> = {
  'an empty draft keeps the transcript verbatim': [
    ['‹›', '你好', '‹你好›'],
    ['‹›', '  inspect race conditions  ', '‹  inspect race conditions  ›'],
  ],
  'CJK text joins without spaces, also next to Latin words': [
    ['今天‹›', '你好', '今天‹你好›'],
    ['甲‹›乙', '丙', '甲‹丙›乙'],
    ['abc‹›', '中文', 'abc‹中文›'],
    ['检查‹›', 'ACP', '检查‹ACP›'],
  ],
  'Latin words gain one space on each side that needs it': [
    ['hello‹›', 'world', 'hello‹ world›'],
    ['‹›world', 'hello', '‹hello ›world'],
    ['ab‹› cd', 'X', 'ab‹ X› cd'],
    ['hello ‹›', 'world', 'hello ‹world›'],
    ['hello\n‹›', 'world', 'hello\n‹world›'],
    ['‹› world', 'hello', '‹hello› world'],
  ],
  'punctuation binds to the word before it': [
    ['hello‹›', '，你好', 'hello‹，你好›'],
    ['hello‹›', ', world', 'hello‹, world›'],
    ['hello‹›', '!?', 'hello‹!?›'],
    ['hello‹›,', 'world', 'hello‹ world›,'],
    ['hello.‹›', 'world', 'hello.‹ world›'],
    ['‹›world', 'hello.', '‹hello. ›world'],
  ],
  'a selection is replaced and keeps the spaces around it': [
    ['hello ‹old› world', 'new', 'hello ‹new› world'],
    ['甲‹乙›丙', '丁', '甲‹丁›丙'],
  ],
  'a surrogate pair before the caret counts as one character': [
    ['Ship 🚀‹›', 'today', 'Ship 🚀‹ today›'],
    ['𠮷‹›', 'ok', '𠮷‹ok›'],
  ],
}

for (const [name, cases] of Object.entries(placements)) {
  test(name, () => {
    for (const [draft, spoken, result] of cases) assert.deepEqual(insert(draft, spoken), inserted(result), draft)
  })
}

test('a blank transcript inserts nothing', () => {
  for (const spoken of ['', '   \n\t ']) assert.deepEqual(insert('‹hello›', spoken), { kind: 'empty' })
})

test('ranges are ordered, clamped and never split a code point', () => {
  assert.deepEqual(clampRange({ start: 8, end: 3 }, 10), { start: 3, end: 8 })
  assert.deepEqual(clampRange({ start: -5, end: 99 }, 3), { start: 0, end: 3 })
  assert.deepEqual(clampRange({ start: Number.NaN, end: 4 }, 0), { start: 0, end: 0 })
  assert.deepEqual(insertTranscript('abc', 'd', { start: -2, end: 99 }), inserted('‹d›'))
  assert.deepEqual(insertTranscript('abc', 'X', { start: 1, end: 99 }), inserted('a‹ X›'))
  assert.deepEqual(insertTranscript('🚀', '好', { start: 1, end: 1 }), inserted('‹好›🚀'))
  assert.deepEqual(insertTranscript('🚀', '好', { start: 0, end: 1 }), inserted('‹好›'))
})
