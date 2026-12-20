---
description: "微信 ClawBot（iLink）接入 IM connector：扫码绑定、就绪检查与会话命令层（/new /list /rm /switch）。"
kind: "package-reference"
---

# @deepseek-ai/dsh-im-connector-clawbot

[English](README.md) | 中文

## 概述

向 IM connector 注册 `clawbot` 平台：用微信扫码绑定 ClawBot（iLink）、维持就绪检查，并用斜杠命令（`/new`、`/list`、`/rm`、`/switch`）管理每个聊天的会话；命令文本不进模型。

## 目录

- [使用本包](#use-this-package)
- [实现理解](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

与 IM 行（`@deepseek-ai/dsh-im`、`@deepseek-ai/dsh-im-connector`）及 `@deepseek-ai/cordis-plugin-im-adapter-clawbot` 适配器行一起挂载。在 Bots 页用微信扫码创建 bot；绑定 token 存入 profile 凭据库。bot 的 `access` 规则决定准入聊天与消息到达的 dispatcher 会话。

不要与 `@deepseek-ai/dsh-im-session-commands` 同时挂载：两者都以 prepend 注册 `im/message` 监听器且都认领 `/new`，两个 prepend 监听器之间的派发顺序不保证。

### 命令

| 命令 | 行为 |
|---|---|
| `/new` | 重置本聊天活跃会话（原生 reset 回执；下一轮使用新上下文） |
| `/list` | 编号列出默认 chat 为本聊天的会话 |
| `/rm <n>` | 重置编号 `<n>` 的会话 |
| `/switch <n>` | 本聊天后续消息改投编号 `<n>` 的会话；无覆盖时按默认路由放行 |

命令回复本地化（`zh` / `en`）；命令文本不进模型。

-----

<a id="understand-the-implementation"></a>
## 实现理解

connector 包注册平台（适配器、adapterConfig、扫码 provision、就绪检查），并拥有每聊天会话命令层：prepend 的 `im/message` 监听器认领四个命令，在自有存储域维护每聊天会话 key 注册表与活跃覆盖；被覆盖聊天的消息经 `ctx.im.sessions.deliver` 投递。重置走 `ctx.im.sessions.reset` 带 `operationId` 与 `expectedGeneration`，重放与重启不会重复重置。

-----

<a id="further-exploration"></a>
## 进一步探索

- [IM host 服务](../im/README.zh.md) — 准入规则、托管会话、dispatcher。
- [IM connector](../im-connector/README.zh.md) — bot 记录、provision、就绪。
- [会话命令先例](../im-session-commands/README.zh.md) — durable 命令回执、权限、locale。

-----

<a id="model-experience"></a>
## 模型体验

间接：托管会话把聊天消息作为回合触发，经 `im_*` 工具发布。命令层本身不调模型。

#### KV Cache 效应

独立：插件不发起模型请求、不向请求追加文本；命令回复发布到聊天，不进模型上下文。

## 已知限制与待办

<a id="known-limitations-and-deferred-work"></a>

以下约束适用于 `@deepseek-ai/dsh-im-connector-clawbot`：

- ClawBot 仅个人：无群聊、无线程；每个 bot 一个微信对话窗口。
- iLink bot token 不可刷新；失效需重扫码，由就绪检查与失败回执暴露。
- `/rm` 是重置+隐藏；聊天存储历史在保留期结束前仍在。
- `/switch` 只影响命令之后到达的消息；在途回合跑完自身会话。
- 主动发送（`im_send` 不带引用）复用该聊天最近一条入站消息的 context token 缓存；尚无入站时发送报错，不会静默丢弃。
- 入站媒体由适配器本地化到主机临时路径，因此部署需在其 `im` 行开启 `media.source.file`，入站消息才能把这些 `file:` 源带入会话。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

命令层有意不与 `@deepseek-ai/dsh-im-session-commands` 共享监听器：两个都认领 `/new` 的 prepend `im/message` 监听器没有保证的顺序，同时挂载会让 `/new` 行为不确定。覆盖注册表保留在本包自有存储域。

</details>
