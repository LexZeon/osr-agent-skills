<p align="right"><a href="README.md"><kbd>　English　→　</kbd></a></p>

<h1 align="center">OSR Agent Skills</h1>
<p align="center"><strong>跟 AI 说「像细雨一样轻」或「上下幅度再大一点」，看它会怎么让机器动起来。</strong></p>

这是一组用于具身智能研究的 OpenCode 技能。Agent 会根据你说的话和聊天氛围，自主选择动作，让机械设备“跳舞”。接上真机，它可以通过 USB 控制 OSR 设备上下运动；打开模拟器，还可以看它怎样同时安排平移、倾斜和扭转。

<p align="center"><a href="#quick-start-zh"><b>开始使用</b></a> · <a href="https://lexzeon.github.io/osr-agent-skills/zh/"><b>▶ 看中文版演示 · 1 分 23 秒</b></a></p>
<p align="center"><a href="https://lexzeon.github.io/osr-agent-skills/zh/"><img src="docs/cover-zh.jpg" alt="点击观看中文版演示，左侧是 OpenCode 对话，旁边是实时六轴模拟器和动作轨迹" width="720"></a></p>

<a id="quick-start-zh"></a>
## 🚀 第一次使用

1. [下载源码 ZIP](https://github.com/LexZeon/osr-agent-skills/archive/refs/heads/main.zip) 并解压，或者克隆仓库。用 **OpenCode** 打开项目最外层，也就是能看到这份说明的文件夹。两个命令都放在这个项目里。
2. **先看它动起来。** 装好 Python，在项目聊天里输入 `/osr-motion-lab --demo`。浏览器会打开六轴模拟器并播放内置动作。手边没有设备或还没配好模型，也能先试这一步。
3. **换你和 AI 说话。** 选好[本地聊天模型](#local-model-zh)，输入 `/osr-motion-lab --semantic`，再发一句 **「像细雨一样轻」**。等它动起来，再说 **「上下幅度再大一点」**。AI 先回复，下一组动作编好就接上。播放期间可以继续聊天。
4. **让真机动起来。** 在 Windows 上运行 `python -m pip install -r skills/osr-love-bridge-v4/requirements.txt`，通过 USB 接入支持 T-Code 的设备。另开一个项目聊天，输入 `/osr-love-bridge-v4`。看到识别出的 COM 口后，再说 **「小幅上下三秒，然后回中结束」**。输入 `/osr-love-bridge-v4 --stop` 即可结束控制并释放串口。

### 选择谁来决定动作

| 在项目聊天里输入 | 会发生什么 |
| --- | --- |
| `/osr-motion-lab --semantic` | 模拟器按你的意思调整。只是提问时，当前动作继续播放。 |
| `/osr-motion-lab --free` | 由 AI 自己决定采纳、部分采纳、另选动作或维持原样。 |
| `/osr-motion-lab --l0-only` · `--all` | 预览只用上下轴，或开放全部六轴。 |
| `/osr-motion-lab --stop` | 暂停预览，停在当前姿态。 |
| `/osr-love-bridge-v4 --list-ports` · `--status` | 列出串口，或查看真机当前连接。 |

真机控制目前支持 **L0 上下轴**。两段演示展示的是**六轴模拟器**。模拟器里的上下、平移、倾斜、扭转各有自己的节奏。你可以保留喜欢的倾斜动作，只让上下再大一点。两种模式都服从明确的停止指令和轴范围选择。

<a id="local-model-zh"></a>
### 🧠 接入本地模型

本项目在 OpenCode v2.2.5 上验证。电脑上需要能运行 `python`，聊天需要一个支持结构化 JSON 输出的 Ollama 模型，OpenCode 里的提供方名称设为 `local`。模拟器使用 Python 标准库，真机另需 pyserial。

已有可用的本地提供方，直接在 OpenCode 里选模型即可。第一次配置时，运行 `ollama list` 查看已安装的模型名。把[配置示例](docs/opencode.example.json)复制到仓库根目录，命名为 `opencode.json`，把两处 `YOUR_MODEL` 都换成实际模型名。已有配置时请合并所需字段。改好后重新打开项目。

示例中的聊天地址是 `http://127.0.0.1:11434/v1`，后台动作编排默认使用 `http://127.0.0.1:11434/api/chat`。如果本地服务用了其他端口，更新聊天地址，并在启动 OpenCode 前将 `OSR_LAB_PLANNER_URL` 设为对应的完整本地 `/api/chat` 地址。

### 🔍 项目说明

- [六轴模拟器](skills/osr-motion-lab/SKILL.md)介绍四个动作模块、速度曲线，以及 L0 位置怎样缩放其他轴的幅度。这套倍率作用于软件输出，实际机械间隙取决于设备。
- [真机控制 V4](skills/osr-love-bridge-v4/README.md)介绍串口识别、上下轴工作范围和实测行程的设置方法。
- 原创技能代码使用 [MIT 许可证](LICENSE)。内置的 [SR6 模拟器及其依赖](skills/osr-motion-lab/web/vendor/ORIGIN.md)保留上游许可证和署名。
