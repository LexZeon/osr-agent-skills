<p align="right"><a href="README.md"><kbd>　English　→　</kbd></a></p>

<h1 align="center">OSR Agent Skills</h1>
<p align="center"><strong>跟 AI 说「像细雨一样轻」或「上下幅度再大一点」，看它会怎么让机器动起来。</strong></p>

Motion Lab 是一个用于具身智能研究的 Agent 技能。Agent 根据你说的话和聊天氛围选动作，让机械设备“跳舞”。在同一个浏览器面板里就能控制六轴模拟器和兼容的 USB 真机。Codex 和其他能运行本地命令的 Agent 可直接调用 Python，OpenCode 也有现成的斜杠命令。

> **仅限成人。本项目旨在面向成人。未成年人禁止参与**

> **原作者 · [GitHub 上的 LexZeon](https://github.com/LexZeon/osr-agent-skills)** · 允许修改和商用。每处使用、每次宣传都必须署名。你或 AI Agent 只借鉴思路也须标明来源。[查看署名条款](#attribution-zh)

## ⚠️ 免责声明与预期用途

**本项目严格仅用于教育、实验及娱乐性质的“硬件跳舞”用途。**

请**切勿**将此 Agent 技能用于“让设备跳舞”以外的任何用途。对于因您部署或使用此本地技能而引发的任何非预期场景、创意“滥用”或任何物理及数字层面的后果，作者概不负责。使用风险自负！

**把下面的链接发给已获授权的本地 Agent**，即可打开 Motion Lab。可以只发链接，也可以在链接前后加一句「使用这个技能」。

```text
https://github.com/LexZeon/osr-agent-skills
```

**第一次使用？** 普通聊天收到链接不会自动安装技能。如果本地 Agent 还没有权限，可以告诉它「请下载这个仓库，在我的电脑上运行 Python，启动本地服务并用浏览器打开模拟器」。默认首次打开的是静止的模拟器，不打开串口。再次发送链接会复用现有面板，标签页已关闭时会重新打开。

链接末尾可带 `/` 或 `.git`。Agent 会返回面板链接和当前状态。要让指定助手连接真机，可选[本机配对](#paired-zh)或[只读连接](#usb-standby-zh)。发链接不会启动运动。详见 [Agent 启动说明](AGENTS.md) 和 [技能说明](skills/osr-motion-lab/SKILL.md)。

<p align="center"><a href="#hardware-zh"><b>🔌 连接真机</b></a> · <a href="#quick-start-zh">试用模拟器</a> · <a href="https://lexzeon.github.io/osr-agent-skills/zh/"><b>▶ 看中文版演示 · 1 分 23 秒</b></a></p>
<p align="center"><a href="https://lexzeon.github.io/osr-agent-skills/zh/"><img src="docs/cover-zh.jpg" alt="点击观看中文版演示，对照聊天消息、六轴模拟器和实时动作轨迹" width="720"></a></p>

<a id="quick-start-zh"></a>
## 🚀 先试模拟器

推荐 Python 3.11 或更高版本。模拟器无需安装额外依赖。

| 你在哪里聊天 | 第一步 |
| --- | --- |
| **Codex** 或其他本地 Agent | 发送上面的链接，或说 **「打开 Motion Lab」**。Agent 可以用自己的模型选动作。 |
| **OpenBot** | [给目标助手分配一次技能](#openbot-zh)，然后在新话题里发送链接。 |
| **OpenCode** | 打开项目，选好[本地模型](#local-model-zh)。插件加载后，单发链接或加上「使用这个技能」「使用这个 skill」「使用这个 skills」都等同于输入 `/osr-motion-lab`。 |

接着说 **「像细雨一样轻」**，再试试 **「上下幅度再大一点」**，看它会改哪几个动作。动作默认循环，只有一档也会重复。聊天或提问时，当前动作会继续，直到下一组接管或你叫停。想让动作自动结束，可以指定总时长、重复次数或结束条件。

用模拟器顶部的语言菜单可以切换 English 和中文，预览和帮助页都会记住你的选择。聊天时仍然可以用你喜欢的语言。

### 选择 Agent 的回应方式

收到动作请求时，Agent 会先用你的语言答话，再编排动作。准备新动作时，原来的循环会继续。面板里选择的模式会同时影响聊天回复和下一次动作决策。

- **跟随语义**会按你的意图调整动作。闲聊或提问时，当前循环继续播放。
- **自由选择**让 Agent 保持原有的人格。它可以全部采纳、部分采纳、另选动作，也可以维持当前循环。

两种模式都优先执行「停止」「只使用 L0」「启用全部六轴」等明确控制，并尊重手动测量。想立即叫停，可以直接点面板顶部的「停止」，无需等聊天回复。

<a id="openbot-zh"></a>
### 在 OpenBot 里使用

打开目标助手的「设置 → 技能 → 技能库 → 去市场添加」。粘贴仓库网址，把 `osr-motion-lab` 分配给你实际聊天的助手。新建话题，单独发送仓库网址，打开助手返回的链接。后续继续用这个助手，它的 `.agents` 和 `.claude` 两份技能共用一个默认面板。

如果模型跳过了技能，或沿用之前的状态，可以把下面这条规则加到**这个助手的「指令」**里。

```text
Motion Lab is installed. When authorized, open or refresh for https://github.com/LexZeon/osr-agent-skills alone (optional trailing / or .git) or with just “use this skill”, “use this skills”, “use it”, “使用这个技能”, “使用这个 skill” or “使用这个 skills” on either side. Skip questions, code and attachments. Reuse the same session even during playback. Run one command from this assistant's workspace on each such turn:

python .agents/skills/osr-motion-lab/src/lab.py launch --reply zh-CN

Return the new line with its clickable URL, sample time and frame count. Playback can change between messages. Never reuse a previous result. If the call fails, report the error. Skip browsing, cloning, installation and file edits. For other OSR requests, follow .agents/skills/osr-motion-lab/SKILL.md.
```

### 在终端里使用

首次使用时运行 `git clone https://github.com/LexZeon/osr-agent-skills.git`，或[下载源码 ZIP](https://github.com/LexZeon/osr-agent-skills/archive/refs/heads/main.zip) 并解压。在这份 README 所在目录运行下面的命令。macOS 或 Linux 用 `python3`，Windows 找不到 `python` 时用 `py -3`。

```shell
python start.py launch --reply zh-CN
```

如果单独安装了技能，请在技能目录运行 `python src/lab.py launch --reply zh-CN`。命令会返回一行 Markdown，包含面板链接和当前状态，Agent 可以原样转发。没看到标签页时，打开返回的链接即可。需要英文时用 `--reply en`，需要精简 JSON 时把 `--reply zh-CN` 换成 `--brief`。

每次控制前先用 `python start.py status` 查看完整状态。只启动服务时在启动命令末尾加 `--no-open`，停止播放并保持当前姿态用 `python start.py stop`，结束会话用 `python start.py close`。

- **默认会话。** 省略 `--session` 时，命令行会复用当前技能安装目录对应的面板。OpenCode 默认给每个聊天分配独立会话。需要在命令行隔离不同聊天时，每条命令都在操作名前加 `--session ID`，同一聊天沿用同一个 ID。
- **一个人使用多个本地 Agent** 时，可以让不同安装目录的助手[共用一个已配对的面板](#shared-panel-zh)。

**升级前**，请先停止播放、断开设备，再关闭旧预览和控制器。让 Agent 打开解压后的[新版目录](https://github.com/LexZeon/osr-agent-skills/releases/latest)。如果单独安装过技能，请替换 `osr-motion-lab`，移除旧的单轴技能。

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

**串口占用或拒绝访问？** 如果其他会话正在控制设备，请在对应面板点「断开连接」。关闭正在使用该端口的其他控制器或串口监视器，再点「刷新」重试。

<a id="paired-zh"></a>
### 可选的真机配对

要让**指定的本地助手**连接已知设备，先按上面的步骤安装串口库，再把一个 UTF-8 编码的 JSON 对象保存在 `%LOCALAPPDATA%\osr-motion-lab\profiles\NAME.json`。没有 `LOCALAPPDATA` 时使用 `~/.cache/osr-motion-lab/profiles/NAME.json`。把 `NAME` 换成本机配置名。文件只保存在本机，勿上传到仓库。

**由软件限速。** 无论限制在中位附近还是使用完整工作范围，都填写以下[六个字段](skills/osr-motion-lab/src/paired.py)。Motion Lab 会对串口指令插值并限速，因此完成动作可能比预览耗时更长。

| 字段 | 填写内容 |
| --- | --- |
| `usb`、`identity`、`firmware` | USB `VID:PID`（各四位十六进制数）、D0 返回的完整一行文字（去掉换行符）、D1 固件字符串 `TCode v0.3` 或 `TCode v0.4`。 |
| `travel_ceiling_mm` | 经核实的 L0 在 **D2 完整范围**内的行程上限，单位毫米，须为正数。它用于计算指令限速。手动校准仍要填写实测满行程。 |
| `max_offset` 或 `use_device_ranges` | 二选一。限制在中位附近时，`max_offset` 填 1–1000 的整数，表示各轴向中位两侧最多偏移多少个控制器坐标单位。只有设备所有者确认完整工作范围后，才可用 `"use_device_ranges": true` 替换 `max_offset`，采用 D2 报告的各轴范围。 |
| `max_step` | 播放时每轴每帧的最大变化量，单位为控制器坐标。限制在中位附近时填 **1–20** 的整数，使用完整范围时填 **1–80** 的整数。按设备核实后填写。无法确认时请先使用模拟器。 |

**可选的固件限速。** 只有在你已核实完整工作范围，并确认控制器能自行限速时，才可选用。配置只保留 `usb`、`identity`、`firmware`、`"use_device_ranges": true` 和 `"firmware_timed": true` 五项。省略 `max_offset`、`travel_ceiling_mm` 和 `max_step`。

此时自动播放会按模拟器的时钟逐帧发送相同的六轴目标，沿用预览的 0–3 Hz 频率设置、L0 联动和端点减速。软件不再限制自动播放时相邻两帧的坐标变化量。实际运动取决于固件。预览显示指令坐标，软件不测量机械部件的实际位置。

```shell
python start.py launch --profile NAME --reply zh-CN
```

在 OpenBot 里，给[助手的启动命令](#openbot-zh)加上 `--profile NAME`。在 OpenCode 里，启动应用前设置环境变量 `OSR_LAB_PROFILE=NAME`，发链接或输入 `/osr-motion-lab` 就会使用该配置。`--profile`、`--attach-usb` 和 `--check-usb` 只能三选一。

**看到「真机已连接」后，再用自然语言发动作指令。** 配对要求只有一台设备匹配，并核对身份、固件和六轴范围。配对失败时暂停编排。空闲或播放时重复发链接，都会复用连接和面板。第一次播放会先慢速回中。**如果尚未回中，进入测量模式也会先回中。** 之后打开「滑动即发送」，滑块会在配对范围内控制选中的轴，单独拖动滑块不会修改限位。

使用 `use_device_ranges` 配对后，面板会记住这台设备各轴的测量上下限。D2 提供外边界和初始范围。

**L0 如何影响平移和倾斜？** 模拟器和真机都先算出当前高度在 L0 测量范围内的相对位置，再按底部、1/3、2/3 和顶部这四个节点线性插值计算[联动倍率](skills/osr-motion-lab/SKILL.md)。应用倍率并裁剪后，L1、L2、R1、R2 围绕各自测量中点对称缩放。每根轴的有效行程宽度为 `该轴测量宽度 × (L0 测量上限 − L0 测量下限) / 9999`。R0 保留自身范围。

等量移动 L0 上下限会保留缩放比例和辅助轴中点。Agent 设置的 `low`、`high` 只决定动作端点，不改变测量基准。固定范围的 `max_offset` 配置不叠加这层缩放。

在同一会话里运行两次 `python start.py status --brief`，确认 `target=hardware`、`physical_device_connected=true`，并检查播放时 `frames` 是否递增。回中指令也会计入帧数。运行 `python start.py status --control` 时，`first_frame_at` 在发出第一帧播放指令前一直是 `null`。实际运动需另外观察。

测量滑块旁会显示端口、轴、目标和已发指令。关闭「滑动即发送」可先调整目标，再点「发送当前位置」。目标不变时不会重复发送。只读待机时，滑块仍然只控制模拟器。需要把串口交给另一个独立会话时，先点「停止」，再点「断开连接」释放串口。

已在 OpenBot 新话题和 USB TCode v0.3 控制器上验证六轴串口输出、单独调整 L0、查询状态和重复启动时循环不中断、停止、逐轴测量与全部轴回中。该控制器不提供实际位置反馈。

<a id="shared-panel-zh"></a>
### 可选的单人跨 Agent 共享面板

如果你在同一台电脑、同一个系统账户下切换本地 Agent，可以让它们复用同一个面板和 USB 连接，保留当前循环。**同一时间只让一个 Agent 发控制指令。** 任一接入的聊天修改动作或叫停，都会影响同一台设备。

1. 按[真机配对](#paired-zh)设置好设备，用 `python start.py launch --profile NAME` 启动，省略 `--session`。在同一安装目录运行 `python start.py status`，从完整 JSON 中复制 `session` 的值。它以 `panel-` 开头，后接 24 个小写十六进制字符。如果单独安装了技能，两条命令里的 `python start.py` 都换成 `python src/lab.py`。
2. 在本机保存 UTF-8 文件 `%LOCALAPPDATA%\osr-motion-lab\owner.json`。没有 `LOCALAPPDATA` 时使用 `~/.cache/osr-motion-lab/owner.json`。文件与 `profiles` 文件夹同级，只写下面两个字段。将 `NAME` 换成不带 `.json` 的配对配置名，示例会话 ID 换成刚复制的值。

   ```json
   {"profile":"NAME","session":"panel-0123456789abcdef01234567"}
   ```

3. 在已分配技能的 OpenBot 助手或装有插件的 OpenCode 里照常发送仓库链接。修改文件后重新打开 OpenCode，环境变量 `OSR_LAB_PROFILE` 不设置，或设为同一配置名。此时命令行和 OpenBot 省略 `--session` 时也会使用共享面板。普通 `launch` 会自动选用已配对的配置，单发链接不会启动运动。

需要独立测试模拟器时，运行 `python start.py --session separate-demo launch`，后续命令沿用这个 ID。要取消共享，移除本机的 `owner.json` 并重新打开 OpenCode。若也要关闭自动配对，一并移除显式设置的 `--profile` 或 `OSR_LAB_PROFILE`。未配置 `owner.json` 时，原有的安装目录和聊天会话规则保持不变。

<a id="usb-standby-zh"></a>
### 可选的 USB 只读连接

装好串口库后，如果希望发链接时就连接真机，可以只给**你指定的本地助手**授权。在[这个助手的指令](#openbot-zh)中，给启动命令加上 `--attach-usb VID:PID`，把 `VID:PID` 换成设备的 USB 厂商和产品编号，各用四位十六进制数。只想试一次时，可以在仓库根目录运行下面的命令。

```shell
python start.py launch --reply zh-CN --attach-usb VID:PID
```

只有一个端口匹配且固件（D1）和六轴范围（D2）都通过验证时，才会保持**只读待机连接**。此时真机输出锁定，模拟器继续原来的循环。要让真机播放，仍须手动填写 L0 实测满行程（毫米），点击「连接并校准」并完成校准。

使用这条指令再次发链接会复用原串口。点击「释放串口」或在同一会话执行 `disconnect` 可断开连接。拔插设备不会自动重连。要恢复默认行为，从助手指令里移除该选项即可。

只想临时检查时，把 `--attach-usb VID:PID` 换成 `--check-usb VID:PID`。检查结束后会释放临时打开的端口。两者不能同时使用。

在 [`--brief` 返回的 JSON](skills/osr-motion-lab/SKILL.md#usb-access) 中，`usb_check.status=standby` 表示真机已连接（`physical_device_connected=true`），输出仍指向模拟器（`target=simulator`）。**SIM** 表示软件模拟串口。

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

思考默认关闭，网页上的「思考」开关与 OpenCode 命令同步，按面板会话保存。使用同一个共享面板的聊天也共用这项设置。模拟器和六轴真机模式都支持。切换时正在播放的动作会继续。开启后需要模型支持推理功能，回复和动作编排可能变慢。对于必须推理的模型，快速模式也可能保留最低档思考。

两段演示展示的是六轴模拟器。上下、平移、倾斜、扭转各有自己的节奏。两种模式都服从明确的停止指令和轴范围选择。

<a id="local-model-zh"></a>
### 🧠 给 OpenCode 接入本地模型

下面的配置供 OpenCode 适配器使用。Codex 等能自行编排动作的 Agent 可以直接调用 Python。OpenCode 适配器在 v2.2.5 上验证，提供方名称为 `local`，需要选择支持结构化 JSON 输出的 Ollama 模型。

已有可用的本地提供方，直接在 OpenCode 里选模型即可。第一次配置时，运行 `ollama list` 查看已安装的模型名。把[配置示例](docs/opencode.example.json)复制到仓库根目录，命名为 `opencode.json`，把两处 `YOUR_MODEL` 都换成实际模型名。已有配置时请合并所需字段。改好后重新打开项目。

示例中的聊天地址是 `http://127.0.0.1:11434/v1`，后台动作编排默认使用 `http://127.0.0.1:11434/api/chat`。如果本地服务用了其他端口，更新聊天地址，并在启动 OpenCode 前将 `OSR_LAB_PLANNER_URL` 设为对应的完整本地 `/api/chat` 地址。

### 🔍 项目说明

- [Motion Lab](skills/osr-motion-lab/SKILL.md) 介绍四个动作模块、速度曲线，以及 L0 位置怎样缩放其他轴的幅度。这套倍率作用于软件输出，实际机械间隙取决于设备。
- 内置的 [SR6 模拟器及其依赖](skills/osr-motion-lab/web/vendor/ORIGIN.md)保留上游许可证和署名。

<a id="attribution-zh"></a>
## 署名要求

从 v0.12.5 起，原创内容采用 [LexZeon协议 1.0](LICENSE)，协议原作者为 [GitHub 上的 LexZeon](https://github.com/LexZeon/LexZeon-License)。此前按 MIT 发布的版本保留原条款。每个产品、服务、集成中的使用位置和项目文档都须标明原作者 **LexZeon**。没有界面的工具须在随附源码或操作说明中标注。每一条宣传帖、商店页面、视频、演讲和演示都须单独署名。

直接使用时可写 **本项目来自 GitHub，原作者 [LexZeon](https://github.com/LexZeon/osr-agent-skills)**。你或 AI Agent 参考本仓库后，即使完全重写代码、只借鉴思路，也须按署名约定说明借鉴了什么，并附上来源。

> 本项目借鉴了 [GitHub 上的 OSR Agent Skills](https://github.com/LexZeon/osr-agent-skills) 的思路，原作者为 **LexZeon**。

使用或改写代码时，另请标明 **原始代码由 LexZeon 编写**。
