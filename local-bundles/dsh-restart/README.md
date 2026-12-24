# DSH Restart

一个极简的本地 DSH 插件：模型可调用 `restart_dsh` 重启 DSH，重启完成后插件自动向发起调用的会话发送一条续跑消息。

## 工作方式

1. 模型调用无参数的 `restart_dsh` 工具，插件把当前会话 id 写入当前 profile 目录的 `.dsh-restart-pending.json`。
2. 插件启动一个脱离旧进程的 Node helper，保存当前 DSH 启动命令，然后通过 DSH 的 `appExit` 请求正常退出。
3. helper 通过 IPC 通道断开感知旧进程退出（脱离 IPC 运行 helper 时轮询 PID），然后使用相同的 Node 可执行文件、参数和工作目录重新启动 DSH。启动环境不写入磁盘，只从旧进程继承，并移除旧的 `DSH_SESSION_ID`。
4. 新 DSH 进程启动完成后，插件读取待续跑标记，调用 `sessionController.resolveAgent(sessionId)` 恢复会话，再 `agent.followup(...)` 一条 `user` 消息，来源为 `session-auto-resume`，提示模型 DSH 已重启完成并继续原任务。
5. 会话日志成功落盘后删除标记，避免下一次普通启动再次发送。

## 目录

- `index.js`：工具、标记读写、启动恢复与插件入口。
- `relaunch.js`：独立启动 helper。
- `cordis.patch.yml`：向 profile 插入插件条目。
- `tests/restart.test.mjs`：标记、恢复、工具调度和真实 helper 重启的测试。

## 使用

将本目录作为本地 DSH bundle 安装到目标 profile。安装后工具列表会出现 `restart_dsh`；也可以直接对模型说“重启一下 DSH”。工具成功返回后旧进程会很快退出，helper 会自动拉起新进程。新进程的启动 URL（内含新的访问 token）会随 stdout 追加到 `.dsh-restart-launcher.log`；如果原页面没有自动重连，可从日志打开新的 URL。该日志可能含访问凭据，应按凭据文件保护。

运行插件测试：

```powershell
cd D:\Documents\workbench\deepseek-harness\dsh-restart
node tests/restart.test.mjs
```

若重启失败，检查当前 profile 目录下的 `.dsh-restart-launcher.log`。重启成功但续跑消息未送达时，待续跑标记会保留，日志中会记录失败原因。

## 范围与限制

- 只能从普通顶层会话调用，子代理会话会被拒绝。
- 不保存启动环境变量；新进程继承 helper 启动时的环境，仅移除 `DSH_SESSION_ID`。若原 DSH 由其他启动环境注入临时凭证，需由原环境保证这些变量对新进程仍然有效。
- 续跑消息必须在会话日志确认保存后才删除标记；未确认保存时保留标记，可能在下一次重启后重试。
- 仅面向本地 DSH CLI host，依赖 `profileContext`、`appReady`、`appExit`。
