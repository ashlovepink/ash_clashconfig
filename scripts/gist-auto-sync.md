# 保存配置后自动发布 Gist

Sub-Store 的普通入口即时生成，Gist 是发布快照。原生合集 PATCH 只保存配置，不触发 Artifact 同步；每小时任务无法满足“保存后自动对齐”。

`gist-auto-sync.py` 每 2 秒检查现有 `sub-store.json` 的配置变化，延迟约 2 秒合并连续保存，逐个调用所有 `sync: true` Artifact 的原生同步接口。它不另建机场名单，不修改合集成员，不代理日常流量，不重启 Sub-Store/OpenClash。现有整点任务保留。若距原生发布或本发布器验证成功已超过61分钟，自动将逾期项加入重试队列，补救整点上传失败；原生整点成功会推迟该检查，不重复正常上传。

发布前检查普通输出；发布后回读 Gist 和正式 Worker GET/HEAD，检查节点及完整配置、额度、参与汇总成员和最终响应头。已用计数可随时间变化，不要求两次生成的使用字节数完全相同。未通过的单项保留待处理任务，10 秒起退避重试，最长间隔 5 分钟；失败不跳过其他 Artifact。已有 Gist 可能继续保留旧快照，不能把待重试视为更新成功。客户端仍需按自己的频率更新订阅。

配置指纹包括订阅、合集成员/加工、文件/脚本、Artifact 设置和全局设置，忽略计算得出的合集流量、缓存、Gist 更新时间及下载地址，防止每次下载引起发布循环。状态原子写入，仅在发生变化时落盘；重启继续待处理任务。文件锁避免两个发布器并发运行。外部 GitHub 模板或机场返回内容变化、客户端本地编辑不属于本地保存事件，仍由现有周期任务或明确发布流程处理。

部署在 FNOS 用户级 systemd 服务 `substore-gist-auto-sync.service`；单元源文件同目录。宿主已有 ash linger，服务随用户管理器启动并在进程失败时恢复，不需要重新创建容器。

私有配置位于 `/vol1/1000/docker_data/sub-store/gist-sync/config.json`，权限600、父目录700，包含 `store_path`、`state_path`、`backend_origin` 和可选 `worker_parent`。后台秘密路径从现有 Docker 环境读取；不在仓库保存访问口令。状态文件 `state.json` 只记录配置哈希、待重试项、异常类型和验证时间，不保存订阅URL或节点认证。

验证命令：`python3 -m unittest discover -s scripts -p test_gist_sync.py`。服务运行时不要并发执行 `--once`；文件锁会拒绝。排查先看服务日志与状态里的 pending/verified，不能只看服务 active 或原生Artifact的 updated 时间。
