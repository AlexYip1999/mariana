# cli（宿主 #1：命令行）

CLI 是交互式 app。启动参数只保留最小 bootstrap；trace 插件默认开启。

## 启动

```powershell
# 帮助 / 版本
.\build\vs2022\bin\Debug\agent-cli.exe --help
.\build\vs2022\bin\Debug\agent-cli.exe --version

# 启动交互
$env:DEEPSEEK_API_KEY = "..."
.\build\vs2022\bin\Debug\agent-cli.exe

# 显式配置
.\build\vs2022\bin\Debug\agent-cli.exe --config .\my-config.json

# 打开 JSONL 长期记忆（跨会话）
.\build\vs2022\bin\Debug\agent-cli.exe --memory .\memory.jsonl
```

开启装配库时，可独立运行 `agent-cli.exe --plan workspace` 查看[内置工作区计划](../../../docs/agent-assembly.md)，随后程序退出。常规启动参数如下。

```text
--help
--version
--config <path>
--memory <path>
```

## 团队模式

启用编排库后，`agent-cli.exe --team` 独立启动团队终端，`agent-cli.exe --team --script .\resources\team-demo.txt` 用 UTF-8 脚本批量执行。普通交互模式也会注册这些命令。团队独立入口不会加载普通聊天模型和 API Key。

```text
/team create demo
/dispatch doc-1 review 检查文档
/status doc-1
/event available qa review
/wait
/status doc-1
/exit
```

默认使用离线模拟模型。参阅[完整团队命令、部署选项与退出码](../../../docs/agent-world.md)。

## 交互命令

| 命令 | 作用 |
|---|---|
| `/help` | 命令列表 |
| `/version` | 版本 |
| `/config show` | 当前配置 |
| `/config init` | 写 `config.local.json` |
| `/workspace <path>` | 切换工具工作区 |
| `/tools on\|off` | 开/关工具 |
| `/memory` | 记忆状态（路径 + 记录数） |
| `/memory list` | 列出 `cli:default` 作用域记忆 |
| `/memory add <text>` | 写入一条 Fact 记忆 |
| `/memory clear` | 清空 `cli:default` 作用域记忆 |
| `/trace` | 查看当前 trace |
| `/trace show [file]` | 查看当前或指定 trace |
| `/stats` | 当前会话统计 |
| `/stats auto on\|off` | 每轮自动打印统计 |
| `/stats today\|all` | 聚合 trace usage |
| `/clear` | 清空历史 |
| `/exit` / `/quit` | 退出 |

示例：

```text
> /workspace .\project
> /tools on
> 读取 README.md 并总结
> /trace
> /stats today
> /exit
```

## 长期记忆（JSONL）

`--memory <path>` 打开 JSONL 长期记忆（也可在配置里写 `memory_path`；命令行优先）。实现是
`agent::plugins::memory::JsonlMemoryStore`：追加式操作日志，重启后逐行重放恢复，父目录自动创建。

- 记忆作用域固定为 `cli:default`，`AgentFactory` 打开 `memory_policy.enable_recall`，
  每轮按当前输入召回并注入 `<memory>` System 消息；
- 打开失败（路径不可用 / 文件损坏）拒绝启动；单次写入失败由 `/memory add` 输出错误；
- 交互命令：`/memory`（状态）、`/memory list`、`/memory add <text>`、`/memory clear`。

跨会话演示：

```text
> /memory add 张三的电话是 13800001111
> /exit
# 重新启动同一 --memory 文件
> 能帮我检查 CLI 版本吗     # 不会因 CLI 字样带出之前保存的电话
> 张三的电话是多少          # 召回 <memory> 后由模型回答
```

也可以输入原文片段（如“张三的电话”）。完整问句按[事实前缀规则](../../../docs/memory.md#5-cli-持久化jsonl)匹配。
旧版写入的 `cli` 来源标签无需手动清理。

## Trace

trace 默认开启，目录为 `traces/`。

```text
> /trace
```

查看当前进程的 trace。

```text
> /trace show
> /trace show some-session.jsonl
```

`/trace show <name>` 先按当前目录解析，找不到再回退到 `traces/`。

## 工具

默认注册三个只读工具：

```text
read_file({"path":"relative/path.txt"})
list_dir({"path":"relative/dir"})
search_text({"query":"substring","path":"relative/file-or-dir","max_results":50})
```

规则：

- workspace 默认是当前工作目录，可用 `/workspace <path>` 覆盖；
- `/tools off` 清空当前 Profile 的允许列表；`/tools on` 启用 ToolCatalog 中的全部工具
  （`read_file` / `list_dir` / `search_text`）；
- 配置 `tool_names: []` 启动时禁用工具；`/workspace` 保留当前工具开关，只有显式 `/tools on` 才重新启用；
- 三个工具都只允许 workspace 内的相对路径；
- 拒绝绝对路径、`..` 越界、symlink/junction 逃逸、目录和超过 256 KiB 的文件；
- 拒绝敏感文件：`.env*`、`config.local.json`、`.git`、`.docker`、`.kube`、私钥/证书文件等；
- `read_file` 只接受 UTF-8 文本，二进制/GBK/UTF-16 返回错误；
- `list_dir` 按文件名排序，跳过 symlink 与敏感项，默认最多 200 条，超出追加 `... (<N> more entries)`；
- `search_text` 大小写敏感，默认最多扫描 500 个有效 UTF-8 文本文件，返回最多 50 条命中。搜索排除 CLI 启动目录的 `traces/` 和本次配置的记忆文件，切换工作区后仍然生效。构建目录的跳过规则和输出限制见[工具说明](../../plugins/tools/README.md#search_text)。
- 模型通过 `tool_calls` 调用，结果以 `role=tool` 回填后继续推理；
- `max_steps` 默认 8，只计模型 Step；
- 单轮工具最多尝试 64 次、正文输出默认 32 KiB，可用 `max_tool_calls` / `max_tool_output_bytes` 配置；
- `/workspace` 构造新执行器后切换，保留当前 Profile 与会话统计。

## 配置

配置分三层，后者按字段覆盖前者：

1. **内置默认值**；
2. **共享配置 `resources/config.json`**；
3. **本地覆盖 `config.local.json`**。

不指定 `--config` 时的查找顺序：

- shared：`./config.json`，其次 `<exe 同目录>/config.json`；
- local：`./config.local.json`，其次 `<exe 同目录>/config.local.json`；
- cwd 配置若修改 `endpoint`、`api_key_env`、`model` 或 `system_prompt`，默认拒绝；
- `--config <path>` 显式指定时只加载该文件。

配置项：`provider`、`cost_currency`、`endpoint`、`model`、`api_key_env`、`system_prompt`、`timeout_ms`、`max_tokens`、`max_steps`、`turn_timeout_ms`、`max_tool_calls`、`max_tool_output_bytes`、`temperature`、`max_context_chars`、`tool_names`、`memory_path`。

API key 只从环境变量读，默认 `DEEPSEEK_API_KEY`。

`turn_timeout_ms` 默认为 120000 ms，限制整轮总耗时；实际 HTTP 超时不超过本轮剩余时间。工具预算是非负整数，0 阻止执行。`/config show` 展示当前 Profile 的有效值。

`timeout_ms` 必须为正整数，限制一次 HTTP 请求从发送到正文接收的总耗时。`max_tokens`、`max_steps` 必须为正整数，`max_context_chars` 为非负整数。HTTP 响应体默认限制为 8 MiB，重定向不会自动跟随。

## 当前状态

- A2 CLI：最小启动参数 + `CommandRegistry` 交互命令插件；
- 命令实现为 `CliCommand`，`/help` 自动列出注册命令；
- Memory Phase 2：`--memory` JSONL 持久化 + `/memory` 交互命令（跨会话召回）；
- 组合根拆为：
  - `RunHost`：参数/配置/transport/workspace 编排；
  - `HostServices`：model/metrics/tracer/systems/scope/CliContext；
  - `AgentFactory`：CreateExecutor + CreateAgent；
  - `RunCliLoop`：交互循环；
  - `ToolCatalog` 与 Eval 共用 [工作区工具工厂](../common/src/tool_catalog.cpp)，每个工作区独立创建工具实例。
- trace 默认开启，`/trace` 查看当前 trace；
- `--stats` / `--session` 等旧参数已移除。
