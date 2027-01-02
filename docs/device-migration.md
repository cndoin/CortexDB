# 设备迁移与备份 / Move your memory

[下载 Studio 2.2.0](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0.zip) · [Studio 操作指南](studio.zh-CN.md) · [数据库运维](local-operations.md)

## 把记忆带到新电脑

1. 在旧设备停止相关 Agent 的写入。启动 **Open Studio**，使用平时的浏览器与端口。先连接本机，就能一起选择当前库、已发现的 Agent 私库和共享空间。示例模式只操作示例目录。
2. 点击侧栏 **设备迁移 → 导出记忆**。核对库名和数量，按需取消勾选。输入两次至少 10 个字符的独立密码，点击 **下载迁移文件**。等下载完成后，把 `.cortexdb` 文件复制到新电脑，另行保管密码。密码遗失后需回到源设备重新导出。
3. 在新设备打开同版本的 Studio。多库迁移先连接本机。选择 **设备迁移 → 导入记忆**，选择文件、输入密码，点击 **预览**。逐库检查可恢复项，打不开的库会跳过。已有内容的库默认跳过，也可选择另存，填写新的标识符并重新预览。只想恢复其中一个库时取消勾选其他项。
4. 确认导入。每个库独立提交，其他库失败时保留已完成的库。若预览超过 10 分钟、服务重启或目标库发生变化，请重新预览。不要删除原有数据来消除冲突。共享组另存会同时调整相应草稿的组名。私库另存保留独立路径 `~/.cortexdb/restored/<标识符>/memory.db`，按完成页显示的命令打开。若网络中断后状态待确认，先核对已恢复项，再只重试未完成的库。如果需要单独的空库，也可用 `cortexdb studio --db ./new-library.db` 打开它，再恢复归档里的“当前库”。
5. 抽查一条旧对话、一条收藏和一次修订。在「记忆网络」核对草稿、重新预览并应用新电脑上的客户端配置，再重启 Agent，检查工具列表和一次真实检索。确认完成前保留旧设备与独立备份。

![选择记忆库及设置迁移密码](images/studio/studio-transfer.png)

## 哪些数据会跟着走

| 内容 | 处理方式 |
| --- | --- |
| 记忆与历史 | 保留节点、关系、版本提交、修订重定向、写入回执和擦除标记。归档对话、回收站与历史版本也可能含有敏感内容。 |
| 对话与管理 | 保留标题、作者、置顶、归档、回收站状态、收藏、暂停检索、分批导入进度、审核记录、实体别名及路由反馈。 |
| 成员 | 仅随选中的共享库带走可用的空间名称、颜色、角色草稿。已存在的同名草稿优先保留。无草稿的库可用原标识符重新加入。 |
| 设备与客户端 | 保留新设备的密钥、账户、客户端配置、安装路径和同步身份。搜索索引重建，缓存、主题、统计和客户端自身的云端记录不随文件迁移。用户写进消息里的路径或凭据仍属于消息内容。 |

普通 `cortexdb studio` 仅处理当前库。该项在目标机上对应**当前打开的库**，包括 `--db` 选定的路径。用 `cortexdb studio --manage-agents` 并连接本机，才可按类型恢复到 `~/.cortexdb/agents/<agent>/memory.db` 和 `~/.cortexdb/shared/<slug>/memory.db`。每份文件最多 84 库，压缩后载荷上限 32 MiB，展开上限 128 MiB。接近限制时请分开导出。加密库、特殊命名空间、租户库、只读会话、旧格式及单库超限的情况请使用下方数据库备份流程。

浏览器通过 [Web Crypto](https://www.w3.org/TR/WebCryptoAPI/) 使用 PBKDF2-HMAC-SHA-256（600,000 次）和 AES-256-GCM。每次导出均生成新的盐和随机初始向量。密码留在浏览器，明文数据在当前浏览器和本机进程中处理。只导入来源可信的文件。导出前与导入预览时都在内存中演练恢复。确认时再次核对文件、已选库和目标状态。每个目标库使用独立的 [SQLite 事务](https://www.sqlite.org/lang_transaction.html)，整批操作可能部分成功。

## 复制完整数据库

在源设备逐库备份。以下路径仅为示例，替换成实际库路径。使用加密库时按[加密设置](local-operations.md)配置原密钥并独立保管。不要直接复制运行中数据库的主文件，待写数据可能仍在 WAL 文件中。

```sh
cortexdb db-check --db ./memory.db
cortexdb db-backup ./transfer-backup.db --db ./memory.db
```

在新设备使用独立的全新路径还原，核对结果后再让客户端指向该库。全库复制会保留库内原有数据，普通明文库的副本仍是明文，请使用受保护的存储介质。

```sh
cortexdb db-restore ./transfer-backup.db --db ./restored.db
cortexdb db-check --db ./restored.db
cortexdb studio --db ./restored.db
```

只需要与其他工具交换记忆节点和关系时可使用 `db-export` 与 `db-import --dry-run`。这条路径只携带交换格式中的字段。对话菜单里的单个会话导出适合分享选定内容。完整迁移请选设备迁移或数据库备份。

## English quick guide

1. Stop writers on the old computer. Start **Open Studio** and choose **Connect locally** for multiple agent and shared libraries. Plain `cortexdb studio` exports only the current library. Use the same browser and port as before to include available space drafts.
2. Open **Device migration → Export memories**, check the selection and set a unique password of at least 10 characters. Save the `.cortexdb` file and transfer it separately from its password. Keep the original device. Lost passwords require a fresh export.
3. On the new computer, open Studio 2.2.0, connect locally for a multi-library file and select **Import memories**. Preview the file, review names and counts, then confirm the libraries you want. The current library maps to the currently opened destination. Occupied libraries are skipped by default. Choose a new name and preview again to restore separately. Renamed groups carry the corresponding draft. Private restores stay private under `~/.cortexdb/restored/<slug>/memory.db`. Check the per-library receipts before retrying unfinished items. Each library is committed independently. Preview again if a destination changed, the service restarted or ten minutes elapsed.
4. Verify a conversation, a bookmark and a revision. Review the restored role drafts and reconnect clients on this machine. Existing drafts win. Profiles, credentials, machine settings, cached embeddings and external client history stay on their original device.
5. The file includes revision history, archived and trashed conversations, review records and entity aliases. The password stays in the browser. Transfer limits are 84 libraries, 32 MiB compressed and 128 MiB expanded. Use the database commands above with a **new** target for encrypted, oversized or nonstandard stores. Keep encryption keys separately and use the same key configuration on the destination. Plain SQLite backups require protected storage.
