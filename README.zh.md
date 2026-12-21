# @miorin/dsh-voice-dictation

[English](README.md) | 中文

供 DSH 编辑器复用的听写核心和 React 控件。基础听写只依赖宿主语音服务，润色可选。
产品边界和验收场景见[设计](DESIGN.md)。

## 准备

新接口在发布前使用[本地构建和链接](README.md#local-development)，先构建相邻的 Draft Match。
消费插件把本包列为开发依赖，由客户端构建内联。
沿用插件现有的 `createVoiceRuntime()` 实例，在 `remote.speech` 挂载和卸载时分别调用 `attach(speech)`、`detach(speech)`。
可选的设置入口配对调用 `setOpenSettings(open)` 和 `clearOpenSettings(open)`。
录音使用浏览器默认麦克风。DSH 0.3.0-rc.4 的原生录音设备选择保存在原生界面内部。

在客户端模块顶层绑定一次。`locale` 传当前界面语言，控件自带 DSH 八语文案。
两个例子中的回调和引用由各自编辑器提供。

```tsx
import * as React from 'react'
import * as UI from '@deepseek-ai/dsh-client-ui-primitives'
import { insertTranscript } from '@miorin/dsh-voice-dictation'
import { createVoiceControls } from '@miorin/dsh-voice-dictation/react'

const { useVoiceDictation, VoiceControls, VoiceTrigger, VoiceActivity } = createVoiceControls(React, UI)
```

## ACP 代理

受控输入框先同步更新草稿引用，再等 React 提交新文本后恢复光标。
`writeAndRestoreCaret` 代表这段编辑器逻辑，[展开示例](README.md#acp-example)展示了引用和回调的分工。

```tsx
const voice = useVoiceDictation({
  runtime, locale, sessionId, workspaceId, scopeKey: sessionKey, editorRef: textareaRef, disabled: locked,
  getDraft: () => draftRef.current,
  getRange: () => readTextareaSelection(textareaRef.current, draftRef.current.length),
  insertText(text, { range }) {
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

沿用当前选区读取、限长写入和复制反馈。
`maxLength` 与写入函数使用相同上限，编辑器拒绝写入时返回 `{ kind: 'blocked' }`。

```tsx
const voice = useVoiceDictation({
  runtime: voiceRuntime, locale, sessionId, workspaceId, scopeKey: JSON.stringify([workspaceId, sessionId, closing]),
  editorRef: addRef, disabled: draftLocked || isSubmitting || isRecalling || storageInUse || !destination,
  getDraft: getDraftText, getRange, insertText: insertDraftText, maxLength: MAX_TEXT,
  onActiveChange: onVoiceActiveChange,
  copyText: text => { void copyText(text).then(ok => report(ok ? 'copied' : 'copyFailed')) },
  onOverflow: over => report('refinementOverflow', { count: String(over) }),
})
const blocksSubmitOrRecall = voice.busy || voice.state.phase === 'review'
return <VoiceControls voice={voice} />
```

`editorRef` 限定 Esc 归属，并在确认插入时监听文本框 `select` 事件。
其他选区变更可主动调用 `voice.sync()`。
编辑目标改变时更新 `scopeKey`，卸载时钩子自动取消旧操作。

## 可选口述润色

录音只走 `remote.speech`。
在客户端按[接入示例](README.md#optional-refinement)注册 `runtime.setRefinementPlan(readPlan)`，
销毁时调用 `runtime.clearRefinementPlan(readPlan)`。
`readPlan` 通过客户端 Cordis 事件 `miorin/dictation-refine/plan` 获取可选计划。
钩子接收实际的 DSH `sessionId` 和 `workspaceId`，未知时省略。
`scopeKey` 只用于本地隔离。

完整插入后异步取一次计划，未安装、停用或读取失败时保留原文。
模型授权、术语参考、超时和修订号检查由润色插件负责。
等待时再次点按可取消，失败可手动重试，设置过期时不重发。
撤销和重做只使用本地历史。构建时内联 Draft Match 的精确匹配，草稿上下文留在编辑器。
点按对照按钮可以查看模型、原文、润色结果及需核对的变化，不改变草稿。

也可以直接传入自定义 `refinement`，此时跳过计划读取。
`refine(text, signal, trigger)` 首次自动处理传 `auto`，手动处理传 `manual`，
成功返回 `{ text, items?: [{ before, after }, …] }`。
自定义布局还能单独使用 `RecordingMeter` 和 `RefinementButton`。

## 仅用核心

调用 `createVoiceDictation(runtime, () => editor)`，通过 `subscribe` 和 `getSnapshot` 订阅。
录音和确认使用 `start()`、`stop()`、`retry()`、`insertPending(truncate)`、`cancel()`。
草稿、选区和设置变化时调用 `sync()`，润色按钮调用 `apply()`。
使用方处理键盘、页面隐藏和卸载时的取消。

在包目录运行 `npm run check` 检查构建、类型、测试和产物一致性。
