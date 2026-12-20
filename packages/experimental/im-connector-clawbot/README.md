---
description: "WeChat ClawBot (iLink) bots for the IM connector: QR-code binding, readiness checks and a per-chat session command layer."
kind: "package-reference"
---

# @deepseek-ai/dsh-im-connector-clawbot

English | [中文](README.zh.md)

## Summary

Register the `clawbot` platform with the IM connector: scan a QR code with WeChat to bind a ClawBot (iLink), keep readiness checks, and manage per-chat sessions with slash commands (`/new`, `/list`, `/rm`, `/switch`) that never reach the model.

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

Do not mount `@deepseek-ai/dsh-im-session-commands` together with this package: both prepend an `im/message` listener and both claim `/new`, and the dispatch order between two prepended listeners is not guaranteed.

### Commands

| Command | Behavior |
|---|---|
| `/new` | Reset the chat's active session (native reset receipt; next turn starts fresh context) |
| `/list` | Numbered list of the sessions whose default chat is this chat |
| `/rm <n>` | Reset the session numbered `<n>` |
| `/switch <n>` | Route later messages of this chat to the session numbered `<n>`; messages without an override fall through to default routing |

Command replies are localised (`zh` / `en`); command text never reaches the model.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The connector package registers the platform (adapter, adapter config, provision QR flow, readiness check) and owns the per-chat session command layer: a prepended `im/message` listener claims the four commands, keeps a per-chat registry of hosted session keys with an active override in its own storage domain, and delivers messages of overridden chats through `ctx.im.sessions.deliver`. Resets use `ctx.im.sessions.reset` with `operationId` and `expectedGeneration`, so replays and restarts never reset twice.

-----

<a id="further-exploration"></a>
## Further Exploration

- [IM host service](../im/README.md) — admission rules, hosted sessions, dispatchers.
- [IM connector](../im-connector/README.md) — bot records, provisioning, readiness.
- [Session commands prior art](../im-session-commands/README.md) — durable command receipts, permissions, locale.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the IM host: the command layer answers in chat without calling a model, and hosted sessions receive chat messages as turn triggers and publish through the `im_*` tools.

#### KV Cache effect

Independent: the plugin starts no model request and adds no text to one; command replies are published to the chat, not to a model context.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

The following constraints apply to `@deepseek-ai/dsh-im-connector-clawbot`:

- ClawBot is personal-only: no group chats, no threads; one WeChat conversation window per bot.
- The iLink bot token cannot be refreshed; expiry means re-scanning the QR code, surfaced by readiness checks and failed receipts.
- `/rm` hides and resets a session; the stored chat history remains until retention expires.
- `/switch` affects messages arriving after the command; an in-flight turn finishes on its own session.
- Proactive sends (`im_send` without a quote) reuse the cached context token of the newest inbound message of the chat; with no inbound yet, the send fails instead of being silently dropped.
- Inbound media is localized by the adapter into host temp paths, so a deployment must enable `media.source.file` on its `im` row for received messages to carry those `file:` sources to a session.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The command layer intentionally does not share listeners with `@deepseek-ai/dsh-im-session-commands`: two prepended `im/message` listeners both claiming `/new` have no guaranteed order, so mounting both would make `/new` behaviour nondeterministic. Keep the override registry in this package's own storage domain.

</details>
