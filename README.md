# glm-key-failover

给 [pi](https://pi.dev) 用的 API key 故障切换扩展。给同一个模型服务商配多把 key，某把 key 被限流或套餐用量触顶时自动切到下一把，对“每次新起一个 pi 进程”的调度场景也生效。

## 和 pi-keyrouter 的区别

pi-keyrouter 是按“一个常驻的交互式会话”设计的。任务由调度器每次新起一个 pi 进程来跑时，它不起作用：

- 它把“当前用哪把 key”只记在进程内存里，每个新进程都从第一把 key 开始。
- 它在一轮对话失败结束之后才换 key，失败的那一轮不会恢复。

本扩展把冷却状态写到磁盘，所有 pi 进程共用，并且在失败的那一轮内自动重试。

## 安装

要求 pi 1.9.0（只在 `@earendil-works/pi-coding-agent` 1.9.0 上测试过）。

```bash
mkdir -p ~/.pi/agent/extensions
cp glm-key-failover.ts ~/.pi/agent/extensions/
```

重新打开 pi 即可，不需要改 `settings.json`。如果之前装过 pi-keyrouter，建议先卸载，避免两个扩展重复处理同一个错误：

```bash
pi remove npm:pi-keyrouter
```

## 配置

新建 `~/.pi/keyrouter.json`，和 pi-keyrouter 的格式相同：

```json
{
  "providers": [
    {
      "name": "<pi 里的服务商 ID>",
      "match": ["<可选，本扩展不读取>"],
      "keys": [
        { "name": "primary", "value": "<第一把 key>" },
        { "name": "backup", "value": "<第二把 key>" }
      ]
    }
  ]
}
```

- `name` 必须和 pi 里的服务商 ID 完全一致，例如 `zai-coding-cn`。
- `keys` 按顺序使用，排在前面的优先。
- `match` 是为了兼容 pi-keyrouter 保留的字段。

然后限制权限，这个文件里是明文 key：

```bash
chmod 600 ~/.pi/keyrouter.json
```

## 工作原理

扩展挂了 pi 的几个钩子：

| 钩子 | 做什么 |
|---|---|
| `before_provider_headers` | 每次发请求前，把 `Authorization` 头换成第一把没在冷却中的 key |
| `after_provider_response` | 收到 429、401 或 403 时，把当前 key 标记为冷却并切换到下一把 |
| `message_end` | 一轮以错误结束时，用服务商返回的重置时间修正冷却时间；必要时自动重试 |
| `before_agent_start`、`turn_end` | 记录当前任务的提示词和自动重试次数 |

冷却时间写在 `~/.pi/keyrouter.state.json`，每次请求前都会重新读取，所以多个 pi 进程能共用同一份状态。

### 冷却时间

| 情况 | 冷却多久 |
|---|---|
| 429，暂时不知道重置时间 | 10 分钟 |
| 智谱 1302（请求频率限制） | 1 分钟 |
| 智谱 1308（套餐用量触顶） | 到服务商返回的重置时间，再加 30 秒 |
| 401 或 403 | 24 小时 |

如果所有 key 都在冷却中，会选用最早解除冷却的那把。

### 自动重试

pi 的内置规则不会重试“套餐用量触顶”这类错误，因为要几小时后才重置。所以一轮对话失败并且确实切到了另一把 key 时，扩展会自动发起一轮后续对话，让模型从中断处继续。

每个任务在没有进展的情况下最多自动重试一次，两把 key 都不可用时任务照常失败，不会死循环。

## 查看状态

- 交互式 pi 里输入 `/keyrouter`，可以看到每把 key 的状态和冷却截止时间。
- 启动 pi 前设置 `PI_KEYFAILOVER_DEBUG=1`，会把每次选 key 和切换的记录写到 `~/.pi/keyrouter.debug.log`。日志里只有 key 的名字，没有 key 本身。

## 安全说明

- key 只存在本机的 `~/.pi/keyrouter.json`，扩展不会把它写到别处，也不会发给服务商以外的任何地方。
- 状态文件里只有 key 的 SHA-256 指纹前 16 位和冷却截止时间。
- 这个仓库的 `.gitignore` 已经排除了 `keyrouter.json`、状态文件和日志。如果你在本仓库目录里调试，也不要把配置文件提交上去。

## 已验证和未验证

在 pi 1.9.0、服务商 `zai-coding-cn` 上验证过的：

- 主 key 触顶（1308）后切换到备用 key，并在同一进程内自动重试成功。
- 新进程启动时直接跳过冷却中的 key。
- 按 RPC 模式驱动时，事件顺序是先一轮出错、再一轮成功，最后正常结束。

实现了但没有实测的：1302 的冷却时间修正、401 和 403 的处理。

## 限制

- 只替换 `Authorization: Bearer` 头，适用于 OpenAI 兼容接口的服务商。用其它鉴权头的服务商没有适配。
- 依赖 pi 1.9.0 的扩展接口。pi 升级后如果启动时出现 `Extension error`，需要按新接口调整。
- 多个进程同时写状态文件时，同一把 key 以更长的冷却时间为准。
