<p align="right"><a href="README.md"><kbd>　English　→　</kbd></a></p>

<h1 align="center">OSR Agent Skills</h1>
<p align="center"><strong>跟 AI 说「像细雨一样轻」或「上下幅度再大一点」，看它会怎么让机器动起来。</strong></p>

这是一组用于具身智能研究的 Agent 技能。Agent 根据你说的话和聊天氛围选动作，让机械设备“跳舞”。Codex 和其他能运行本地命令的 Agent 可以直接控制它，OpenCode 也有现成的斜杠命令。Motion Lab 用同一套六轴动作引擎驱动浏览器预览和兼容的 USB 真机。

> **仅限成人。本项目旨在面向成人。未成年人禁止参与**

## ⚠️ 免责声明与预期用途

**本项目严格仅用于教育、实验及娱乐性质的“硬件跳舞”用途。**

请**切勿**将此 Agent 技能用于“让设备跳舞”以外的任何用途。对于因您部署或使用此本地技能而引发的任何非预期场景、创意“滥用”或任何物理及数字层面的后果，作者概不负责。使用风险自负！

<p align="center"><a href="#hardware-zh"><b>🔌 连接真机</b></a> · <a href="#quick-start-zh">试用模拟器</a> · <a href="https://lexzeon.github.io/osr-agent-skills/zh/"><b>▶ 看中文版演示 · 1 分 23 秒</b></a></p>
<p align="center">在 Codex 里说「加载 <code>osr-motion-lab</code>，打开模拟器」。在 OpenCode 里直接输入 <code>/osr-motion-lab</code>。</p>
<p align="center"><a href="https://lexzeon.github.io/osr-agent-skills/zh/"><img src="docs/cover-zh.jpg" alt="点击观看中文版演示，对照聊天消息、六轴模拟器和实时动作轨迹" width="720"></a></p>

<a id="quick-start-zh"></a>
## 🚀 先试模拟器

装好 Python，[下载源码 ZIP](https://github.com/LexZeon/osr-agent-skills/archive/refs/heads/main.zip) 并解压，然后让 Agent 打开能看到这份 README 的文件夹。

| 你在哪里聊天 | 第一步 |
| --- | --- |
| **Codex**，或其他能读文件、运行本地命令的 Agent | 发一句 **「读取 `skills/osr-motion-lab/SKILL.md`，打开我的模拟器，接下来由你控制。」** Agent 用自己的模型选动作，通过 Python 控制预览。 |
| **OpenCode** | 先输入 `/osr-motion-lab --demo` 看内置动作。要跟着聊天动起来，选好[本地模型](#local-model-zh)，再输入 `/osr-motion-lab --semantic`。 |

接着说 **「像细雨一样轻」**，再试试 **「上下幅度再大一点」**，看它会改哪几个动作。一组持续动作会在你聊天时循环播放，直到下一组接管或你叫停。

用模拟器顶部的语言菜单可以切换 English 和中文，预览和帮助页都会记住你的选择。聊天时仍然可以用你喜欢的语言。

也可以在仓库目录里直接运行下面两行。第一行打开浏览器，第二行播放内置示例。看完后，用 `python skills/osr-motion-lab/src/lab.py --session preview close` 关闭这次预览。

```shell
python skills/osr-motion-lab/src/lab.py --session preview start --open
python skills/osr-motion-lab/src/lab.py --session preview demo
```

<a id="hardware-zh"></a>
## 🔌 连接真机

准备一台通过 T-Code 报告全部六个位置轴（L0、L1、L2、R0、R1、R2）的控制器、一根 USB 数据线，并完成设备自身的校准。新的 Motion Lab 真机输出共用模拟器的动作引擎，并将指令映射到设备报告的工作范围内。连接成功会自动打开预览。

1. **第一次使用，安装串口库。** 在解压后的仓库文件夹里打开终端，运行下面这条命令。

   ```powershell
   python -m pip install -r skills/osr-love-bridge-v4/requirements.txt
   ```

2. **连接六轴真机。** 按设备说明供电，用 USB 数据线连接电脑。选好本地模型，打开一个新的 OpenCode 聊天，输入：

   ```text
   /osr-motion-lab --hardware --mm-total 65
   ```

   将 65 换成你实测的 L0 满行程毫米数。命令核对固件和六轴、自动识别串口并打开预览，先进入测量模式。发现多个串口时，可加 `--port COM7`（换成实际端口号）。
3. **先校准，再交给 AI。** 在测量模式里点击「全部轴回中」，等待回中步骤完成，再逐轴调整位置，保存或编辑设备报告范围内的上下限。退出测量后，选择跟随／自由模式、切换思考，再继续和 Agent 聊天。已确认六个轴在校准中位时，可以在连接命令后加 `--centered` 跳过回中步骤。真机输出保留 L0 联动倍率，并对每帧指令做限速。预览显示已发送的目标坐标，固件没有位置反馈。
4. **暂停或断开。** 点击「停止」或输入 `/osr-motion-lab --stop` 可以保持最后的指令姿态。输入 `/osr-motion-lab --close` 关闭预览并释放串口。已有连接时再输入 `/osr-motion-lab` 可重新打开页面。

Codex 等能运行本地命令的 Agent 也可以加载 [Motion Lab 技能](skills/osr-motion-lab/SKILL.md)，指定实测行程和真机输出。输入 `/osr-motion-lab --hardware --port SIM` 可在软件串口上测试完整六轴输出流程。

新的六轴串口输出功能已经在软件模拟端口上验证，实际设备兼容性取决于固件及校准。[旧版 V4](skills/osr-love-bridge-v4/README.md) 仍可用 `/osr-love-bridge-v4` 驱动仅 L0 的设备。请使用单一控制器接管设备。

## OpenCode 模拟器控制

| 在项目聊天里输入 | 会发生什么 |
| --- | --- |
| `/osr-motion-lab --semantic` | 模拟器按你的意思调整。只是提问时，当前动作继续播放。 |
| `/osr-motion-lab --free` | 由 AI 自己决定采纳、部分采纳、另选动作或维持原样。 |
| `/osr-motion-lab --l0-only` · `--all` | 预览只用上下轴，或开放全部六轴。 |
| `/osr-motion-lab --stop` | 暂停预览，停在当前姿态。 |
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

- [六轴模拟器](skills/osr-motion-lab/SKILL.md)介绍四个动作模块、速度曲线，以及 L0 位置怎样缩放其他轴的幅度。这套倍率作用于软件输出，实际机械间隙取决于设备。
- [真机控制 V4](skills/osr-love-bridge-v4/README.md)介绍串口识别、上下轴工作范围和实测行程的设置方法。
- 原创技能代码使用 [MIT 许可证](LICENSE)。内置的 [SR6 模拟器及其依赖](skills/osr-motion-lab/web/vendor/ORIGIN.md)保留上游许可证和署名。
