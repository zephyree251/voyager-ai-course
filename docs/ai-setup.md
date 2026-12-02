# 真实大模型：生成每日行程

入口是「新建旅行 → AI 智能生成行程」。后端先检索本地旅行知识库（中文维基导游，5602 个页面切成 26472 条片段），按目的地、旅行风格和备注排序，再把检索结果连同日期、人数、预算、节奏和住宿区域交给模型生成每日活动。小程序保存结果到本地，可以在旅行详情和每日行程查看。知识库覆盖 3757 个目的地，含景点、餐饮、住宿的描述以及价格、开放时间等字段，但不包含实时票价、实时营业时间或在线地图信息。预算记账、日记、收藏和行李清单仍由本地功能处理。

## 旅行知识库

知识库来自[中文维基导游](https://zh.wikivoyage.org/)的官方数据库转储，许可为 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)。构建产物在 `server/knowledge/`：

| 文件 | 说明 |
|------|------|
| `travel-kb.json.gz` | 26472 条分块，压缩约 8 MB，666 万字符 |
| `aliases.json` | 1650 个繁体标题到简体目的地的别名 |
| `manifest.json` | 来源、许可、构建时间与统计 |
| `build_kb.py` | 构建脚本（仅用 Python 标准库） |
| `en-kb.json.gz` | 英文补充层，35143 条分块，压缩约 7.8 MB |
| `zh-en-map.json` | 3617 条中英目的地映射（来自维基的 langlinks 表） |
| `manifest-en.json` | 英文层来源、许可与统计 |
| `build_kb_en.py` | 英文层构建脚本 |
| `TSCharacters.txt` | OpenCC 繁简单字映射表 |

分块粒度是「目的地 + 章节」，每块不超过 700 字。景点、餐厅、住宿来自维基导游的 `see/eat/sleep` 列表模板，会被渲染成「名称：描述 地址：…；时间：…；价格：…」的纯文本，而不是当作模板删除——否则观光、饮食、住宿章节会整段消失。正文统一转成简体，历史/地理/气候等背景章节只保留前两段。

### 重建知识库

1. 下载转储（约 14 MB）：`https://dumps.wikimedia.org/zhwikivoyage/latest/zhwikivoyage-latest-pages-articles.xml.bz2`
2. 把文件放到 `server/knowledge/` 下，或用环境变量指定路径后运行：

```powershell
$env:WIKIVOYAGE_DUMP = "D:\dumps\zhwikivoyage-latest-pages-articles.xml.bz2"
python server/knowledge/build_kb.py
```

3. 把输出目录 `out/` 里的 `knowledge.json.gz` 改名为 `travel-kb.json.gz`，连同 `aliases.json` 放回 `server/knowledge/`，再按 `out/stats.json` 更新 `manifest.json`。

### 检索方式

`server/knowledge.js` 是零依赖实现，流程是：目的地解析（简体、繁体、行政区后缀、包含关系）→ 在候选集内做中文二元分词 BM25 → 按章节类型加权（美食风格优先饮食章节等）。BM25 命中不足时用章节先验（概述、观光、饮食、抵达……）补足，保证语料稀疏的目的地也能给出可用上下文。`server/rag.js` 负责把结果格式化成带编号和来源的上下文，并用项目 `data/` 里的景点/美食目录补充价格和游览时长。

### 中英分层检索

中文维基导游对不少城市覆盖很薄（曼谷 6 块、京都 14 块），所以还有一个英文补充层。`server/knowledge-en.js` 的规则是：当中文库某个目的地的分块少于 25 条或字符少于 6000 时，中文层只占一半配额，其余由英文层补齐；中文足够时完全不加载英文库。

英文块的 `destination` 字段存的是简体中文目的地名（如「京都」对应英文页面 Kyoto），所以不需要翻译查询。上下文里会给英文条目标注「英文原文，请译成中文后使用」，模型自行翻译。

中英两套 BM25 分数不可直接比较，因此两层是按配额拼接而不是混排打分。

知识库放在 `server/` 下，已在 `project.config.json` 的 `packOptions.ignore` 中排除，不会计入小程序包体。

## 在 Windows 本机试用

需要 Node.js 20.12 或以上、微信开发者工具和可用的模型 API 密钥。课程版从 `server/.env.example` 读取默认配置，连接北邮模型接口并使用 `deepseek-v4-flash`。启动时可在后端窗口确认模型名和服务地址。

### 启动后端

1. 双击 [启动脚本](../server/start-ai.cmd)，输入模型 API 密钥并回车。输入时会隐藏密钥，脚本只把它交给本次运行的后端。
2. 看到 `Voyager AI backend: http://127.0.0.1:8787/api/itinerary` 后，保持窗口打开。后端运行期间可以反复打开或编译微信小程序。

需要换模型时，在 `server/.env` 修改 API 地址和模型名，然后重启脚本。如果配置文件不存在，把同目录的 `.env.example` 复制为 `.env`。

### 查看运行状态

在 Windows 的 PowerShell 中运行以下命令。使用默认端口时，`TcpTestSucceeded` 为 `True` 表示端口可连接，为 `False` 表示连不上。

```powershell
Test-NetConnection 127.0.0.1 -Port 8787
```

### 关闭后端

- **通过启动脚本运行时**，在脚本窗口按 `Ctrl+C`。如果提示 `Terminate batch job (Y/N)?`，输入 `Y` 并回车。也可以直接关闭该窗口。
- **在后台运行时**，在 PowerShell 运行下面的命令，找到本地地址为 `127.0.0.1:8787`、状态为 `LISTENING` 的那行。最后一列是当前进程 PID。打开「任务管理器 → 详细信息」，按 PID 找到对应的 `node.exe`，确认命令行包含 `itinerary-api.js` 后结束该进程。可在「详细信息」的列标题上右键启用「命令行」列。

```powershell
netstat -ano -p tcp | Select-String '127\.0\.0\.1:8787\s'
```

关闭后可以再次检查端口。「使用本地模板」仍可继续生成行程。

### 在微信开发者工具里验证

1. 导入项目，在本地调试设置中关闭域名和 HTTPS 校验后编译。模拟器默认请求 `http://127.0.0.1:8787/api/itinerary`。
2. 新建一条不超过 7 天的旅行。例如杭州 3 天、两人、预算 1800 元，备注填「带老人，尽量少走路」。点击「AI 智能生成行程」，检查旅行详情和每日行程是否有带时间、地点及注意事项的活动。
3. 后端未启动、密钥未配置或模型请求失败时，页面会提示重试，也可以选择「使用本地模板」继续。AI 建议中的营业时间、票价、路线和预约条件需自行核实。

## 换模型或在真机使用

- 服务端支持 `AI_BASE_URL` 和 `AI_MODEL`，可使用其他支持 Chat Completions JSON 输出的服务。地址填 API 基址，例如 `https://provider.example/v1`，服务会追加 `/chat/completions`。只在服务端配置 `AI_API_KEY`。
- 本地服务仅监听回环地址。真机正式使用时，在服务端前配置 HTTPS、用户鉴权及限流，再把 `services/ai-config.js` 的地址改成该接口，并在小程序后台登记 HTTPS 请求域名。当前本机试用接口没有用户鉴权，不应直接暴露到公网。
- `npm test` 使用模拟的上游响应检查接口和小程序的数据衔接，不需要密钥，也不会产生模型调用费用。
