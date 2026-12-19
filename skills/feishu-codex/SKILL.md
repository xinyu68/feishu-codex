---
name: feishu-codex
description: 仅在用户明确要求通过 Feishu Codex 发送桌面任务完成通知、即时文字或指定成品文件时使用。
---

# 主动发送到飞书

使用 `feishu_completion`，同一份内容只发一次。普通飞书回复自动转发，无需额外通知。

- 桌面任务完成后通知，调用一次 `request_feishu_completion_notification`，用 `summary` 简述任务。
- 立即发文字到默认私聊，调用 `send_message_to_feishu`。同一次发送核对或重试复用 `request_id`，状态不明时不要另行补发。
- 发送指定成品，调用 `send_artifact_to_feishu`，用 `paths` 传入 1 到 5 个本地绝对文件路径。不要扫描目录、发送密钥或附带其他文件。飞书任务的成品发回原聊天。

桌面任务的通知和成品默认走私聊。仅当用户明确要求发回本会话绑定的原群时传 `to_group=true`。不要另选收件人。登记通知或提交成品后，不能据此声称已送达。
