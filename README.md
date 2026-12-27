# DSH 自定义插件：Obsidian 笔记库与选中文字工具

这是为 **DeepSeek Harness（DSH）** 编写的两个本地插件，也是课程作业《打造并介绍属于你的 DeepSeek Harness》的配套源码。作者：温叶茜。

| 目录 | 插件名 | 作用 |
| --- | --- | --- |
| [`dsh-obsidian/`](dsh-obsidian/) | `dsh-obsidian` | 让 AI 在 Obsidian vault 里列笔记、搜内容、读、写、打开笔记和今日日记 |
| [`dsh-selection-tools/`](dsh-selection-tools/) | `@local/dsh-selection-tools` | 在聊天里选中文字后右键：解释含义、用 Edge TTS 朗读、复制文本 |

## 安装与加载

两个目录都是 DSH 的本地 Cordis bundle，目录内的 `cordis.patch.yml` 是它们要插入 profile 的配置片段。把对应目录放到本机 DSH 能解析到的插件位置，再让 profile 加载该 `cordis.patch.yml`。`dsh-obsidian` 的配置在 **Settings → Plugins → Obsidian vault**；`dsh-selection-tools` 的可选配置见其 README。

每个插件的最低配置、所有工具和边界都写在各自的 README 中：

- [dsh-obsidian/README.md](dsh-obsidian/README.md)
- [dsh-selection-tools/README.md](dsh-selection-tools/README.md)

## 环境与边界

- `dsh-obsidian` 直接读写本地 Markdown，所有路径必须在 vault 内；`.obsidian`、`.trash`、隐藏目录和 `node_modules` 不扫描。写入立即落盘，聊天里没有撤销，依赖 Obsidian 自己的文件恢复。
- `dsh-selection-tools` 需要联网访问 `wss://speech.platform.bing.com`。选中的文本（最多 1500 字）会发给微软 Edge 朗读服务做合成，不写入磁盘；超过 1500 字会直接拒绝而不是截断。右键菜单只适用于 DSH 的 Web GUI。
- 两个插件都只在本地加载，没有发布到 npm；这是作业时实际使用的「够用版」。
