# Windows 桌面连接

官方 Codex 桌面管理 app-server 和浏览器授权。Feishu Codex 只启动自己的消息服务。

1. 安装器通过 scripts/desktop-link.ps1 备份当前用户的 CODEX_CLI_PATH，并注册独立于安装目录的版本化启动组件。安装时已打开的桌面需重启一次。
2. 官方桌面正常启动 CLI。DesktopLink.cs 为主 app-server 调用选择当前应用包的 codex.exe，其他命令直接转交。desktop-link.cjs 在桌面标准输入输出和本机回环 WebSocket 之间转发消息。每次启动分配随机端口和凭据。连接组件尚未接收桌面请求就失败时，启动器可将原参数交给官方 CLI，飞书保持暂停。
3. desktop/host.mjs 验证桌面、启动组件、代理和后台的进程关系、监听地址及已建立连接，再检查登录状态。只有一个匹配实例时才允许写入。每次重连都重新读取地址和凭据。中断的请求不会自动重发。
4. 默认退出、强制退出飞书或应用升级均保留官方桌面。托盘的“退出全部服务”需另行确认并通过双方空闲检查。卸载会恢复原设置。独立修复入口见 [使用指南](../docs/usage.md)。

## 验证

在 Windows x64 执行 `npm ci`、`npm run typecheck`、`npm test` 和 `npm run package:win`。本地安装后运行 `node scripts/desktop-host-integration.mjs` 可只读核对连接归属。验证两种启动顺序、飞书重开、桌面重开、两端继续同一会话、浏览器站点授权以及退出过程中保留活动任务。Codex 更新后应重新验证这些行为。
