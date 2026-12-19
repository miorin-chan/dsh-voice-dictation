# @miorin/dsh-voice-dictation

[English](README.md) | 中文

供 DeepSeek Harness 插件复用的听写组件。
支持麦克风采集、按光标插入和可选的口述整理。

定位、分发约定与不变量见 [DESIGN.md](DESIGN.md)。

## 安装与用法

插件将本包列为 `devDependencies`，由 esbuild 在构建时内联进 `client.js`，不增加运行时依赖。
当前润色功能需使用本地构建，在工作区插件目录按[安装示例](README.md#installation)构建并链接。

每个编辑器创建一个 `createVoiceDictation` 实例。
传入读取最新草稿的 `getDraft` 和写入成功后返回插入范围的 `insertText`。
完整示例见[英文版](README.md#dictation-and-refinement)。

1. 录音开始时调用 `clear()`，用 `transcribe(runtime, request, signal)` 转写。
   千问沿用原生自动处理，其他明确指定的引擎可获得手动润色凭据。
2. 确认草稿未变或用户同意插入后调用 `insert(text, { range })`。
   有字数上限时设置 `maxLength` 和 `onOverflow`。
3. 用 `subscribe` 和 `getSnapshot` 订阅麦克风旁的操作。
   点击时调用 `apply()`。`busy` 表示等待，`warning` 只展示 `items` 中的差异。
4. 草稿变化后调用 `sync()`。提交、切换和卸载时调用 `clear()`，同时取消录音或转写的信号。

润色依赖当前配置档的口述整理设置。只有本次转写原文和凭据会提交给润色接口。
撤销和重做在本地完成。

## 底层接口

- `Recording`、`RecordingError`、`encodeWave`、`encodeAudioBase64`：16 kHz 单声道 PCM16 WAV 采集与编码。
- `VoiceRuntime`、`createVoiceRuntime`：适配 `useSyncExternalStore` 的可选 `remote.speech` 与设置页跳转桥接。
- `clampRange`、`clampSelectionRange`、`insertTranscript`、`insertVoiceTranscript`：中英文智能空格与长度保护草稿插入。
- `SpeechRemote`、`SpeechCatalog`、`SpeechTranscript`、`SpeechRequest`、`SpeechRemoteResult`（`RemoteResult`）。
