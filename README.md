# 微信双向桥 · Orca WeChat Bridge 0.3.1

![微信双向桥 · Orca WeChat Bridge](assets/social-preview.jpg)

用本人微信给本机 Orca Bot 发消息。首次来信会创建专属会话，后续消息沿用它。插件将可确认属于本轮的回复合并成纯文本发回微信。关闭侧栏后仍可收信，Orca 需要保持运行，插件需要保持启用。

这是独立的非官方社区插件，与腾讯、微信和 Orca 官方无隶属关系。项目地址为 [zhiyzheng/orca-wechat-bridge](https://github.com/zhiyzheng/orca-wechat-bridge)。

## 安装与授权

需要本机 Orca **1.4.284 或更高版本**、一个可用的 Bot，以及可访问微信 iLink 和媒体 CDN 的网络。主要面向 Linux 桌面版。macOS 和 Windows 提供路径适配，尚未实机验证。仅支持本机环境，远程、WSL 跨系统调用和开发版自定义启动脚本不在支持范围内。

在 Linux 使用 **Orca IDE 的** `orca-ide`。系统的裸 `orca` 可能启动 GNOME 屏幕阅读器。在其他平台请将以下命令中的程序名换成本机 Orca IDE 的 CLI。路径含空格时在终端给路径加引号。

```sh
orca-ide plugin install zhiyzheng/orca-wechat-bridge --environment local --json
```

也可下载并解压源码，在含 `orca-plugin.json` 的干净目录运行以下命令。运行插件无需安装 npm 依赖。

```sh
orca-ide plugin validate . --json
orca-ide plugin inspect . --json
orca-ide plugin install . --environment local --json
```

1. 首次安装遇到 `approval_required` 时，核对来源、版本、代码和权限。信任后按回执重跑同一安装命令并附加 `--approve` 和本次指纹。内容变化需要重新核对。
2. 在 Orca 插件管理中确认「微信双向桥」已启用，打开微信侧栏。升级时沿用原安装来源和插件键，避免两个实例同时收信。不同插件键的绑定和存储相互独立。
3. 选择「接收消息的 Bot」，点击「显示绑定二维码」，用本人微信扫码确认。手机显示配对码时在侧栏输入 PIN。过期后重新获取二维码。
4. 显示「已连接」后发一条微信消息，在「已映射会话」查看对应关系。重启会恢复保存的绑定。令牌过期需重新扫码，换账号前先「断开绑定」。

## 消息和媒体

- 一个插件实例绑定一个微信账号和一个 Bot，仅处理一对一消息。支持文字、图片、视频和文件。语音仅转交微信提供的转写文本。群聊、撤回和主动发送附件不受支持。
- 图片、视频和文件下载到本机，Bot 收到附件的本地路径。默认位置为用户主目录下的 `Downloads/Weixin`。在侧栏「媒体下载目录」填入可写的绝对路径，点击「保存目录」。缺失目录会自动创建，设置只影响新下载，旧文件不会迁移。单附件上限 100 MiB，超时 60 秒，失败时正文会标明。
- 消息串行处理。请避免在同一 Bot 会话同时发起其他任务，归属不明的回复可能无法回传。后台邮箱终端关闭后会尝试重建，重建期间、插件停用或 Orca 退出时可能错过回信。
- 插件按消息记录去重。明确未派发时会有限重试，重启也可能恢复明确失败的记录。**结果未知时请先查看 Bot 会话或微信聊天**。确认未送达再从「待处理」重投，已送达可忽略。忽略会保留去重记录。迟到回信可在「待处理回信」中查看，有明确路由才能重投，无归属的只能忽略。

## 找不到 Bot 或派发失败

0.3.1 从资源目录读取归档文件条目，避免 Electron 把 `app.asar` 显示为虚拟目录时误拒绝启动器。预检超时调整为 20 秒，日志会提示启动器检查或 Bot 列表读取的具体失败阶段。插件宿主的环境可能与交互终端不同。

1. 检查插件宿主的 `ORCA_CLI_COMMAND`。如需指定，请用当前安装的 CLI **绝对路径**，可含空格，不加参数、引号或 shell 表达式。支持指向打包启动器的软链接和可识别的 Linux 会话转发脚本。通常无需设置。
2. 插件从宿主资源目录查找 `resources/bin/orca-ide` 或 `resources/bin/orca`，兼顾 macOS 的 `Contents/Resources` 和 Windows 的 `.exe`。可识别宿主安装时只接受该安装的启动器。否则还会检查 Windows 默认安装目录和 PATH 里的绝对目录。Linux 在 PATH 中仅查找 `orca-ide`。
3. 确认软链接指向资源目录内有执行权限的启动器，别指向顶层 Electron 主程序。仅支持带 `app.asar` 和解包 CLI 入口的安装布局。Unix 启动脚本和相关文件须归当前用户或 root 所有，且组和其他用户不可写。只使用可信安装来源和 PATH，路径检查不能验证软件签名。
4. 用已核对的启动器运行 `orca-ide bot list --environment local --json`，确认服务正常。修复后重新打开面板。若改了宿主环境变量，需重启 Orca。仍失败时用 `orca-ide plugin logs local.wechat-bridge` 查看本机文件夹安装的日志，其他安装请替换为回执里的插件键。

插件使用只读 Bot 列表预检。面板过滤配对电脑上的 Bot，每次派发前会重新核对目标 ID 是否属于本机。其他调用的启动器预检结果最多缓存一分钟，启动器或入口文件变化会重新检查。候选不可用、预检失败或系统明确拒绝启动时可继续查找。实际派发启动后遇到超时、中断或不确定回执，不会换路径重发。

## 权限和隐私

这是以当前用户权限运行的 `trusted-worker`，能访问本机文件、网络和子进程。请仅连接可信 Bot，并评估其工具权限。微信消息和附件可能触发 Bot 操作，也可能按 Bot 的配置传给模型服务。

| 授权 | 用途 |
| --- | --- |
| `secrets:own` | 保存微信绑定令牌、账户和服务地址 |
| `storage:own` | 保存游标、会话映射、去重记录、待处理正文和路由、邮箱句柄及媒体设置 |
| `workspace:read` | 为回信邮箱查找本机工作区 |
| `terminal:send` | 创建和维护回信邮箱终端 |

二维码在本机生成。插件通过 HTTPS 访问微信 iLink 和 CDN，通过本机 Orca CLI 查询 Bot、派发消息、读取邮箱和会话历史。派发正文短暂写入临时文件，结束时尝试清理。断开绑定后下载文件和历史记录可能仍保留。请保护下载目录和插件数据，分享日志前移除账号、路径、会话标识和正文，切勿公开令牌、二维码或 PIN。

## 开发与许可

开发环境使用 Node.js 22+。在独立开发副本中用 `npm ci` 安装开发依赖，`npm test` 运行已有 Node 测试。发布目录应排除 `node_modules` 和本地运行数据。提交后可用 `plugin release-entry . --json` 核对 HEAD 的发布信息。

本项目采用 [MIT 许可证](LICENSE)。感谢以下 MIT 项目，分发时请保留原许可、署名和[第三方声明](THIRD_PARTY_NOTICES.md)。

- [loqiu/Orca-WeChat-Bridge](https://github.com/loqiu/Orca-WeChat-Bridge) 提供 CLI 与回复归属算法、绑定、投递、面板和测试的基础，见 [loqiu 许可](LICENSES/loqiu.txt)。
- [WoYun520/orca-mira-plugins](https://github.com/WoYun520/orca-mira-plugins) 的 weixin-bot 提供二维码渲染和媒体下载实现，见 [WoYun520 许可](LICENSES/WoYun520.txt)。
