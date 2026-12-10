# @miorin/dsh-voice-dictation

[English](README.md) | 中文

供 DeepSeek Harness 插件复用的浏览器麦克风采集、`remote.speech` 响应式桥接与光标感知草稿插入工具包。

定位、分发约定与不变量见 [DESIGN.md](DESIGN.md)。

## 安装与用法

插件将本包列为 `devDependencies`，由 esbuild 在构建时内联进 `client.js`，不增加运行时依赖。

- `Recording`、`RecordingError`、`encodeWave`、`encodeAudioBase64`：16 kHz 单声道 PCM16 WAV 采集与编码。
- `VoiceRuntime`、`createVoiceRuntime`：适配 `useSyncExternalStore` 的可选 `remote.speech` 与设置页跳转桥接。
- `clampRange`、`clampSelectionRange`、`insertTranscript`、`insertVoiceTranscript`：中英文智能空格与长度保护草稿插入。
- `SpeechRemote`、`SpeechCatalog`、`SpeechTranscript`、`SpeechRequest`、`SpeechRemoteResult`（`RemoteResult`）。
