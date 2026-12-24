# LAU Web · WASM 后端协作入口

先读 [README](README.md) 并核对本仓 Git 状态。本仓只维护 [LAU 工作台的浏览器后端](src/index.ts)。构建、检查、配套版本和接入方式见 README。构建应能独立完成，不能要求存在相邻仓、游戏安装、Python 或 Rust 环境。

## 仓间协作

- [工作台](../lol-audio-unpack-workbench/README.md)维护唯一前端和 [v1 契约](../lol-audio-unpack-workbench/contract/v1/README.md)。UI、搜索筛选、勾选、播放器控件和挂载归工作台。本仓按能力实现 `Backend`，不另建页面，不复制词表，不直接导入相邻源码。[类型快照](contract/v1/index.ts)随核对过的契约包整体同步。协议变化先在工作台定义，再核对两个后端。
- [LAU 本体](../../Python/lol-audio-unpack/README.md)维护本机后端、业务资源、任务和媒体库。浏览器后端与本机后端并列，纯浏览器模式独立运行。使用 LAU 生成的完整版本化资源。分开记录工作台版本、API 版本、资源修订、后端及绑定版本。
- 三个应用仓和四个绑定仓均由维护者自行维护，可按需跨仓修改和协调发版。上游各自在同仓维护 Python 和 Web 绑定。WAD、BIN、BNK、WPK、事件图和预加载判定归 [league-tools](../../Python/league-tools/web/README.md)，事件分类和对象候选归 [lol-event-semantics](../../Python/lol-event-semantics/core/README.md)，解码及 WAV 归 [pyvgmstream](../../Python/pyvgmstream/web/README.md)，RMAN 和清单区间读取归 [PyManifest](../../Python/PyManifest/docs/web.md)。先在责任仓解决共性问题，再由本仓更新已验证的正式包和锁文件。提交、推送、发版及部署分别按明确授权执行。
- 本仓负责目录授权、GAME 与可选 LCU 清单会话、可信 CDN 地址、客户端资料、来源匹配、浏览器 I/O 和解压、试听会话、文件交付。只声明已接通的能力。工作台发版与 WASM 发版可联动更新站点，LAU 独立发版。网站装配和连接本机不属于本模块。
- 按[发行说明](RELEASING.md)检查完整后端包和配套资源。App 凭据由本仓 `production` 环境提供，仅通知工作台。验证跨仓通知用 `verify`，不在本仓存放 Cloudflare 凭据。

## 行为与验证

- 选择目录和拖放只在用户操作时发起，源目录始终只读，层级错误时提示应选根目录。游戏内容不上传，不将缓存当作长期原件。保留版本、语言、对象、事件、位置和来源差异。遇到歧义不得擅选。检测清单不切源，取消或打开失败应保留当前来源。成功切源、换语言、换目录或关闭后，旧请求和位置不能继续播放或交付。
- 按[清单契约](../lol-audio-unpack-workbench/contract/v1/riot-cdn.md)分别核实 GAME 和 LCU。配音和可用对象以 GAME 为准，按需从同一组合的 LCU 取资料。显式提供的 LCU 校验失败时不能退回单 GAME。保留单清单入口。
- 试听优先快速起播和保真。下载无需先试听。所有正式保存从所选原件重新读取，同输入、同格式、同有效配置下与目标 V4 完整成品逐字节一致。片段不能当作完整音频，未验证的转换保留原件选择。
- 按改动运行 README 中的检查。功能、API、绑定或性能改动交付前，对照改动前后从真实入口走到用户能核对的结果。API 要验证实际调用方能用返回值完成操作。关键步骤失败就继续修复，确实受阻时说明停在哪一步，不能把该功能报为已验证。
- 解析与交付使用真实客户端和独立预期，区分取得原件、解码、实际出声、发起下载和写盘完成。工作台联调用同源挂载入口，不能把目录替身当作系统授权实测。清单来源按[本地配对预览](RELEASING.md#本地配对预览)分别核对宿主策略、真实分片和同版原件。
- 升级[事件语义](docs/event-semantics.md)时关闭详细增强，按声明逐行核对分类、原名、对象及播放位置。只按当前来源确认对象和主款，TFT 排除项沿用宿主原处理。分别记录绑定、内核和协议版本。
- 能力变化时按稳定编号更新[功能对照表](docs/features.md)及统计，同步外部功能计划。上游支持或本地原型通过不能直接记为工作台已接入。详细验证记录、测试样本和开发流水账留在外部资料目录，不写入公开文档。

## 接手资料

在本仓根目录用 PowerShell 定位外部资料。

~~~powershell
python "$HOME/.agents/scripts/resolve_project_document_root.py" --project (Get-Location).Path
~~~

只在返回的资料目录内按相对路径读取。先看 `agent-context/00_CURRENT.md` 和 `plans/browser/features.md`。分工和发布决定见 `agent-context/20_DECISIONS.md`，目标见 `specs/browser.md`，重整和验证记录见 `plans/browser/wasm-backend.md`。本机基线见 `research/v4-baseline.md`。早期独立网页、离线 HTML、性能和全量音频实验只用于历史对照，不能当作当前能力或发版依据。涉及其他项目的外部资料时按其实际项目根单独解析。
