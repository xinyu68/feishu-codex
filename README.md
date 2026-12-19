<div align="center">
  <img src="desktop/assets/icon.png" alt="Feishu Codex" width="88" height="88" />
  <h1>Feishu Codex</h1>
  <p><strong>电脑上开始，飞书里继续。</strong></p>
  <p>在飞书里继续电脑上的 Codex 会话，查看进度，接收结果。</p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2563eb.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Platform-Windows_x64-0078d4.svg" alt="Windows x64" />
    <a href="https://github.com/xinyu68/feishu-codex/actions/workflows/ci.yml"><img src="https://github.com/xinyu68/feishu-codex/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  </p>
  <p>
    <a href="https://github.com/xinyu68/feishu-codex/releases/latest">下载 Windows 版</a> ·
    <a href="docs/getting-started.md">配置指南</a> ·
    <a href="docs/usage.md">使用帮助</a> ·
    <a href="docs/development.md">源码构建</a> ·
    <a href="https://github.com/xinyu68/feishu-codex/issues">问题反馈</a>
  </p>
</div>

---

在电脑上让 Codex 排查一个问题，出门后用飞书私聊机器人，发 `/recent` 选中刚才的会话，就能接着问“定位到原因了吗？”任务仍在你的 Windows 电脑上运行，长回复会自动分段，超长内容会附上 Markdown 全文。

> Continue your local Codex conversations from Feishu. Review progress on your phone and pick up the same thread on Windows.

以下说明和截图使用演示数据，对应 `main` 分支，已发布的 Windows 安装包请参阅 [v1.0.12 使用说明](https://github.com/xinyu68/feishu-codex/tree/v1.0.12#readme)。

![运行记录，按群聊、发起人或任务内容查找，并查看耗时和结果](docs/images/records.png)

<details>
<summary>查看群聊管理和机器人配置检查</summary>

在「访问管理」按群名确认要启用的群，点开群聊可以查看或重置该群的 Codex 会话。

![群聊访问管理](docs/images/groups.png)

在「应用设置」检查机器人配置，查看缺失的权限、事件和回调，按需复制权限配置。

![机器人配置检查](docs/images/permissions.png)

</details>

## 在飞书里工作

| 你想做什么 | 怎么操作 |
| --- | --- |
| 继续桌面任务 | 在私聊里发 `/recent` 找最近的会话，或用 `/project` 和 `/session` 按项目选择。两端共用会话的模型和推理强度 |
| 在手机上收结果 | 可以告诉 Codex「做完飞书通知我」，也能指定发送报告或图片。用 `/result` 找回上次的完整回复 |
| 在群里讨论问题 | 启用可信群后，引用一条消息并 @机器人。回复会关联原问题，每个群使用独立会话，不同群可以并行处理 |
| 回看谁发起了任务 | 在「运行记录」按群名、发起人或摘要搜索，查看请求、结果及耗时。已结束的任务记录保留 30 天 |
| 调整回复方式 | 在「对话与通知」分别设置[通用、私聊和群聊指令](docs/usage.md#对话指令)，从下一条飞书提问起生效 |

## 开始使用

1. 在 Windows x64 上安装并登录官方 Codex，确认能独立使用。在 [Releases](https://github.com/xinyu68/feishu-codex/releases/latest) 下载并安装 Feishu Codex。
2. 按[配置指南](docs/getting-started.md)在飞书开放平台创建自建应用，启用机器人和长连接。仅需私聊时，可复制「基础私聊」权限配置。事件和卡片回调需单独设置。
3. 在 Feishu Codex 填入 App ID 和 App Secret。连接后到「应用设置 → 飞书连接 → 机器人配置检查」查看检测结果。修改飞书应用配置并发布新版本后，点击「重新检测」。
4. 在飞书里私聊机器人，发一条消息。回到「访问管理 → 私聊账号」点开自己的账号，点击「允许私聊」。首次授权无需查找账号 ID。
5. 从 Feishu Codex 打开 Codex，在飞书私聊发送 `/recent` 选择会话，或发 `/new` 后直接提问。

**看到“Codex 已打开，但尚未连接飞书”时**，先等桌面任务完成，再点「连接飞书 → 重启并连接」。这会关闭并重新打开独立启动的 Codex，已保存的会话会保留。

## 常用命令

在管理页右上角点「飞书命令」即可查阅和复制。飞书私聊发送 `/help`，群里发送 `@机器人 /help`。详见[命令说明和用法](docs/usage.md#飞书操作)。

| 命令 | 用途 |
| --- | --- |
| `/project` | 选择本机项目 |
| `/session` | 选择当前项目的历史会话 |
| `/new` | 新建会话 |
| `/stop` | 私聊停止当前会话的任务，群聊停止自己的任务或取消排队 |
| `/model`、`/effort` | 设置模型与推理强度 |
| `/status` | 查看当前项目、会话与运行状态 |
| `/usage` | 查看账号套餐余量（需要对应账号能力） |
| `/help`、`/more` | 查看帮助、打开私聊更多设置 |
| `/recent`、`/tasks` | 最近会话、运行中的任务 |
| `/result` | 再次获取最近一次完整结果 |
| `/enable`、`/disable` | 管理员启用或停用当前群 |

普通工作要求直接发消息即可。切换会话不会自动停止旧任务。收到通知也不会自动切换飞书会话，点击卡片上的“切换到此会话”后才切换。

### 在群聊中使用

把机器人拉进群后，新群默认关闭。在「访问管理 → 群聊」里按群名启用，或由机器人管理员在群里 @机器人 发送 `/enable`。群成员可用 `/help`、`/tasks`、`/status`、`/stop` 和 `/result`，发命令时也需要 @机器人。

第一次实际提问会创建 `[群聊] 群名` 会话。各群共用群聊默认工作目录，文件可能相互影响。机器人只在被 @ 时处理请求，需要补充信息时可[按需读取本群近期文字](docs/usage.md#会话与访问权限)。

> **只启用完全可信的群。** 启用后，当前和未来的群成员都能提问。默认群聊指令要求 Codex 仅为普通成员查询和分析。这个限制依靠模型遵守提示词，Codex 仍有完整的本机操作权限。

## 使用前了解

- **运行权限**：Codex 以当前 Windows 用户身份执行任务，默认完整本机权限、不启用 Codex 沙箱、不等待执行审批。只授权可信的账号和群，详见 [安全说明](SECURITY.md)。
- **在线条件**：电脑需要保持开机，应用与飞书连接需要运行。睡眠或断网期间不能保证即时处理与通知。
- **兼容范围**：目前支持 Windows x64，已在 Microsoft Store 版 Codex 上验证。桌面接续依赖 Codex 的外部 app-server 连接及 Windows 包上下文启动能力，官方客户端升级后需要复测。
- **数据归属**：配置保存在本机。卸载可选清除应用数据。Codex 账号、历史和项目文件保留。原 Codex 独立入口仍可使用。

Feishu Codex 是独立开源项目，与 OpenAI、飞书及其所属公司无隶属或官方合作关系。

## 开发

技术栈：**Electron · React · TypeScript · Node.js · Codex app-server · 飞书官方 SDK**。

```powershell
git clone https://github.com/xinyu68/feishu-codex.git
cd feishu-codex
npm ci
npm run typecheck
npm test
npm run build
npm run test:ui
npm run package:win
```

开发需要 Windows x64、Node.js 22.13+（建议 Node.js 24）及 Microsoft Edge。安装包自带 Node.js，普通用户无需额外安装。

| 文档 | 内容 |
| --- | --- |
| [配置指南](docs/getting-started.md) | 飞书应用、事件、权限和首次连接 |
| [使用帮助](docs/usage.md) | 双端操作、通知、文件与常见问题 |
| [开发指南](docs/development.md) | 隔离开发、测试和 Windows 打包 |
| [架构说明](DESIGN.md) | 服务边界、线程归属和消息流程 |
| [验收清单](docs/testing.md) | 安装、重装、升级、卸载与双端回归 |
| [更新记录](CHANGELOG.md) | 当前版本功能和修复 |

欢迎通过 [Issue](https://github.com/xinyu68/feishu-codex/issues) 或 Pull Request 参与，提交前请阅读 [贡献指南](CONTRIBUTING.md)。

## 许可证与致谢

采用 [MIT License](LICENSE) 开源。感谢 [Codex Channel Bridge](https://github.com/lsiten/codex-channel-bridge) 为飞书适配与 Codex 集成提供参考。相关版权声明保留在许可证中，详见 [NOTICE.md](NOTICE.md)。
