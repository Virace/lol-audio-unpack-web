# 浏览器后端发行与工作台通知

## 打包

使用 Node.js 24 和本仓锁文件。在全新目录用 `npm ci` 安装。已有依赖的开发目录请沿用原安装方式。构建不访问 LAU、游戏目录或相邻源码。

~~~powershell
$env:LAU_RESOURCES = '完整资源 JSON 的绝对路径'
npm run package
~~~

[打包器](tools/package.mjs) 编译并回读 ZIP，核对逐文件摘要。给出 `LAU_RESOURCES` 后还检查整个 JSON 的字节数、SHA-256、内部修订和格式，调用实际后端握手。未提供时只生成后端 ZIP 和清单，不生成资源。更换资源修订时从 LAU 的已知提交按 [README](README.md#接入工作台) 重新导出，同步 [资源来源和摘要](tools/resources.json)。资源文件只随发行附件分发，不能把临时目录或词表提交到源码。最低工作台 1.1.0，后端 API 1.3，资源格式 1。握手同时提供 `riotCdn.manifests` 和 `riotCdn.pairs`。工作台按能力兼容旧单 GAME 和目录来源。

同一次交付的三个文件位于 `release/`。

- `lol-audio-unpack-web-<版本>-backend.zip` 包含整个 `dist/`，保留入口、Worker、WASM 和许可。打包器分别检查 `reader-worker` 和 `stream-worker`，带资源构建还检查握手中的 `riotCdn.pairs` 非空及 `delivery.zip`、`delivery.progress`、`delivery.partialZip`。
- `lol-audio-unpack-web-<版本>-manifest.json` 记录仓库、提交、绑定版本、最低工作台、API、资源和 ZIP 摘要。提交为 null 仅用于本地预览。
- `lau-resources-v1.json` 为清单对应的 LAU 导出原件。文件摘要和 JSON 中的 revision 分别核对。

## 本地配对验收

按[工作台本地装配步骤](../lol-audio-unpack-workbench/RELEASING.md#本地装配)用两份清单生成站点。用实际应用站点 `_headers` 的本地服务打开，核对宿主页和工作台 iframe 响应的 `Content-Security-Policy`。普通静态服务可能忽略这个文件。

Riot CDN 要求[站点响应头](../lol-audio-unpack-workbench/site/_headers)的 `connect-src` 同时覆盖同源、`https://lol.secure.dyn.riotcdn.net/channels/public/releases/` 和 [README 列出的两个 Bundle 目录](README.md#riot-cdn)。核对宿主页和清单 Worker 实际获得的策略。只允许同源时仍能加载目录，但会阻止清单和分片。

用无目录授权的会话核对[样本和各阶段请求](docs/features.md#riot-cdn-联调)。工作台版本相同的不同构建可能支持不同的清单输入，记录契约包和静态包的摘要。更新候选时分别核对真实 RMAN、角色和完整版本。

按[选版契约](../lol-audio-unpack-workbench/contract/v1/riot-cdn.md)核对工作台的 `GET /audio-data/v1/versions.json`。静态表为 UTF-8 JSON，`live` 按数字主次号升序，每个补丁至多一行。`pbe` 为同结构的一行或 `null`。每行仅含字符串 `patch`、`gameId`、`lcuId`，双 ID 保留 16 位大写十六进制及前导零。用同一地区和补丁的 Windows 清单，另存取样和可用性记录。以 `ETag` 和 `Cache-Control: no-cache` 重验证，304 复用原响应。核对超时、坏表及取消后原来源和手动入口仍可用。单独验证后端时直接传选好的双 ID，另记宿主读表是否实测。

1. 双清单工作台从候选、双 ID、双文件和两个混合方向检测。确认首次可用时优先 `zh_CN`，打开后能用数字 ID 找到中文英雄、皮肤、技能和原画。切换资料语言与切换配音分别核对。单 GAME 和旧工作台仍能检索、试听、下载和解包。
2. 核对角色反置、主次版本不符、无效地址、取消和失败后重试。显式提供的 LCU 失败时保留当前来源。同 GAME 更换 LCU、换配音、切回目录后，旧位置和凭据失效。
3. 文件输入不上传，打开不重下清单。记录检测、打开、详情、图像、重复查询和切换的请求数、字节数和索引内存。确认分片为 206、范围与内容正确，拒绝整包 200。关闭后检查 Worker 释放。
4. 两个补丁分别追到具体事件、物理位置、播放结束以及落盘的原件、WAV 和 ZIP。按同一输入核对独立原件与解码结果。记录静音播放和设备实听各自的结果。对比性能时固定操作次序，区分首次和重复调用，装备列表与取图分开计时，也核对全部图标和完整导出耗时。
5. 对照 [1.3 下载契约](../lol-audio-unpack-workbench/contract/v1/delivery.md)及[本仓类型](contract/v1/delivery.ts)。先核对配套静态包、契约包与八份类型，再分别接入新旧端，核对能力缺失和未请求部分交付时的完整包语义。实测跨英雄 500 个 WAV 中一个失败，自动下载 499 个有效音频和一份报告。回读成员顺序、路径、CRC、独立摘要，核对原件保留、全败、筛除、取消、切源、目录局部失败及归档失败。用中英文请求检查同一错误，页面和清单的说明随语言变化，错误码、位置、尝试次数和指定命名规则保持一致。固定包、网络与输入交替开关进度，比较耗时、请求、长任务、内存与释放。
6. 清单 GET 和物理分片分别验证首次短读后恢复、持续短读、限流、永久错误及共享读者取消。用 16.24 的 `4149FE4D28F76484` 闭区间 `8789855–8797598` 回放 161 / 7,744 字节。确认最多三次，同批依赖同一失败分片的位置不重置预算。将受控响应与真实 CDN 结果分开记录。
7. 按[来源准备和读取反馈](../lol-audio-unpack-workbench/contract/v1/reading.md)分别核对 `prepareSource` 与 `readProgress`。取消、过期、权限变化或提交身份不符后，旧工作台的试听和已选位置仍可用。提前提交后继续加载头像，释放准备标识不影响已打开的目录。区分默认 ID 的冷启动、刷新、单项过期或损坏、存储拒绝，以及清单文件和自定义地址。分别记录 RMAN、验证元数据、名单、图标和用户选择后的实际请求。
8. 用亚索原皮音效 `466565523` 的参数探测核对 `4AC76885ED2934EC` 闭区间 `17931288–18179506`。无响应头时取消需省略状态，404 后停止，短读恢复后字节累计含重传。并行读取按执行标识合并计量，检查一名订阅者取消时其余读者能否完成。浏览器阻止起播时由用户点播放继续，确认不会再次取原件或自动提交保存。

分片重试使用 [锁文件](package-lock.json) 中的正式 npm 包 `riotmanifest@3.1.0`。用 `npm ci` 直接构建，核对发行清单的依赖版本、`reader-worker` 和 `rman` WASM 的摘要。早期候选曾用同名的本地 3.0.0 归档，公开 3.0.0 不执行上述重试。

在浏览器选择真实客户端根目录，选定已安装的配音，等英雄或地图名单加载完成，再检索已知事件、试听和下载原件。启用目录记忆时刷新，核对配音和检索结果。记录浏览器报错，区分实际出声和静音播放、发起下载和写盘完成。

握手和配音列表都不需要解压 WAD。选配音后才会初始化解压器，需确认没有 CSP 拦截。升级 `zstddec` 时复核[内嵌 WASM 的加载方式](vite.config.ts)，站点只允许同源连接时也应能解压。

## 公开预览

[web-release](.github/workflows/release.yml) 对推送 main、PR 和手动运行执行构建。获准发布时推送与 package.json 相同版本的 v 标签，生成草稿。预发布使用形如 `v0.0.1-pre.1` 的标签。重跑会比对同名附件，只给草稿补缺。若近期公开发行中有同摘要 JSON，工作流自动复用。首次或资源变化时，将上面已核验的资源文件附到草稿再公开，不能缺件发布。公开前须完成[本地配对验收](#本地配对验收)。

## 通知工作台

在本仓 GitHub Actions 的 `production` 环境设置变量 `WORKBENCH_APP_CLIENT_ID` 和密钥 `WORKBENCH_APP_PRIVATE_KEY`（完整 PEM）。App 安装到 `Virace/lol-audio-unpack-workbench`，授予 Actions 写权限。建议环境仅允许 main。无需 Cloudflare 凭据。

[notify-workbench](.github/workflows/notify-workbench.yml) 接收公开发行事件，包括预发布，再调度本仓 main 签发仅限工作台仓库的短期令牌。工作台在自己的 main 重新解析已公开附件，见[网站交付规则](https://github.com/Virace/lol-audio-unpack-workbench/blob/main/RELEASING.md#在线工作台)。通知成功只代表调度已受理，还要核对下游运行结果。

手动运行时选 main。默认 `verify` 只请求下游读取部署状态和检查域名。`sync` 会让工作台选包并部署，可在补齐发行或通知失败后使用。两种操作都不触发本机 LAU 发版。
