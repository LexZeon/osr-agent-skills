<p align="right"><a href="README.md"><kbd>　English　→　</kbd></a></p>

<h1 align="center">OSR Agent Skills</h1>
<p align="center"><strong>跟 AI 说「像细雨一样轻」或「上下幅度再大一点」，看它会怎么让机器动起来。</strong></p>

这是一组用于具身智能研究的 Agent 技能。Agent 根据你说的话和聊天氛围选动作，让机械设备“跳舞”。Codex 和其他能运行本地命令的 Agent 可以直接控制它，OpenCode 也有现成的斜杠命令。接上 USB 真机，可以控制上下运动。打开六轴模拟器，还能看它怎样安排平移、倾斜和扭转。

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

准备一台 Windows 电脑、装有 T-Code v0.3 或 v0.4 固件的 OSR 控制器，以及一根能传数据的 USB 线。真机当前支持 **L0 上下轴**。

1. **第一次使用，安装串口库。** 在解压后的仓库文件夹里打开终端，运行下面这条命令。

   ```powershell
   python -m pip install -r skills/osr-love-bridge-v4/requirements.txt
   ```

2. **连接设备。** 按设备说明供电，用 USB 数据线连接电脑。新建一个真机聊天。在 **Codex** 里说 **「读取 `skills/osr-love-bridge-v4/SKILL.md`，连接我的 USB 真机，等待我下一条消息。」** 在 **OpenCode** 里选好本地模型，输入 `/osr-love-bridge-v4`。看到固件识别成功并显示实际 COM 口，就连上了。
3. **试第一个动作。** 在同一个聊天里发 **「小幅上下三秒，然后回中结束」**。想看当前端口和动作阶段，可以让 Agent 查询控制器状态。在 OpenCode 里，对应的命令是 `/osr-love-bridge-v4 --status`。
4. **结束控制。** 跟 Agent 说 **「停止并释放设备」**，或在 OpenCode 里输入 `/osr-love-bridge-v4 --stop`。已经开始运动时，控制器会先回中，再释放串口。

**需要手动选端口时**，让 Agent 列出串口，或在 OpenCode 里输入 `/osr-love-bridge-v4 --list-ports`。例如设备显示为 `COM7`，就告诉 Agent 用 COM7，或输入 `/osr-love-bridge-v4 --port COM7`。列表为空时，可以在 Windows 的「设备管理器 → 端口（COM 和 LPT）」检查 USB 串口驱动。控制器默认按 65 毫米估算满行程，实测后可以用 `--mm-total` 指定毫米数。[真机参数说明](skills/osr-love-bridge-v4/README.md)

## OpenCode 模拟器控制

| 在项目聊天里输入 | 会发生什么 |
| --- | --- |
| `/osr-motion-lab --semantic` | 模拟器按你的意思调整。只是提问时，当前动作继续播放。 |
| `/osr-motion-lab --free` | 由 AI 自己决定采纳、部分采纳、另选动作或维持原样。 |
| `/osr-motion-lab --l0-only` · `--all` | 预览只用上下轴，或开放全部六轴。 |
| `/osr-motion-lab --stop` | 暂停预览，停在当前姿态。 |
| `/osr-think on` · `/osr-think off` | 开启思考，或恢复快速模式。从下一轮回复和动作编排生效。 |
| `/osr-think` | 查看当前聊天的思考设置。 |

思考默认关闭，每个聊天单独保存设置，模拟器和 L0 真机控制都支持。切换时正在播放的动作会继续。开启后需要模型支持推理功能，回复和动作编排可能变慢。对于必须推理的模型，快速模式也可能保留最低档思考。

真机控制目前支持 **L0 上下轴**。两段演示展示的是**六轴模拟器**。模拟器里的上下、平移、倾斜、扭转各有自己的节奏。你可以保留喜欢的倾斜动作，只让上下再大一点。两种模式都服从明确的停止指令和轴范围选择。

<a id="local-model-zh"></a>
### 🧠 给 OpenCode 接入本地模型

下面的配置供 OpenCode 适配器使用。Codex 等能自行编排动作的 Agent 可以直接调用 Python。OpenCode 适配器在 v2.2.5 上验证，提供方名称为 `local`，需要选择支持结构化 JSON 输出的 Ollama 模型。

已有可用的本地提供方，直接在 OpenCode 里选模型即可。第一次配置时，运行 `ollama list` 查看已安装的模型名。把[配置示例](docs/opencode.example.json)复制到仓库根目录，命名为 `opencode.json`，把两处 `YOUR_MODEL` 都换成实际模型名。已有配置时请合并所需字段。改好后重新打开项目。

示例中的聊天地址是 `http://127.0.0.1:11434/v1`，后台动作编排默认使用 `http://127.0.0.1:11434/api/chat`。如果本地服务用了其他端口，更新聊天地址，并在启动 OpenCode 前将 `OSR_LAB_PLANNER_URL` 设为对应的完整本地 `/api/chat` 地址。

### 🔍 项目说明

- [六轴模拟器](skills/osr-motion-lab/SKILL.md)介绍四个动作模块、速度曲线，以及 L0 位置怎样缩放其他轴的幅度。这套倍率作用于软件输出，实际机械间隙取决于设备。
- [真机控制 V4](skills/osr-love-bridge-v4/README.md)介绍串口识别、上下轴工作范围和实测行程的设置方法。
- 原创技能代码使用 [MIT 许可证](LICENSE)。内置的 [SR6 模拟器及其依赖](skills/osr-motion-lab/web/vendor/ORIGIN.md)保留上游许可证和署名。
