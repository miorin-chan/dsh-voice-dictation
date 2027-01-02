# @miorin/dsh-voice-dictation

[English](README.md) | 中文

供 DSH 编辑器复用的听写核心和 React 控件。基础听写只依赖宿主语音服务，润色可选。
产品边界和验收场景见[设计](DESIGN.md)。

## 准备

新接口在发布前使用[本地构建和链接](README.md#local-development)，先构建相邻的 Draft Match。
消费插件把本包列为开发依赖，由客户端构建内联。
在客户端 `apply` 中调用一次 `connectVoice(ctx)`，把返回值作为 `runtime` 传给各个编辑器。
它跟随可选的 `remote.speech` 服务、语音设置页、语音后处理偏好（`miorin/dictation-refine/post-process`）、
润色计划以及可选的 `miorinDraftGlossary` 服务，并随 `ctx` 一起释放。
每次语音转写在落盘或润色之前都会在本地经过词元保真的句子列表后处理（`postProcessTranscript` / `formatUtterance`），
原文模式同样生效。
不接受换行的编辑器传入 `singleLine: true`，自动将 `sentenceSeparator: 'newline'` 回退为 `'inline'`。
选区润色不经过语音后处理，并向 `refine(...)` 传入 `selection = true`。
语音服务挂载前不显示麦克风。选区润色与原位对照不依赖语音服务，因此始终渲染 `<VoiceControls>` 或 `<VoiceTrigger>`，
不要用 `voice.available` 整体隐藏；它只表示能否听写。
录音使用浏览器默认麦克风。DSH 的原生录音设备选择保存在原生界面内部。

在客户端模块顶层绑定一次。`locale` 传当前界面语言，控件自带 DSH 八语文案。
两个例子中的回调和引用由各自编辑器提供。

```tsx
import * as React from 'react'
import { createPortal } from 'react-dom'
import * as UI from '@deepseek-ai/dsh-client-ui-primitives'
import { insertTranscript } from '@miorin/dsh-voice-dictation'
import { createVoiceControls } from '@miorin/dsh-voice-dictation/react'

const { useVoiceDictation, VoiceControls, VoiceTrigger, VoiceActivity } = createVoiceControls(React, UI, createPortal)
```

## ACP 示例

受控输入框先同步更新草稿引用，再等 React 提交新文本后恢复光标。
`writeAndRestoreCaret` 代表这段编辑器逻辑，[展开示例](README.md#acp-example)展示了引用和回调的分工。

```tsx
const voice = useVoiceDictation({
  runtime, locale, sessionId, workspaceId, scopeKey: sessionKey, editorRef: textareaRef, disabled: locked,
  getDraft: () => draftRef.current,
  getRange: () => readTextareaSelection(textareaRef.current, draftRef.current.length),
  insertText(text, range) {
    const result = insertTranscript(draftRef.current, text, range)
    if (result.kind === 'inserted') writeAndRestoreCaret(result.text, result.end)
    return result
  },
  onCancel: () => focusTextareaAt(textareaRef.current),
})
return voice.expanded ? <VoiceActivity voice={voice} /> : <VoiceTrigger voice={voice} />
```

展开时给活动行留出空间。`voice.busy` 覆盖请求权限、录音和转写。
发送时调用 `voice.clearAction()` 清除上一次润色，不会丢掉另一段待确认的文字或待重试的音频。

## 边记部

沿用当前选区读取、草稿写入和复制反馈。听写总是插入全文，字数上限由编辑器在提交时检查。
编辑器拒绝写入时返回 `{ kind: 'blocked' }`。

```tsx
const voice = useVoiceDictation({
  runtime: voiceRuntime, locale, sessionId, workspaceId, scopeKey: JSON.stringify([workspaceId, sessionId, closing]),
  editorRef: addRef, disabled: draftLocked || isSubmitting || isRecalling || storageInUse || !destination,
  getDraft: getDraftText, getRange, insertText: insertDraftText,
  onActiveChange: onVoiceActiveChange,
  copyText: text => { void copyText(text).then(ok => report(ok ? 'copied' : 'copyFailed')) },
})
const blocksSubmitOrRecall = voice.busy || voice.state.phase === 'review'
return <VoiceControls voice={voice} />
```

`editorRef` 限定 Esc 归属。待确认的文字插入到点击「插入」时的选区。
编辑目标改变时更新 `scopeKey`，卸载时钩子自动取消旧操作。

## 可选口述润色

录音只走 `remote.speech`。`connectVoice` 通过客户端 Cordis 事件 `miorin/dictation-refine/plan` 获取可选计划，
润色插件按 `VoiceRefinementPlan` 的签名应答，[声明示例](README.md#optional-refinement)见英文说明。
钩子接收实际的 DSH `sessionId` 和 `workspaceId`，未知时省略。
`scopeKey` 只用于本地隔离。

转写时并行读取一次计划，未安装、停用或读取较慢时不会阻塞原文交付。
手动模式先插入原文；自动模式在插入前进入润色等待行，可点「保留原文」或按 Esc 跳过本次润色并落盘原文。
模型授权、参考资料、超时和修订号检查由润色插件负责。
`refine(text, signal, trigger)` 首次自动处理传 `auto`，手动处理传 `manual`，
返回结构化的 `RefinementOutcome`（`polished`、`unchanged`、`timeout`、`failed`、`stale` 或 `cancelled`）。
`polished` 可附带 `items`。
`polished` 和 `unchanged` 可用 `termCount` 和 `exampleCount` 分别报告实际发给模型的术语数和例句数。
控件省略零项。连续自动听写时，`action.countsPerSegment` 为 `true`，两项分别取单段最大值。

`polished` 和 `unchanged` 可附带由润色方本地化的简短 `notice`。
结果按钮用圆点提醒，在悬浮提示和无障碍标签中显示内容，对照展开后仍可查看。
自建编辑器可读取 `action.notice`。连续自动听写按出现顺序合并提示，相同内容只显示一行。
超时与失败会分别提示并支持手动重试，未改动或设置过期只说明结果。
手动润色后在文本框原位展开对照，点击改动可逐处切换，点击其余文字即采用并收起，也可在工具栏切换整段。
指针停在其余文字上或按下时，这段话与对勾按钮同时高亮，因此传入的 `Button` 需应用 `style` 里的 `color` 和 `background`。
文本框始终保存所显示的文字并保持焦点，继续键入、按 Esc 或点对勾后恢复原样。
文本框需有定位祖先。文本框内选中文字时也会出现润色按钮，点击后才发送选中部分。
收起后手改其中一处，其余未受影响的改动仍可重新打开对照并换回，手改文字会保留。
重复文字使改动位置不唯一、改动范围过大或无法定位时，结束本段操作并保留现文。

`polished` 结果附上 `trace` 后，可按补丁逐处切换并保留中间写法。
在 `VoiceRefinement.stepTitle(morphismId)` 返回本地化步骤名或本次实际使用的模型名。
生成对照时将标题保存在该段快照里，缺省使用步骤标识。
缺少轨迹或无法回放出润色结果时，共享词级差异算法直接比较两份文字，沿用本段计划的显示名。
后续录音改用其他模型，已有改动保留各自的来源。

构建时内联 Draft Match 的精确匹配，草稿上下文留在编辑器。
包内同时导出 `@miorin/dsh-voice-dictation/refinement` 与 `@miorin/dsh-voice-dictation/refinement-react`，
供原生输入框与自建编辑器复用同一套润色状态机、八语文案与控件。

也可以直接传入自定义 `refinement`，此时跳过计划读取。
自定义布局还能单独使用 `RecordingMeter`、`RefinementActivityRow` 和 `RefinementControls`。

## 仅用核心

调用 `createVoiceDictation(runtime, () => editor)`，通过 `subscribe` 和 `getSnapshot` 订阅。
录音、等待和确认使用 `start()`、`stop()`、`keepOriginal()`、`retry()`、`insertPending()`、`cancel()`。
草稿、选区和设置变化时调用 `sync()`，润色按钮调用 `apply()`。
选区变化时调用 `select()` 可提供「润色选中文字」。
`action.diff` 保存改动及可用的步骤快照，用 `toggleEdit(index)` 切换一处，用 `toggleEdit()` 切换整段。
`review(true)` 开始对照，此时 `action.review` 给出这一段前后的文字。
使用方处理键盘、页面隐藏和卸载时的取消。

在包目录运行 `pnpm run check` 检查构建、类型、测试和产物一致性。
