# 军师府（JunShiFu）—— 三国 HD-2D 的 AI 统帅 Mod

> 让 DeepSeek 大模型替你統治天下：全自动经营内政、外交纵横、出兵征战，全程 3D 画面可视，
> 一句话军令随时干预，语音播报战况。**规则幕僚本地兜底，断网也不卡死。**

这是一个为开源游戏 [三国 HD-2D](https://github.com/tianlin/threekindoms)
（FC《三國志II 覇王の大陸》的 HD-2D 重制，three.js）制作的 **AI 托管 Mod**。

## ✨ 功能

- 🧠 **LLM 统帅**：每回合把军情编译成结构化简报交给 DeepSeek，AI 输出行动清单（开发、征兵、
  搜才、赏罚、外交、出征……14 种工具），由确定性执行器校验落地——AI 决策，代码执行，互不越权
- ⚔️ **全链路自动化**：战略经营、出征攻城、3D 战场地图走位、白兵战（含单挑）、战后处置、
  继承人选定、同盟应答——全程 3D 画面与演出完整保留，像看别人玩又像自己玩
- 🗣️ **语音播报**：AI 每回合生成一句话战报，浏览器原生语音读出；播报时背景音乐自动压低
- 🫡 **军令系统**：控制台输入自然语言（“马上开战”“先灭袁绍，稳住曹操”），AI 融入长期战略备忘录，
  逐回合落实
- 🐎 **纵深推进**：下令开战时若尚未与敌接壤，AI 自动抢占通敌方向的空城，一站站把战线推过去
- 🛡️ **永不卡死**：LLM 超时/断线/输出异常 → 本地规则幕僚无缝顶班；白兵停滞自动破冰；
  浏览器标签页切后台会明确提示
- 🩺 **一键诊断**：出问题点「⬇ 诊断」导出完整现场报告（简报 + 决策埋点 + 服务端审计）
- 📸 **月度快照**：托管期间每月自动存档（8 号槽），随时可回滚

## 📸 演示

（截图/视频占位——运行后右侧会出现「军师府」控制台侧边栏）
<img width="2051" height="1230" alt="微信图片_20261201161620_158_69" src="https://github.com/user-attachments/assets/c745f992-74d7-4a84-a9d8-59fbcfb3e103" />


## 🔍 工作原理

```
游戏状态 g ──编译──▶ 军机简报(JSON) ──WebSocket──▶ 本地服务端 ──HTTPS──▶ DeepSeek
     ▲                                                            │
     └────── 确定性执行器 ◀── 行动清单(actions JSON) ◀────────────┘
```

- LLM 只做**战略决策**（14 种工具、单轮计划式），具体执行由代码完成，参数全部校验
- 战场走位/白兵/单挑由启发式 + 游戏原生 AI 驾驶，LLM 仅下发方针（激进度/单挑/撤退线）
- 完整协议（每次发给 LLM 的真实内容、输出格式、执行链路）见
  [docs/AGENT_PROTOCOL.md](docs/AGENT_PROTOCOL.md)

## 📦 环境要求

| 依赖 | 说明 |
|---|---|
| [三国 HD-2D](https://github.com/tianlin/threekindoms) 游戏本体 | 本 Mod 的宿主，需按其 README 解压素材包与 BGM 包 |
| Node.js ≥ 22 | 服务端与游戏依赖安装（`npm --prefix hd2d-mvp/desktop install`） |
| Python 3 | 游戏自带开发服务器 `serve.py` |
| DeepSeek API Key | [platform.deepseek.com](https://platform.deepseek.com) 注册获取，模型 `deepseek-flash` |
| Windows / macOS / Linux | 浏览器推荐 Chrome（语音播报需系统中文语音包） |

## 🚀 安装（三步）

### 第 1 步：准备游戏本体

```bash
git clone https://github.com/tianlin/threekindoms.git
cd threekindoms
# 按游戏 README：从 Releases 解压素材包与 BGM 包到仓库根目录
npm --prefix hd2d-mvp/desktop install
```

### 第 2 步：安装本 Mod

```bash
git clone https://github.com/<你的账号>/threekindoms-junshifu.git
cd threekindoms-junshifu
node install.mjs <游戏仓库路径>        # 例：node install.mjs D:\threekindoms
```

安装脚本会把 `src/agent`（游戏端 Mod）与 `agent-server`（本地决策服务端）
复制进游戏仓库，并保留你已有的 `config.local.json` 不覆盖。

### 第 3 步：配置 DeepSeek Key 并启动

```bash
cd <游戏仓库>/hd2d-mvp/agent-server
copy config.example.json config.local.json   # macOS/Linux: cp
# 编辑 config.local.json，填入你的 apiKey

# 终端 1：游戏开发服务器
python3 hd2d-mvp/tools/serve.py 8677
# 终端 2：军师府服务端（Windows 可直接双击 agent-server/start-server.bat，崩溃自动重启）
node hd2d-mvp/agent-server/server.mjs
```

浏览器打开 `http://localhost:8677/hd2d-mvp/` —— 右侧出现「军师府」侧边栏即安装成功。

## 🎮 使用

| 按钮/控件 | 作用 |
|---|---|
| ▶ 开启托管 | 从下一回合起全自动经营（再点停止随时接管） |
| ⏸ 暂停 | 停出手，交还指挥权；再点继续 |
| 速度：观赏/高效/极速 | 全局 1×/2×/4×；观赏看全场演出，极速跳过事件窗 |
| 智囊：开/关 | DeepSeek 决策开关；关闭或断线时规则幕僚接管 |
| 播报：开/关 | 语音读出一句话战报与关键军情 |
| 军令输入框 | 自然语言军令，如「马上开战」「先灭袁绍」「多攒钱备战」 |
| ⬇ 诊断 | 导出完整现场报告（简报/决策埋点/服务端审计），出问题发它 |

诊断与调试细节见 [docs/AGENT_PROTOCOL.md](docs/AGENT_PROTOCOL.md) §8，
自检工具（无头回归/战场探针）见 `hd2d-mvp/tools/agent_*.mjs`。

## ❓ 常见问题

- **侧边栏圆点变灰、AI 没反应** → 军师府服务端没在跑：启动 `start-server.bat`（或 `node agent-server/server.mjs`），页面 5 秒内自动重连；断线期间的军令会自动补发
- **听不到语音** → 系统需有中文语音包（Win10/11 自带）；首次需在页面上点过一次（浏览器自动播放策略）；播报时 BGM 会自动压低
- **AI 不出兵** → 出征只能打道路相邻的城。若无相邻敌城，AI 会先无血占领通敌方向的空城推进接壤；邻城全是强敌时会攒兵并如实告知
- **LLM 输出 JSON 失败** → 服务端已内置五层防护（JSON Mode + 大预算 + jsonrepair 修复 + 带错重问 + 排队），失败时规则幕僚顶班，可从诊断报告的审计尾部看原因
- **想自己改提示词/工具** → 都在 `agent-server/llm.mjs` 与 `hd2d-mvp/src/agent/`，欢迎 PR

## 📄 许可与致谢

- 本 Mod 代码：[MIT](LICENSE)
- 宿主游戏 [tianlin/threekindoms](https://github.com/tianlin/threekindoms)：代码 MIT。
  **本仓库不分发游戏代码与美术/音频素材**——素材为 CC BY-NC 4.0，请从游戏官方 Releases 获取，
  且不得商用
- 大模型：[DeepSeek](https://www.deepseek.com)（`deepseek-flash`，OpenAI 兼容接口，用户自备 Key）
- 致谢原作团队的重制工程——本 Mod 的每一行都站在它的肩膀上（io 桥、warview API、commitguard、pace……）
- https://linux.do 社区支持
