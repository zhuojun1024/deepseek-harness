---
description: "微信 ClawBot（iLink）接入 IM connector：扫码绑定与就绪检查。"
kind: "package-reference"
---

# @deepseek-ai/dsh-im-connector-clawbot

[English](README.md) | 中文

## 概述

向 IM connector 注册 `clawbot` 平台：用微信扫码绑定 ClawBot（iLink）、维持就绪检查。每个准入聊天都由 IM host 的默认 dispatcher 会话服务。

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

-----

<a id="understand-the-implementation"></a>
## 实现理解

connector 包向 IM connector 注册平台：适配器、adapterConfig、扫码 provision、就绪检查。准入聊天的消息由 IM host 派发到该聊天的默认会话；connector 自身不做每聊天会话路由。

-----

<a id="further-exploration"></a>
## 进一步探索

- [IM host 服务](../im/README.zh.md) — 准入规则、托管会话、dispatcher。
- [IM connector](../im-connector/README.zh.md) — bot 记录、provision、就绪。

-----

<a id="model-experience"></a>
## 模型体验

间接通过 IM host：聊天的托管会话把消息作为回合触发，经 `im_*` 工具发布回复。

#### KV Cache 效应

独立：connector 只注册平台、不向模型请求追加文本；聊天消息经 IM host 的托管会话进入模型。

## 已知限制与待办

<a id="known-limitations-and-deferred-work"></a>

以下约束适用于 `@deepseek-ai/dsh-im-connector-clawbot`：

- ClawBot 仅个人：无群聊、无线程；每个 bot 一个微信对话窗口。
- iLink bot token 不可刷新；失效需重扫码，由就绪检查与失败回执暴露。
- 主动发送（`im_send` 不带引用）复用该聊天最近一条入站消息的 context token 缓存；尚无入站时发送报错，不会静默丢弃。
- 入站媒体由适配器本地化到主机临时路径，因此部署需在其 `im` 行开启 `media.source.file`，入站消息才能把这些 `file:` 源带入会话。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

connector 自身不挂 `im/message` 监听器；所有聊天路由归 IM host 的 dispatcher。每聊天会话命令层（/new、/list、/rm、/switch）已被有意移除，让每条消息始终走默认 dispatcher 会话。

</details>