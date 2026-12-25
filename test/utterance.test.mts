import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_VOICE_POST_PROCESS,
  alignPolishedPunctuation,
  continuationJoinPrefix,
  countLexicalUnits,
  formatUtterance,
  groupSpansForModel,
  isOmittablePeriod,
  lexicalFingerprint,
  parseUtteranceSentences,
  postProcessTranscript,
  preservesLexicalContent,
  resolveOmittedTailPeriod,
} from '../dist/index.js'

test('parseUtteranceSentences and postProcessTranscript clean engine artifacts without altering lexical content', () => {
  const cases = [
    ['还要检查热词行为。 顺便确认 MLX。', '还要检查热词行为。顺便确认 MLX。'],
    ['你好 ， ， 世界 。 。', '你好，世界。'],
    ['你好 , 世界 ,.', '你好，世界。'],
    ['你好, 世界, 再见.', '你好，世界，再见。'],
    ['检查 3.14 和 v0.4.0 以及 foo.ts，还有 e.g. Dr. U.S. 文档。', '检查 3.14 和 v0.4.0 以及 foo.ts，还有 e.g. Dr. U.S. 文档。'],
    ['先打开 https://example.com/a,b?c=1 再看 `foo, bar. baz` 吧。', '先打开 https://example.com/a,b?c=1 再看 `foo, bar. baz` 吧。'],
    ['他说「好了。走吧。」然后走了。', '他说「好了。走吧。」然后走了。'],
    ['等等... 真的吗？！ 太好了！！', '等等... 真的吗？！太好了！！'],
    ['第一句，第二句，第三句。', '第一句，第二句，第三句。'],
    ['Check the API.  Run tests.', 'Check the API. Run tests.'],
    ['```ts\nconst x = a, b;\n// keep. this\n```\n然后检查一下。', '```ts\nconst x = a, b;\n// keep. this\n```\n然后检查一下。'],
  ] as const

  for (const [input, expected] of cases) {
    const out = postProcessTranscript(input, DEFAULT_VOICE_POST_PROCESS)
    assert.equal(out.text, expected, `input: ${input}`)
    assert.equal(preservesLexicalContent(input, out.text), true, `lexical invariant broken for: ${input}`)
  }

  assert.equal(lexicalFingerprint('你好，world! 123'), '你好world123')
  assert.equal(isOmittablePeriod('今天天气不错', '。'), '。')
  assert.equal(isOmittablePeriod('Check the API', '.'), '.')
  assert.equal(isOmittablePeriod('真的吗', '？'), '')
  assert.equal(isOmittablePeriod('太好了', '！'), '')
  assert.equal(isOmittablePeriod('Wait', '?'), '')
  assert.equal(isOmittablePeriod('Done', '!'), '')
  assert.equal(isOmittablePeriod('他说「好了', '。」'), '')
  assert.equal(isOmittablePeriod('See e.g', '.'), '')
  assert.equal(isOmittablePeriod('Dr', '.'), '')
  assert.equal(isOmittablePeriod('Wait..', '.'), '')
  assert.equal(isOmittablePeriod('Run `foo.ts`', '.'), '')
})

test('smartOmitPeriod and sentenceSeparator follow the exact per-line rule', () => {
  // Default is OFF: keeps every period.
  assert.equal(postProcessTranscript('今天天气不错。').text, '今天天气不错。')
  assert.equal(postProcessTranscript('第一句。第二句。', { sentenceSeparator: 'newline' }).text, '第一句。\n第二句。')

  // Inline + smartOmitPeriod: 1 sentence omits period; 2+ sentences keep ALL periods (including final).
  const oneInline = postProcessTranscript('今天天气不错。', { smartOmitPeriod: true, sentenceSeparator: 'inline' })
  assert.equal(oneInline.text, '今天天气不错')
  assert.equal(oneInline.omittedTailPeriod, '。')

  const oneEnInline = postProcessTranscript('Check the API.', { smartOmitPeriod: true, sentenceSeparator: 'inline' })
  assert.equal(oneEnInline.text, 'Check the API')
  assert.equal(oneEnInline.omittedTailPeriod, '.')

  const twoInline = postProcessTranscript('第一句。第二句。', { smartOmitPeriod: true, sentenceSeparator: 'inline' })
  assert.equal(twoInline.text, '第一句。第二句。')
  assert.equal(twoInline.omittedTailPeriod, '')

  const twoEnInline = postProcessTranscript('Check the API. Run tests.', { smartOmitPeriod: true, sentenceSeparator: 'inline' })
  assert.equal(twoEnInline.text, 'Check the API. Run tests.')
  assert.equal(twoEnInline.omittedTailPeriod, '')

  // Preceded by inline sentence forces keeping the period on a single follow-up sentence.
  const followInline = postProcessTranscript('第二句。', {
    smartOmitPeriod: true,
    sentenceSeparator: 'inline',
    precededByInlineSentence: true,
  })
  assert.equal(followInline.text, '第二句。')
  assert.equal(followInline.omittedTailPeriod, '')

  // Special punctuation is never omitted even on a single sentence.
  for (const text of ['真的吗？', '太好了！', 'Ready?', 'Done!', '他说「好了。」', '等一下……']) {
    const out = postProcessTranscript(text, { smartOmitPeriod: true, sentenceSeparator: 'inline' })
    assert.equal(out.text, text)
    assert.equal(out.omittedTailPeriod, '')
  }

  // Newline + smartOmitPeriod: every line is 1 sentence, so omit plain periods on EVERY line while keeping ? and !.
  const multiNewline = postProcessTranscript('第一句。第二句。真的吗？太好了！最后一句。', {
    smartOmitPeriod: true,
    sentenceSeparator: 'newline',
  })
  assert.equal(multiNewline.text, '第一句\n第二句\n真的吗？\n太好了！\n最后一句')
  assert.equal(multiNewline.omittedTailPeriod, '。')

  // singleLine clamps newline back to inline (keeping all periods on multi-sentence inline output).
  const clamped = postProcessTranscript('第一句。第二句。', {
    smartOmitPeriod: true,
    sentenceSeparator: 'newline',
    singleLine: true,
  })
  assert.equal(clamped.text, '第一句。第二句。')
  assert.equal(clamped.omittedTailPeriod, '')

  // formatUtterance directly over a sentence list preserves exact spans.
  const parsed = parseUtteranceSentences('Alpha. Beta? Gamma.')
  const rendered = formatUtterance(parsed, { smartOmitPeriod: true, sentenceSeparator: 'newline' })
  assert.equal(rendered.text, 'Alpha\nBeta?\nGamma')
  assert.deepEqual(rendered.spans.map(s => rendered.text.slice(s.start, s.end)), ['Alpha', 'Beta?', 'Gamma'])

  // Continuous join prefixes.
  assert.deepEqual(continuationJoinPrefix('。', '第二句。', { sentenceSeparator: 'inline' }), {
    joinPrefix: '。',
    precededByInlineSentence: true,
  })
  assert.deepEqual(continuationJoinPrefix('.', 'Next.', { sentenceSeparator: 'inline' }), {
    joinPrefix: '. ',
    precededByInlineSentence: true,
  })
  assert.deepEqual(continuationJoinPrefix('。', '第二句。', { sentenceSeparator: 'newline' }), {
    joinPrefix: '\n',
    precededByInlineSentence: false,
  })
  assert.deepEqual(continuationJoinPrefix('。', '第二句。', { sentenceSeparator: 'newline', singleLine: true }), {
    joinPrefix: '。',
    precededByInlineSentence: true,
  })
})

test('alignPolishedPunctuation respects smartOmitPeriod, multi-sentence collapses, continuations, and selections', () => {
  // Single sentence where model re-added period -> stripped.
  assert.deepEqual(
    alignPolishedPunctuation('今天先把基准跑完', '今天先把基准跑完。', { smartOmitPeriod: true }),
    { text: '今天先把基准跑完', omittedTailPeriod: '。' },
  )
  // Two sentences collapsed into one self-repair -> period stripped.
  assert.deepEqual(
    alignPolishedPunctuation('周三取消。不对，周五。', '改成周五。', { smartOmitPeriod: true }),
    { text: '改成周五', omittedTailPeriod: '。' },
  )
  // Two sentences kept as two -> keep ALL periods.
  assert.deepEqual(
    alignPolishedPunctuation('第一句。第二句。', '第一句。第二句。', { smartOmitPeriod: true }),
    { text: '第一句。第二句。', omittedTailPeriod: '' },
  )
  // Follow-up single sentence that intentionally kept its period -> preserve period.
  assert.deepEqual(
    alignPolishedPunctuation('顺便看下内存。', '顺便看一下内存。', { smartOmitPeriod: true }),
    { text: '顺便看一下内存。', omittedTailPeriod: '' },
  )
  // Model accidentally strips a required period on an inline continuation or multi-sentence line -> restore it.
  assert.deepEqual(
    alignPolishedPunctuation('顺便看下内存。', '顺便看一下内存', { smartOmitPeriod: true }),
    { text: '顺便看一下内存。', omittedTailPeriod: '' },
  )
  assert.deepEqual(
    alignPolishedPunctuation('第一句。嗯第二句。', '第一句。第二句', { smartOmitPeriod: true }),
    { text: '第一句。第二句。', omittedTailPeriod: '' },
  )
  // resolveOmittedTailPeriod covers preserved, inferred, punctuated, and disabled cases.
  assert.equal(resolveOmittedTailPeriod('第一句', '。', true, true), '。')
  assert.equal(resolveOmittedTailPeriod('第一句', '', true, true), '。')
  assert.equal(resolveOmittedTailPeriod('Check API', '', true, true), '.')
  assert.equal(resolveOmittedTailPeriod('第一句？', '。', true, true), '')
  assert.equal(resolveOmittedTailPeriod('第一句', '。', true, false), '')
  // Question mark / exclamation mark preserved.
  assert.deepEqual(
    alignPolishedPunctuation('确认一下吗', '确认一下吗？', { smartOmitPeriod: true }),
    { text: '确认一下吗？', omittedTailPeriod: '' },
  )
  // Newline multi-line output strips plain period on every single-sentence line.
  assert.deepEqual(
    alignPolishedPunctuation('第一句\n第二句', '第一句。\n第二句。', { smartOmitPeriod: true }),
    { text: '第一句\n第二句', omittedTailPeriod: '。' },
  )
  // smartOmitPeriod false leaves output unchanged.
  assert.deepEqual(
    alignPolishedPunctuation('今天先把基准跑完。', '今天先把基准跑完。', { smartOmitPeriod: false }),
    { text: '今天先把基准跑完。', omittedTailPeriod: '' },
  )
  // Selection mode ignores smartOmitPeriod on punctuated selections, but prevents gratuitous period on unpunctuated selections.
  assert.deepEqual(
    alignPolishedPunctuation('今天天气不错。', '今天天气真不错。', { smartOmitPeriod: true, selection: true }),
    { text: '今天天气真不错。', omittedTailPeriod: '' },
  )
  assert.deepEqual(
    alignPolishedPunctuation('打开这个设置', '打开该设置。', { smartOmitPeriod: true, selection: true }),
    { text: '打开该设置', omittedTailPeriod: '' },
  )
})

test('groupSpansForModel merges tiny fragments and explicit self-repairs and splits overlong clauses', () => {
  assert.equal(countLexicalUnits('你好 world 123。'), 4)

  const repairZh = '把默认后端改成MLX。不对，先别改，保持默认设置。'
  const zhSpans = groupSpansForModel(repairZh, { minUnits: 8, maxUnits: 48, mergeRepairs: true })
  assert.deepEqual(zhSpans.map(s => repairZh.slice(s.start, s.end)), [repairZh])

  const noRepairZh = groupSpansForModel(repairZh, { minUnits: 8, maxUnits: 48, mergeRepairs: false })
  assert.equal(noRepairZh.length, 2)

  const repairEn = 'Set the default backend to MLX. Wait, no, keep the default settings.'
  const enSpans = groupSpansForModel(repairEn, { minUnits: 8, maxUnits: 48, mergeRepairs: true })
  assert.deepEqual(enSpans.map(s => repairEn.slice(s.start, s.end)), [repairEn])

  const longSentence = '首先我们要检查当前工作区里的所有配置文件，其次要确认每一个共享包的导出类型都没有泄漏节点环境，然后再跑一遍完整构建和单元测试，最后才能把改动提交到仓库。'
  const split = groupSpansForModel(longSentence, { minUnits: 6, maxUnits: 20, mergeRepairs: true })
  assert.ok(split.length >= 3)
  assert.equal(split.map(s => longSentence.slice(s.start, s.end)).join(''), longSentence)
})
