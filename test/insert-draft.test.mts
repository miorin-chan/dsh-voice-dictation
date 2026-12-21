import assert from 'node:assert/strict'
import test from 'node:test'
import { clampRange, insertTranscript } from '../dist/index.js'

/** `‹›` marks the selection in a draft, and the inserted passage in a result. */
function parse(marked: string) {
  return { text: marked.replace(/[‹›]/g, ''), start: marked.indexOf('‹'), end: marked.indexOf('›') - 1 }
}

function insert(draft: string, spoken: string, max?: number, truncate?: boolean) {
  const { text, ...range } = parse(draft)
  return insertTranscript(text, spoken, range, max, { truncate })
}

function inserted(result: string, truncated = 0) {
  const { text, start, end } = parse(result)
  return { kind: 'inserted', text, inserted: text.slice(start, end), start, end, truncated }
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
  'an emoji before the caret stays whole': [
    ['Ship 🚀‹›', 'today', 'Ship 🚀‹ today›'],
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

test('a limit counts the text left after replacing the selection', () => {
  assert.deepEqual(insert('‹›', 'a'.repeat(280), 280), inserted(`‹${'a'.repeat(280)}›`))
  assert.deepEqual(insert('‹›', 'a'.repeat(281), 280), { kind: 'overflow', remaining: 280, over: 1 })
  assert.deepEqual(insert('hello ‹world›', 'abcd', 10), inserted('hello ‹abcd›'))
  assert.deepEqual(insert('hello ‹world›', 'abcde', 10), { kind: 'overflow', remaining: 4, over: 1 })
})

test('truncation is explicit and needs room for at least one character', () => {
  assert.deepEqual(insert('‹›', 'ok', 10, true), inserted('‹ok›'))
  assert.deepEqual(insert('‹›', 'abcdef', 3, true), inserted('‹abc›', 3))
  assert.deepEqual(insert('hello‹›', 'worldwide', 10, true), inserted('hello‹ worl›', 5))
  for (const truncate of [false, true]) {
    assert.deepEqual(insert('‹›中中', '好', 2, truncate), { kind: 'overflow', remaining: 0, over: 1 })
  }
})
