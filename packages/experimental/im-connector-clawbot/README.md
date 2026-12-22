---
description: "WeChat ClawBot (iLink) bots for the IM connector: QR-code binding and readiness checks."
kind: "package-reference"
---

# @deepseek-ai/dsh-im-connector-clawbot

English | [中文](README.zh.md)

## Summary

Register the `clawbot` platform with the IM connector: scan a QR code with WeChat to bind a ClawBot (iLink) and keep readiness checks. Every admitted chat is served by the IM host's default dispatcher session.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount alongside the IM rows (`@deepseek-ai/dsh-im`, `@deepseek-ai/dsh-im-connector`) and the adapter row for `@deepseek-ai/cordis-plugin-im-adapter-clawbot`. Create the bot on the Bots page by scanning the QR code with WeChat; the bound token is stored in the profile credential store. A bot's `access` rule decides which chats it admits and which dispatcher session its messages reach.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The connector package registers the platform with the IM connector: the adapter, its config, the provision QR flow and the readiness check. Messages of an admitted chat are dispatched by the IM host to that chat's default session; the connector adds no per-chat session routing of its own.

-----

<a id="further-exploration"></a>
## Further Exploration

- [IM host service](../im/README.md) — admission rules, hosted sessions, dispatchers.
- [IM connector](../im-connector/README.md) — bot records, provisioning, readiness.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the IM host: a chat's hosted session receives its messages as turn triggers and publishes replies through the `im_*` tools.

#### KV Cache effect

Independent: the connector registers the platform and adds no text to a model request; chat messages reach models through the IM host's hosted sessions.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

The following constraints apply to `@deepseek-ai/dsh-im-connector-clawbot`:

- ClawBot is personal-only: no group chats, no threads; one WeChat conversation window per bot.
- The iLink bot token cannot be refreshed; expiry means re-scanning the QR code, surfaced by readiness checks and failed receipts.
- Proactive sends (`im_send` without a quote) reuse the cached context token of the newest inbound message of the chat; with no inbound yet, the send fails instead of being silently dropped.
- Inbound media is localized by the adapter into host temp paths, so a deployment must enable `media.source.file` on its `im` row for received messages to carry those `file:` sources to a session.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The connector mounts no `im/message` listener of its own; all chat routing belongs to the IM host's dispatcher. A per-chat session command layer (`/new`, `/list`, `/rm`, `/switch`) was removed deliberately so every message always uses the default dispatcher session.

</details>