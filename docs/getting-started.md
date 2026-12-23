# 安装与飞书配置

## 准备

- Windows x64，已安装并登录官方 Codex，能够在桌面正常开始任务。
- 一个可创建自建应用的飞书账号。组织策略可能要求管理员审批权限和发布。
- 本机能够连接飞书和你使用的 Codex 模型服务。

在 [Releases](https://github.com/xinyu68/feishu-codex/releases/latest) 下载最新的 `Feishu-Codex-版本号-Setup.exe`，双击安装。安装时选择父目录，向导会补上 `Feishu Codex` 文件夹，并显示最终安装路径。

## 1. 创建飞书机器人

打开 [飞书开放平台](https://open.feishu.cn/app)，创建企业自建应用，添加 **机器人** 能力。在“凭证与基础信息”获取 App ID 和 App Secret。

密钥只填到本机应用中，不要写入代码、Issue 或公开截图。为 Feishu Codex 使用独立的飞书应用，避免与其他 Agent 争抢消息事件。

## 2. 开通应用权限

在首次连接页或“应用设置 → 飞书连接 → 机器人配置检查 → 查看详情”选择范围，点击“复制权限配置”。在飞书开发者后台打开当前应用的“权限管理 → 批量导入/导出权限”，粘贴 JSON 并核对申请项。只用私聊收发文字可选“基础私聊”。“完整功能”还包含读取机器人所在群消息、通讯录基本信息等权限，请按实际需要开通。

两套配置都使用应用身份，包含检查应用自身配置所需的权限。批量导入只处理权限，事件和卡片回调仍须按下一节单独配置。

| 功能 | 权限标识 |
| --- | --- |
| 检查机器人自身配置 | `application:application:self_manage` |
| 接收用户发给机器人的单聊消息 | `im:message.p2p_msg:readonly` |
| 发送、回复消息和更新进度卡片 | `im:message:send_as_bot` |
| 在群中接收 @机器人 的消息 | `im:message.group_at_msg:readonly` |
| 同步机器人所在群、群名和头像 | `im:chat:read` |
| 接收机器人进群和被移出群事件 | `im:chat.members:bot_access` |
| 读取引用原文、下载消息中的图片或文件 | `im:message:readonly` |
| 上传图片或文件 | `im:resource` |
| 读取用户姓名和头像 | `contact:contact.base:readonly`、`contact:user.base:readonly` |
| 添加和移除处理中的表情回复 | `im:message.reactions:write_only` |
| 按需读取本群近期文字（可选） | `im:message.group_msg`，并具备 `im:message:readonly` 或 `im:message` |

可选的姓名和头像来自[获取单个用户信息](https://open.feishu.cn/document/server-docs/contact-v3/user/get)。请按应用的通讯录权限和可见范围配置，无法获取时可直接使用本地备注。群里只处理 @机器人的消息。需要补充原文时，请引用消息再 @机器人。如果飞书不允许读取该消息，请直接粘贴相关内容。

以开放平台当前显示的权限要求为准，相关接口见 [接收消息](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive)、[获取会话历史消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list)、[发送消息](https://open.feishu.cn/document/server-docs/im-v1/message/create)、[添加表情回复](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create)。

## 3. 连接应用并订阅事件

1. 首次配置时打开 Feishu Codex 会进入“连接飞书机器人”页。已有配置时，打开“应用设置 → 修改凭证”。
2. 填入 App ID 和 App Secret，点击“保存并连接”。
3. 回到飞书开放平台“事件与回调”，选择 **使用长连接接收事件**。如果平台提示尚未建立连接，先确认本机应用运行且凭据验证成功。
4. 在事件配置中添加 **接收消息 v2.0**（`im.message.receive_v1`）。需要实时同步群聊时，再订阅机器人进群（`im.chat.member.bot.added_v1`）、机器人被移出群（`im.chat.member.bot.deleted_v1`）、解散群（`im.chat.disbanded_v1`）和群配置修改（`im.chat.updated_v1`）。
5. 在回调配置中启用 **卡片回传交互**：`card.action.trigger`，使用长连接接收回调，使项目选择、会话切换等按钮生效。
6. 创建并发布应用版本，设置可用范围，按组织要求完成审批。
7. 在“应用设置 → 飞书连接”点击“重新检测”，查看生效的权限、事件和回调。应用启动后首次连上飞书、更换凭证后连接成功及收到明确的权限错误时，也会自动检查。

私聊收发配置缺失时，主界面会提醒。可选功能的缺项只在设置中显示。查看详情可复制缺失的权限或事件标识。网络异常、缺少自查权限或未获取到线上版本时，状态可能为“待确认”，不影响连接。检查不会发送测试消息或读取聊天内容。即使配置正常，具体用户资料和群消息仍受通讯录可见范围、群成员身份等限制。

长连接不需要公网服务器、域名或端口映射。同一机器人只运行一个事件接收服务。

## 4. 授权你的账号

在飞书中找到机器人并私聊发送一条消息。在“访问管理 → 私聊账号”中点开自己的待授权账号，点击“允许私聊”，再回飞书发送 `/project`。

将机器人拉进群后，打开“访问管理 → 群聊”，按群名或备注确认并启用完全可信的群。列表缺少群聊时可点“同步群聊”。启用后，当前及未来所有群成员都能提问。默认[群聊指令](usage.md#对话指令)要求 Codex 只为普通成员做查询和分析。这项提示词限制不降低 Codex 的本机执行权限。

需要在群里管理权限时，在“访问管理 → 群聊”的管理员一行点“设置”，选择账号并确认。所有群共用一名管理员，该账号无需开通私聊权限。管理员在群内 @机器人 发送 `/enable` 或 `/disable` 即可启用或停用本群。

## 5. 接着桌面的工作

应用默认同时打开 Codex。也可以点击管理页的“打开 Codex”。在飞书私聊中发送 `/project` 选择项目，再通过 `/session` 选择希望继续的会话。

首个符合条件的私聊会自动设为默认通知位置，可在“对话与通知”中更换或清除。已绑定群的桌面会话不会自动把工作内容发回群里。

## 数据与卸载

本应用数据默认位于 `%USERPROFILE%\.feishu-codex`。日志在其中的 `desktop` 子目录，可通过应用“应用设置 → 帮助与诊断 → 本机技术日志 → 打开日志目录”打开。

卸载时默认保留配置和历史。勾选“清除本应用数据”会同时清除凭据、授权和迁移前备份。群工作目录里的项目文件会保留。

升级会清理旧版应用托管且未经修改的 Hermes 集成。卸载会检查托管记录和内容校验值，保留用户修改的文件、个人 Skill、其他 MCP 和项目文件。
