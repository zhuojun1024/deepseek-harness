# DSH Android

自用的 Android 16 WebView 壳，用来连接已经暴露到公网的 DSH Web。

它**不内置前端**：页面、`window.__DSH_BOOT__`、客户端插件 bundle 都由 `dsh web` 服务端提供。APK 只负责登录、保存凭据、承载 WebView，以及处理 Android 16 的 edge-to-edge 安全区。

## 已实现（MVP）

- 首屏手动输入服务器地址，默认为空，可填写自己的 HTTPS 域名；
- 手动输入 token，支持直接粘贴 `dsh web` 启动时打印的整条 URL；
- 先用 `GET /?token=...` 预检：303 视为 token 有效，401/403/404/5xx/代理登录页分别提示；
- 预检通过后 WebView 加载 `/?token=...`，由服务端 303 设置 HttpOnly Cookie；有效期由 `cookieMaxAgeDays` 决定（默认 30 天）；
- 只有 WebView 真正跳转到干净地址后才保存，避免保存坏 token；
- 下次启动优先使用 WebView Cookie 直接进主页；Cookie 失效时才用保存的 token 重新换取；
- token 用 AndroidKeyStore AES/GCM 加密后存入应用私有 SharedPreferences；
- Android 16 edge-to-edge：
  - 顶部 padding = `systemBars ∪ displayCutout`；
  - 底部 padding = `max(systemBars.bottom, ime.bottom)`；
  - 状态栏、手势提示线、导航栏、IME 都不会遮挡页面或输入框；
  - 键盘弹出时自动把焦点输入框滚入可视区；
- 返回手势：优先 WebView 历史，其余场景弹退出确认；确认后停止后台监听、清除全部通知再退出（服务进入 stopped 状态，系统不会自动复活），33+ 使用 `OnBackInvokedCallback`；
- HTTPS-only、禁止 cleartext、禁止 mixed content、TLS 错误一律取消、禁止 file/content 访问；
- 文件选择、下载（带 Cookie）、外部链接交给系统浏览器；
- 下载文件名优先取下载地址的 `path` 查询参数，其次响应头 `Content-Disposition`，最后按 URL 推导：WebView 的下载监听不保证交出响应头里的文件名，只按 URL 和 MIME 推导会把 `application/octet-stream` 存成 `.bin`；
- 登录后启动前台服务，通过独立的 API operator 订阅 `$events` 的 `api-session/status`；一轮 Agent 从 running 变为 idle（会话结束）且 App 不在前台时发通知；
- 同一事件流里的 `approval/request` 与 `user-questions/request` waterfall 只读不答：请求出现时发“提问与审批提醒”，请求在任意客户端被回答或取消（收到对应 `cancel` 帧）时自动撤掉通知；
- 完成通知优先显示会话标题；标题不可用时回退为“DSH 会话完成”；
- 点击完成通知直接打开对应会话；点击常驻通知回到 App；前台服务常驻通知带“停止”；Android 13+ 启动时请求通知权限。

## 变更

- 0.2.5：修复 App 内无法预览 HTML 文件的问题。DSH Web 的交互式 HTML 预览（设置里开启“开发者工具/显示代码工作视图”后生效）用 `blob:` URL 作 iframe 的 `src` 渲染；壳的 `shouldOverrideUrlLoading` 原先把所有非 http/https 协议一律拦截（返回 `true`），子框架导航也被吞掉，预览区域因此一片空白。现在只接管主框架导航，子框架一律交给 WebView（与桌面浏览器一致）。附带变化：页内指向外部站点的 iframe（如内置浏览器面板）也不再转交系统浏览器，而是直接在 App 内渲染。静态预览（未开启开发者工具时的 `srcdoc` 渲染）不走导航，原本就不受影响；
- 0.2.4：新增“提问与审批提醒”：后台监听读取同一个 `$events` 流里的 `approval/request`、`user-questions/request` waterfall（只读不答），在 App 不在前台时发高优先级通知，正文显示工具名或提问内容，点击直接打开对应会话；请求在任意客户端被回答/取消后收到 `cancel` 帧，通知自动消失，回到前台也会清空；
- 0.2.3：修复下载后文件后缀变成 `.bin` 的问题：WebView 的下载监听给出的 `Content-Disposition` 可能不含文件名，Android 只能按 URL 末段和 MIME 推导；现在优先用下载地址里的 `path` 参数命名，并解析 `filename*` 的中文名，同时去掉路径分隔符等非法字符；
- 0.2.2：完成通知显示会话标题，点击通知直接打开对应会话；标题从 `session/list` 的 `projections.values.title` 读取，运行开始和完成时按需刷新，缺失时回退为“DSH 会话完成”；
- 0.2.1：会话完成和登录失效通知改用新的高优先级通知渠道，显式使用系统默认提示音并启用震动；旧的静默通知渠道会被移除；
- 0.2.0：新增后台会话完成通知（独立 API operator + `$events`，仅 App 不在前台时提醒）；新增通知权限、前台服务、通知渠道和通知小图标；`session/list` 预读当前 running 会话，避免监听启动时已在跑的任务漏提醒；token 失效时发“登录已失效”通知，点击直达登录页；
- 0.1.1：修复首次登录时地址栏裸域名被误当成 token 的问题；图标换成白色背景 + 黑色虎鲸的自适应图标。

## 不包含

- 超级岛/焦点通知的原生适配：当前发的是标准通知；超级岛需要小米的岛通知权限（见下文），不是标准 Android 通知 API 能直接拿到的；
- 后台审批：服务收到 approval/user-question waterfall 只读不答（只用来发提醒），审批仍由前台 WebView 处理；后台遇到审批时任务会停在那里等回答，不会“完成”；
- 扫码登录、设备配对、按设备撤销；
- 相机/麦克风权限（语音输入会被拒绝）；
- 退出登录按钮；需要重新登录时清除应用数据即可。

## 构建

要求：

- JDK 17；
- Android SDK Platform 36、Build-Tools 36.0.0；
- Gradle 8.13（仓库已带 wrapper；wrapper 的下载地址指向腾讯云镜像）。

`local.properties` 里的 `sdk.dir` 按本机 SDK 路径修改，然后：

```powershell
cd android
.\gradlew.bat assembleDebug assembleRelease
```

release 签名需要 `keystore.properties` 和 `keystore/dsh-release.jks`；缺失时 release 包不签名。

产物：

```
android/app/build/outputs/apk/debug/app-debug.apk
android/app/build/outputs/apk/release/app-release.apk
```

release 包已经用本机生成的密钥签名，包名为 `com.dsh.webview`，可以直接安装：

```powershell
adb install -r android/app/build/outputs/apk/release/app-release.apk
```

debug 包的 applicationId 带 `.debug` 后缀（`com.dsh.webview.debug`），用于调试，可以和 release 包共存。

新包名与旧版不同，不能覆盖升级；新 APK 会作为独立应用安装，旧版及其本地登录数据仍会保留。首次安装后需要重新输入服务器地址和 token，并会多一个通知权限弹窗；确认不再需要旧版后可以手动卸载旧应用。

签名材料：

- `android/keystore/dsh-release.jks`：release 签名密钥；
- `android/keystore.properties`：密钥口令和别名。

这两个文件已在 `android/.gitignore` 中忽略，**请自行备份**。以后升级 release APK 必须用同一把密钥签名，否则需要先卸载旧版本。如果换一台机器构建，把这两个文件一起带过去即可。

## 登录流程

1. 输入地址（可省略 `https://`）和 token；
2. App 请求 `https://<host>/?token=<token>`，不跟随重定向：
   - `303` 且 `Location` 指向站点根路径/`index.html`：通过；
   - `401`：token 无效或过期；
   - `403`：`--trusted-host` 未包含该域名；
   - `404`：路径前缀不对；
   - `200`：服务端没有走 token 登录（即使返回 DSH 页面也会提示），或返回的是 NAS/代理登录页；
3. WebView 加载同一个 URL，服务端 303 设置 Cookie 并跳到干净地址；
4. App 确认最终 URL 同源、且不再包含 `token=`，保存 host + token；
5. 再次启动时：
   - WebView Cookie 还在：直接加载 `https://<host>/`；
   - Cookie 失效但 token 还有效：自动用 token 重新换取；
   - token 也失效：回到登录页，粘贴新 token；
6. 进入主页后启动后台监听服务（见下文）。

## 后台完成通知

登录成功/下次直接进主页后，App 启动一个 `specialUse` 前台服务。服务不依赖 WebView 的 Cookie 或 JavaScript：

1. 用保存的进程 token 请求 `GET /connect?token=...&interactions=answer`，得到一个**独立 API operator** Cookie；
   - 不能使用 WebView 的浏览器 Cookie：它属于 WebView peer，同一 peer 再开 WebSocket 会被 409 拒绝；
   - 也不能用 `interactions=none`：DSH 禁止 passive peer 订阅 `$events`，必须声明 `answer`。服务只读事件流，不回答 approval/user-question waterfall，审批仍由前台 WebView 回答；
2. 打开 `wss://<host>/api/remote.mux`，发送 `$events` 的 `open`；
3. 在打开事件流前先调用一次 `session/list`（`payload.args._request = {}`），把当前 `running: true` 的会话放进内存集合，避免“服务刚启动时任务已经在跑”的场景漏提醒；
4. 监听 `api-session/status` 事件，参数是 `(sessionId, running)`：
   - `running: true` 记录，并在标题缓存缺失时补一次 `session/list`；
   - `running: false` 且之前在集合里：移除；只有当 App 没有窗口焦点时发通知；
5. 通知标题优先使用 `session/list` 返回的 `items[].projections.values.title`；缓存缺失时在通知前用短超时补查，仍取不到则显示“DSH 会话完成”，不显示 sessionId；
6. 通知携带 sessionId，点击后 `MainActivity` 把 DSH Web 持久化的 `dsh.sessions.current` 选择写成该会话；当前已经选中该会话时不刷新，否则刷新页面恢复对应会话窗口；
7. App 通过 `onWindowFocusChanged`/`onPause`/`onResume` 维护前台标志；回到前台后完成的轮次不会补发通知；
8. 服务断线按退避重连：Wi-Fi 2s→60s，蜂窝/无网络 2s→5min；WebSocket 保活 ping 为 Wi-Fi 60s、蜂窝 120s。默认网络从蜂窝切到 Wi-Fi 且流未连接时立即重连，Wi-Fi 切到蜂窝时关闭当前连接并按蜂窝上限重连；每次重连重新换取 operator Cookie（peer 随 WebSocket 关闭而释放）；token 失效（401/403）时停止服务，并发一条“登录已失效”通知；点击通知打开登录页（地址保留、token 清空），重新登录后会再次启动。

### 提问与审批提醒

同一个事件流还会投递 `approval/request`（工具需要权限）和 `user-questions/request`（`ask_user_question` 提问）的 waterfall 帧。服务只解析、不回答：

1. `waterfall` 帧带 `event`、`eventId`、`agentId`（就是 sessionId）和 `request`；网关已把 `agent`、`signal` 投影掉；
2. App 不在前台时发一条高优先级通知（渠道“提问与审批提醒”）：
   - 审批：正文“需要批准：<工具名>”，展开显示需求方的原因（优先 `displayReason.zh`，其次 `displayReason.en`，最后 `reason`）；
   - 提问：正文是第一个问题的 `question`（缺失时 `header`，再缺失用“有提问等待你回答”），展开显示 `detail`；
   - 标题沿用会话标题，取不到时显示“DSH 需要你处理”；
3. 同会话同类请求共用一个通知 id（审批 `0x4000`、提问 `0x5000` 加会话哈希），新请求替换旧的，`setOnlyAlertOnce` 避免连发时反复响铃；
4. 请求在任意客户端被回答或取消时，Host 会给其余客户端补发 `{type:"cancel",eventId}`，服务据此撤掉对应通知；点击通知、回到前台也会清掉（`MainActivity.onResume`）；
5. 通知不替用户回答：DSH 的 waterfall 由前台 WebView 认领，后台只负责提醒。

### 权限与系统限制

- Android 13+ 需要通知权限；首次启动会请求，拒绝后不显示通知（前台服务仍可能运行，但通知栏里看不到完成提醒）；
- 前台服务需要 `FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_DATA_SYNC`、`FOREGROUND_SERVICE_SPECIAL_USE` 权限；Manifest 中声明 `dataSync|specialUse`，Android 14+ 运行时使用 `specialUse`；
- 监听服务判断默认网络类型（Wi-Fi/蜂窝）需要 `ACCESS_NETWORK_STATE`，缺少时服务在 `onCreate` 注册网络回调即抛 SecurityException 崩溃；
- token 失效时会发一条独立的“登录已失效”通知（高优先级渠道“登录提醒”），点击后会直接打开登录页；如果通知权限被拒绝，则只能手动清数据/重新登录；
- 小米澎湃 OS 需要允许 DSH 的通知，并把省电策略设为“无限制”/允许自启动（不同版本路径不同）；否则系统可能在锁屏/后台一段时间后杀掉服务；
- 前台服务常驻通知是系统要求，不代表“前台有会话完成时也通知”；完成通知只在 App 无焦点时发；
- 0.2.1 起，完成通知、登录失效通知和 0.2.4 的提问/审批提醒使用高优先级渠道，使用系统默认提示音并启用震动；常驻的“后台监听中”通知仍是低优先级静默通知，避免监听启动时反复打扰；
- 如果完成通知仍然无声，检查系统是否处于静音/免打扰，以及 DSH 通知渠道的“声音/震动”开关；App 不会绕过系统的免打扰设置；
- 前台服务通知的“停止”会停止监听；下次打开 App 会重新启动。想临时不提醒可以点它，或关闭通知权限。通过返回确认退出 App 也会停止监听并清空通知，与点“停止”等效。

### 超级岛

当前实现是**标准 Android 通知**，不保证出现在小米超级岛。小米的“焦点通知/岛通知”走的是另一套协议：在本地通知上添加 `miui.focus.param`（以及 `miui.focus.pics` 等）扩展字段，并且需要向小米申请**岛通知权限/白名单**（官方文档里有邮件申请模板和 MiPush 接入方式）。个人侧载应用需要按文档申请并通过审核，能否拿到不保证，所以本次没有把 `miui.focus.*` 硬塞进通知里。

官方入口：

- 焦点通知/岛通知客户端与 MiPush 接入：<https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2131>
- 权限与模板说明：<https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2132>

如果只想先把通知稳定跑通，当前版本即可；要上超级岛，可选：

1. 用已注册的 MiPush appid 向小米申请岛通知权限，再在完成通知上补 `miui.focus.param`；
2. 用 LSPosed/Xposed 模块把标准通知注入超级岛（例如 `HyperIslandCustom`/`HyperIsland` 这类社区模块），但这是系统版本相关的额外模块，不属于本 APK；
3. 如果 HyperOS 3.1 使用 Android 16 Live Updates 的标准 API，可能能用标准 Live Update，但需要在目标机上验证，当前没有实现。

## 关于 token 和 Cookie

`dsh web` 启动时打印在 URL 里的是**进程 token**（launch token），服务器重启/重新部署后会变化。它和 WebView 的登录 Cookie 是两回事：

- **launch token**：进程级随机值，没有单独的有效期；进程重启后服务端会生成新值，旧值立即失效。它只用于 `/` 和 `/connect` 的交换；
- **浏览器 Cookie**：WebView 用 launch token 交换到的登录 Cookie，有效期由 `cookieMaxAgeDays` 决定（默认 30 天）。Cookie 用 `$DSH_HOME/.credentials.yaml` 里持久化的签名密钥签发，所以服务器重启后浏览器 Cookie 仍然有效，主页通常还能直接进；
- **API operator Cookie**：0.2.0 的后台监听用 launch token 调 `/connect` 换到，也用同一个 Cookie 有效期；但它的 payload 里带 operator 的 peer id。服务器重启后这个 peer 已经不存在，所以旧 API Cookie 即使未到有效期也会 401，必须用新 launch token 重新换；
- **如果服务器配置了 `permanentToken`**：App 的 token 直接填这个永久 token。它和进程 token 并行生效，服务器重启后后台监听仍能用同一个值重新换 operator，不需要重新登录；这需要服务端 DSH 版本包含永久 token 支持；
- **所以**：重启后“主页能进”不等于“后台提醒还能用”。主页靠浏览器 Cookie；后台提醒靠新的 launch token（或配置的永久 token）。0.2.0 在后台监听失效时会发“登录已失效”通知，点它重新登录即可；
- Cookie 的过期时间是**签发时**写死的：把 `cookieMaxAgeDays` 改大不会延长已经签发的 Cookie；改小会让签发时有效期超过新上限的旧 Cookie 被拒绝（源码会检查 `expiresAt - issuedAt`），需要重新登录；
- 手机丢失：没有远程撤销；请清理应用数据或改服务端配置。

## Android 16 适配说明

- `targetSdk 36`、`minSdk 30`；
- `Window.setDecorFitsSystemWindows(false)` 后，root 自己消费 insets；
- `windowSoftInputMode="adjustNothing"`，键盘高度完全由 `WindowInsets.Type.ime()` 处理，避免 `adjustResize` 与手动 padding 双重缩放；
- 状态栏/导航栏透明；窗口背景（`windowBackground`）与 DSH 页面基础背景一致（浅色 `#FFFFFF`，深色 `#151517`），root 不重复绘制背景，避免 overdraw；
- WebView 不再加 `fitsSystemWindows`，避免二次 padding；
- 横向时同时处理左右 cutout inset。

## 构建验证

- release：`com.dsh.webview` 0.2.4（versionCode 9），minSdk 30 / targetSdk 36，APK Signature Scheme v2，`zipalign -c 4` 通过；
- 权限：`INTERNET`、`POST_NOTIFICATIONS`、`VIBRATE`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_DATA_SYNC`、`FOREGROUND_SERVICE_SPECIAL_USE`；
- `lintRelease`：0 errors，6 warnings（备份属性、布局合并、按钮样式、OkHttp 有新版本等提示，不影响构建）；
- 用本地 DSH web 实例验证了：
  - `GET /connect?token=...&interactions=answer` 返回 302 和 operator Cookie；
  - 带 Cookie + Origin 打开 `/api/remote.mux` 并发送 `$events`，收到 `ready`；
  - 在同一 WebSocket 打开期间用 operator Cookie 调用 `POST /api/session/list`，`payload.args._request = {}` 返回 200；修正前 `args: {}` 会报 `missing "_request"`；
  - 未触发真实 running→idle 轮次（临时实例没有跑模型），状态事件解析按源码字段实现；
- 线上实例的 `https://<host>/` 与 `/?token=invalid` 在 0.1.1 时返回 401；0.2.0 复用同一登录链路；
- 构建环境未连接真机/模拟器；标题显示、通知点击跳转、HyperOS 后台存活以及完成/提问/审批三类提醒的实际到达需要在手机上确认。

## 已知限制

- 页面内切换 DSH 主题（不跟随系统）时，原生状态栏图标颜色不会跟着变；
- 页面内的 blob 下载无法保存，会提示用桌面端；
- 后台服务依赖小米的后台策略；被系统杀掉后，在下一次打开 App 前不会提醒；
- 通知是标准通知，不保证进超级岛；
- 后台遇到审批/用户提问时，服务不会代替用户回答，任务会停在等待状态，因此不会触发“完成”通知；0.2.4 起会先发一条“提问与审批提醒”，回答仍要打开 App 在前台完成；
- `api-session/status` 只表示 Agent 从 running 变 idle，abort/error 也会触发，因此通知里的“已完成”在失败时也按“本轮结束”理解；
- 监听启动前/重连窗口内已经结束的轮次可能漏掉；服务启动时会用 `session/list` 补一次当前 running 状态，但不能覆盖所有断线窗口；
- 完成通知的标题来自 `session/list` 的标题投影；极新的会话或服务端没有标题缓存时可能取不到，此时回退为“DSH 会话完成”，不会显示 sessionId；缺失标题时会先做一次短超时查询，网络慢时声音/震动可能延迟数秒；
- 点击通知通过 DSH Web 的 `dsh.sessions.current` 选择键恢复会话；如果 Web 客户端未来更换该键或修改启动恢复逻辑，APK 需要同步更新；
- 没有自签名证书例外；证书必须是系统信任的 CA 签发；
- 没有自动更新。

## 目录

```
android/
  app/src/main/java/com/dsh/webview/
    MainActivity.java          Activity、WebView、登录流程、insets、前台状态
    SessionMonitorService.java 前台服务、API operator、$events、完成通知
    AppVisibility.java         进程内前台/焦点标志
    TokenStore.java            AndroidKeyStore + SharedPreferences
    UrlTools.java              地址/token 规范化、同源判断、/connect URL
  app/src/main/res/            布局、主题、颜色、图标、通知小图标
```

超级岛属于系统级能力，不建议继续往这个壳里塞；标准通知已经由独立前台服务完成。如果后面拿到小米权限或决定走 LSPosed 模块，再单独做。
