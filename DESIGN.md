# dsh-voice-dictation 设计

本文记录 `@miorin/dsh-voice-dictation` 的定位、分发方式与不变量。

## 动机

工作区内多个 DSH 客户端插件（`dsh-sideby-note`、`dsh-acp-agents`）在接入宿主可选的 `remote.speech` 语音转写服务时，
各自复制并维护同一套 16 kHz 单声道 PCM16 WAV 采集器、`VoiceRuntime` 订阅桥和 CJK/拉丁混排光标插入纯函数。
由于宿主 `@deepseek-ai/dsh-experimental-client-ui-voice-input` 尚未暴露公开的 Component Factory，
将这些无 UI 耦合的核心逻辑收敛为单一构建期内联包，能避免每次修浏览器录音边界或 `remote.speech` 注入细节时跨仓重复同步。

## 定位与边界

本包只提供与视觉样式解耦的浏览器录音、远端桥接与草稿插入原语：

| 提供 | 不提供 |
| --- | --- |
| 16 kHz 单声道 PCM16 WAV 编码、Base64 编码与 `Recording` 录音句柄 | 按钮、波形条、弹窗等 React 组件 |
| `VoiceRuntime` 响应式桥接（`remote.speech` 与设置跳转回调） | 宿主 Cordis 注入代码或实验包静态导入 |
| 光标感知草稿插入（中英文空格规则、代理对保护、长度溢出/截断） | 各插件专属的八语言提示文案 |

## 分发：构建期内联

消费者插件将本包列为 `devDependencies`，由 esbuild 在构建时打进各自的 `client.js`，保持零运行时依赖。
发布产物只含编译后的 JavaScript 与 `.d.ts` 声明，不引入 `react`、`node:*` 或 `@deepseek-ai/*` 环境声明。
工作区联调期间消费者可使用 `link:` 引用本地源码，公开发布前须改钉为已发布的 npm 版本。

## 成功标准

| 场景 | 可观察结果 |
| --- | --- |
| PCM16 WAV 与 Base64 编码 | `encodeWave` 输出标准 44 字节 RIFF/WAVE 头与 16 kHz 单声道有符号 16 位采样；`encodeAudioBase64` 在浏览器与 Node 环境均可往返还原。 |
| `VoiceRuntime` 生命周期 | 未挂载 `remote.speech` 时返回 `available: false` 与结构化不可用结果；挂载/卸载与设置跳转回调均通过 `useSyncExternalStore` 兼容接口精确通知订阅者。 |
| 中英文混排与长度保护 | 拉丁词之间自动补单个空格，CJK 与标点不插多余空格；支持无界插入与带 `max` 上限的溢出报告或按词尾安全截断。 |
| 零宿主类型泄漏 | 编译产物与 `.d.ts` 不含 `@deepseek-ai/*` 与 Node 环境类型依赖。 |
