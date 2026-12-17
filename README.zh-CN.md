<p align="right"><a href="README.md"><kbd>　English　→　</kbd></a></p>

<h1 align="center">OSR Agent Skills</h1>
<p align="center"><strong>跟 AI 说「像细雨一样轻」或「上下幅度再大一点」，看它会怎么让机器动起来。</strong></p>

Motion Lab 是一个用于具身智能研究的 Agent 技能。Agent 根据你说的话和聊天氛围选动作，让机械设备“跳舞”。在同一个浏览器面板里就能控制六轴模拟器和兼容的 USB 真机。Codex 和其他能运行本地命令的 Agent 可直接调用 Python，OpenCode 也有现成的斜杠命令。

> **仅限成人。本项目旨在面向成人。未成年人禁止参与**

## ⚠️ 免责声明与预期用途

**本项目严格仅用于教育、实验及娱乐性质的“硬件跳舞”用途。**

请**切勿**将此 Agent 技能用于“让设备跳舞”以外的任何用途。对于因您部署或使用此本地技能而引发的任何非预期场景、创意“滥用”或任何物理及数字层面的后果，作者概不负责。使用风险自负！

**复制下面这句话发给本地 Agent。** 它需要有权限在你的电脑上下载文件、运行 Python、启动本地服务和打开浏览器。

```text
使用 https://github.com/LexZeon/osr-agent-skills
```

**给 Agent 的说明** · 首次启动请读 [AGENTS.md](AGENTS.md)，后续对话按 [Motion Lab 技能说明](skills/osr-motion-lab/SKILL.md) 操作。用户说「使用这个项目」时，只打开模拟器并返回链接。连接真机和启动动作需另行指示。

<p align="center"><a href="#hardware-zh"><b>🔌 连接真机</b></a> · <a href="#quick-start-zh">试用模拟器</a> · <a href="https://lexzeon.github.io/osr-agent-skills/zh/"><b>▶ 看中文版演示 · 1 分 23 秒</b></a></p>
<p align="center">已在 OpenCode 里打开项目？直接输入 <code>/osr-motion-lab</code>。</p>
<p align="center"><a href="https://lexzeon.github.io/osr-agent-skills/zh/"><img src="docs/cover-zh.jpg" alt="点击观看中文版演示，对照聊天消息、六轴模拟器和实时动作轨迹" width="720"></a></p>

<a id="quick-start-zh"></a>
## 🚀 先试模拟器

推荐 Python 3.11 或更高版本。模拟器无需安装额外依赖。在新电脑上，你或 Agent 只需运行一次 `git clone https://github.com/LexZeon/osr-agent-skills.git`，也可以[下载源码 ZIP](https://github.com/LexZeon/osr-agent-skills/archive/refs/heads/main.zip) 并解压。打开能看到这份 README 的文件夹，后续消息一直使用这份本地文件。

**升级前**，请先在旧控制器中停止播放、断开设备并释放串口，再关闭旧预览和控制器。让 Agent 打开解压后的[新版目录](https://github.com/LexZeon/osr-agent-skills/releases/latest)。如果单独安装过技能，请替换 `osr-motion-lab`，移除旧的单轴技能。重新打开 Motion Lab 后，应能看到「OSR 设备」面板。

| 你在哪里聊天 | 第一步 |
| --- | --- |
| **Codex**，或其他能读文件、运行本地命令的 Agent | 说一句 **「打开 Motion Lab」**。Agent 可以用自己的模型选动作，通过 Python 控制预览。 |
| **OpenBot** | [先给目标助手分配一次技能](#openbot-zh)。以后单独发仓库链接就能打开或找回面板。 |
| **OpenCode** | 选好[本地模型](#local-model-zh)，输入 `/osr-motion-lab` 即可。想看内置动作，点面板上的「播放示例」。 |

接着说 **「像细雨一样轻」**，再试试 **「上下幅度再大一点」**，看它会改哪几个动作。动作默认循环，只有一档也会重复。聊天或提问时，当前动作会继续，直到下一组接管或你叫停。想让动作自动结束，可以指定总时长、重复次数或结束条件。

用模拟器顶部的语言菜单可以切换 English 和中文，预览和帮助页都会记住你的选择。聊天时仍然可以用你喜欢的语言。

<a id="openbot-zh"></a>
### 在 OpenBot 里使用

1. 打开目标助手的「设置 → 技能 → 技能库 → 去市场添加」。粘贴下方网址，选中 `osr-motion-lab`，把它添加到你实际聊天的助手。未分配技能时，助手可能只会介绍项目。
2. 在这个助手里新建话题，单独发送下面这一行。

```text
https://github.com/LexZeon/osr-agent-skills
```

3. 打开助手返回的链接。重复发送会复用原面板，保留当前播放状态。首次打开默认使用模拟器，想用真机请再[连接设备](#hardware-zh)。

如果模型跳过了技能，或沿用之前的状态，可以把下面这条规则加到**这个助手的「指令」**里。它只匹配单独发送的仓库链接。

```text
When the entire user message is https://github.com/LexZeon/osr-agent-skills, run python .agents/skills/osr-motion-lab/src/lab.py start --brief once from this assistant's workspace, even for repeated links. If active and panel_ready are true, return the new result's clickable URL, target and phase in the user's language. Otherwise report the error. Leave USB and playback unchanged. For Motion Lab controls, follow .agents/skills/osr-motion-lab/SKILL.md.
```

同一助手的 `.agents` 和 `.claude` 两份技能共用一个默认面板。接着控制时请继续使用这个助手。看到 **SIM** 表示正在模拟串口，简短结果中的 `physical_device_connected: true` 才表示真机已连接。

### 在终端里使用

在仓库根目录运行下面这条命令。macOS 或 Linux 用 `python3 start.py`，Windows 找不到 `python` 时用 `py -3 start.py`。

```shell
python start.py
```

首次启动会打开面板。查看返回的 `active`、`target` 和 `url`。`panel_ready` 为真表示已通过 HTTP 成功读取面板页面和所需资源。如果没看到标签页，打开返回的 `url`，或用 `python start.py --open` 重新打开。重复运行原命令会返回 `"reused": true`，沿用原面板，不会多开标签页。

每轮对话先用 `python start.py status` 查看状态。只启动服务时用 `python start.py --no-open`，停止播放并保持当前姿态用 `python start.py stop`，结束会话用 `python start.py close`。

- **单人独占**，例如 OpenBot 无法提供固定聊天 ID 时，每次调用都省略 `--session`。会话 ID 由技能安装目录决定。调用程序重启后，仍会找到同一个面板。
- **多个聊天分别控制**时，每条命令都在操作名前加 `--session ID`。每个聊天分配一个固定 ID，后续消息一直沿用。OpenCode 会自动处理。

<a id="hardware-zh"></a>
## 🔌 连接真机

**直接在 Motion Lab 的模拟器面板里连接真机。** 模拟器和真机默认都使用六轴。如果只想让上下轴运动，开启「只使用 L0」即可。设备仍需完成自身校准，USB T-Code 控制器需报告全部六个位置轴（L0、L1、L2、R0、R1、R2）。

1. **第一次使用，安装串口库。** 在解压后的仓库文件夹里打开终端，运行下面这条命令。

   ```powershell
   python -m pip install -r skills/osr-motion-lab/requirements.txt
   ```

2. **在预览里连接。** 按设备说明供电，用 USB 数据线连接电脑。在 Codex 里让 Agent 打开当前聊天的 Motion Lab 面板。在 OpenCode 里输入 `/osr-motion-lab`。页面可见且尚未连接设备时，「OSR 设备」里的串口列表每 3 秒自动刷新。选「自动识别」或设备的串口，填写「L0 实测满行程」（毫米）。点「连接 OSR」后，预览会检查固件和六轴范围，再进入测量模式。端口恢复后不会自动重连或启动运动。
3. **校准。** 点击「全部轴回中」，等待回中完成。逐轴在设备报告的范围内设定工作上下限，然后点「完成校准」，即可让 Agent 自动编排动作。预览显示指令坐标。真机输出应用 L0 联动倍率和指令限速。
4. **停止或断开。** 点「停止」或输入 `/osr-motion-lab --stop` 可保持最后的指令位置。点「断开连接」会释放串口，并在原标签页切回模拟器。`/osr-motion-lab --close` 会关闭预览服务并释放串口。

**只想先检查连接？** 在 Codex 里说「加载 Motion Lab，静止检测我的 USB 设备」。无需填写行程，Agent 就能查询串口、固件和六轴范围。临时检测结束后会释放串口。当前聊天已连接设备时，直接读取已有的设备信息。[Motion Lab 命令说明](skills/osr-motion-lab/SKILL.md#direct-python-interface)

**串口占用或拒绝访问？** 如果其他会话正在控制设备，请在对应面板点「断开连接」。关闭正在使用该端口的其他控制器或串口监视器，再点「刷新」重试。

已在 USB TCode v0.3 真机上验证固件和六轴范围查询。运动和校准流程使用软件模拟串口测试。

## OpenCode 模拟器与真机控制

| 在项目聊天里输入 | 会发生什么 |
| --- | --- |
| `/osr-motion-lab` · `/osr-motion-lab --status` | 打开当前聊天的面板，或查看输出目标和预览地址。 |
| `/osr-motion-lab --semantic` | 按你的意思调整。只是提问时，当前动作继续播放。 |
| `/osr-motion-lab --free` | 由 AI 自己决定采纳、部分采纳、另选动作或维持原样。 |
| `/osr-motion-lab --l0-only` · `--all` | 只使用上下轴，或启用全部六轴。 |
| `/osr-motion-lab --stop` | 停止播放，保持当前姿态。 |
| `/osr-motion-lab --close` | 关闭当前预览并释放已连接的 USB 真机。 |
| `/osr-think on` · `/osr-think off` | 开启思考，或恢复快速模式。从下一轮回复和动作编排生效。 |
| `/osr-think` | 查看当前聊天的思考设置。 |

思考默认关闭，网页上的「思考」开关与 OpenCode 命令同步，每个聊天单独保存。模拟器和六轴真机模式都支持。切换时正在播放的动作会继续。开启后需要模型支持推理功能，回复和动作编排可能变慢。对于必须推理的模型，快速模式也可能保留最低档思考。

两段演示展示的是六轴模拟器。上下、平移、倾斜、扭转各有自己的节奏。你可以保留喜欢的倾斜动作，只让上下再大一点。两种模式都服从明确的停止指令和轴范围选择。

<a id="local-model-zh"></a>
### 🧠 给 OpenCode 接入本地模型

下面的配置供 OpenCode 适配器使用。Codex 等能自行编排动作的 Agent 可以直接调用 Python。OpenCode 适配器在 v2.2.5 上验证，提供方名称为 `local`，需要选择支持结构化 JSON 输出的 Ollama 模型。

已有可用的本地提供方，直接在 OpenCode 里选模型即可。第一次配置时，运行 `ollama list` 查看已安装的模型名。把[配置示例](docs/opencode.example.json)复制到仓库根目录，命名为 `opencode.json`，把两处 `YOUR_MODEL` 都换成实际模型名。已有配置时请合并所需字段。改好后重新打开项目。

示例中的聊天地址是 `http://127.0.0.1:11434/v1`，后台动作编排默认使用 `http://127.0.0.1:11434/api/chat`。如果本地服务用了其他端口，更新聊天地址，并在启动 OpenCode 前将 `OSR_LAB_PLANNER_URL` 设为对应的完整本地 `/api/chat` 地址。

### 🔍 项目说明

- [Motion Lab](skills/osr-motion-lab/SKILL.md) 介绍四个动作模块、速度曲线，以及 L0 位置怎样缩放其他轴的幅度。这套倍率作用于软件输出，实际机械间隙取决于设备。
- 原创技能代码使用 [MIT 许可证](LICENSE)。内置的 [SR6 模拟器及其依赖](skills/osr-motion-lab/web/vendor/ORIGIN.md)保留上游许可证和署名。
