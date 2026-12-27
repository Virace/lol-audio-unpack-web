# 发行与交付说明

本文件面向维护者，记录本仓的打包产物、本地配对预览、发布草稿与测试站候选交接流程。

## 本地打包

需要 Node.js 24 与本仓锁文件，无需安装 LAU、游戏客户端或相邻仓库。

~~~powershell
npm ci
$env:LAU_RESOURCES = 'lau-resources-v1.json 的绝对路径'
npm run package
~~~

打包时先检查类型、运行离线测试并构建后端，再由[打包脚本](tools/package.mjs) 生成 ZIP 并逐文件校验 SHA-256。指定 `LAU_RESOURCES` 后，还会校验资源大小、摘要与修订号，并调用实际后端验证握手与能力声明。未指定时仅生成后端 ZIP 与清单（不产出资源文件）。

产物输出在 `release/`：

| 文件 | 说明 |
| --- | --- |
| `lol-audio-unpack-web-<版本>-backend.zip` | 完整的 `dist/` 构建产物（入口、Worker、WASM 与 `NOTICE.txt`） |
| `lol-audio-unpack-web-<版本>-manifest.json` | 版本、提交号、依赖版本、最低工作台版本、API 版本及逐文件摘要（工作树有未提交改动时 `commit` 为 `null`，仅供本地预览） |
| `lau-resources-v1.json` | 与清单摘要匹配的 LAU 导出业务资源原件 |

## 契约接入

- 更换业务资源修订时，从 LAU 主仓重新导出资源 JSON，并同步更新 [tools/resources.json](tools/resources.json) 中的提交号、修订、字节数与 SHA-256。资源 JSON 仅随发行附件分发，不提交到源码仓。
- 同步工作台契约时，对照同版 `-contract.zip` 整体更新 [contract/v1/](contract/v1/index.ts) 下的类型快照，并核对最低工作台版本与 API 版本声明。

工作台维护业务契约。内部联调用修订、提交和实际接入包摘要定位构建，比较字段、能力、默认行为、失败结果与样本。同号仍要核对差异，说明或构建引起的摘要变化按实际影响复验。内部同步替换不逐轮递增公开 API。可选扩展显式协商，无法安全协商的候选隔离使用。定版时与工作台对照上一公开契约，独立核对产品版本、最低工作台版本、协议、资源格式和能力，不冒用旧兼容声明。

随站交付的 WASM 需搭配工作台 1.3.0 或更高版本。提供配套资源时，打包会检查实际握手中的 `riotCdn.versions`、空的 `manifests` 与 `pairs` 以及动态选版和清单检测方法。未传资源时打包只检查包结构。

## 本地配对预览

新版装配器直接用 `aube run site <工作台清单> <后端清单> --serve` 预览。使用工作台 1.2.0 发布时的旧装配器复查时，加 `--backend-only` 排除当时的预览样本。

验证[动态版本列表](README.md#riot-cdn-版本列表)时，通过同源反向代理把 `/audio-data/v1/versions.json` 交给版本服务，其余请求交给预览服务并保留响应头。核对首次进入新增清单表单、刷新页面后再次进入时的 ETag 与 304 响应，以及候选顺序、双 ID、取消、手填、检测和打开。停用版本服务可检查有缓存时的正式服候选及无缓存时的手填入口。根 `/versions.json` 标识装配组合，其中 `wasm.pairs` 统计握手候选，新版为 0。

将本仓 `release/` 下的清单、后端 ZIP 与资源 JSON 交给 [lol-audio-unpack-workbench](https://github.com/Virace/lol-audio-unpack-workbench) 的站点装配脚本（`aube run site`）即可在本地启动同源预览服务。预览服务须应用站点的 `_headers` 响应头，不能用忽略响应头的普通静态服务替代。

**宿主响应头要求**：

- `.wasm` 文件须返回 `Content-Type: application/wasm`。
- 若启用 Riot CDN，宿主与 Worker 获得的 `Content-Security-Policy` 中 `connect-src` 须放行同源及以下 Riot CDN 路径：
  - `https://lol.secure.dyn.riotcdn.net/channels/public/releases/`
  - `https://lol.secure.dyn.riotcdn.net/channels/public/bundles/`
  - `https://lol.dyn.riotcdn.net/channels/public/bundles/`
- 仅放行同源时，本地目录模式仍应能正常初始化 WAD/Zstd 解压器并完成读取。

**发布前核对重点**：

- **本机目录**：选择真实安装根目录，核对配音识别、英雄/地图列表加载、事件检索、流式试听及导出落盘。
- **Riot CDN**：在无目录授权的会话中核对双清单（GAME + LCU）与单 GAME 检测、配音切换、资料语言切换、按需分片（`206`）读取、刷新复用及异常回退（角色不符、版本不匹配、显式 LCU 失败不静默降级）。
- **下载与反馈**：核对原件、WAV 与 ZIP 导出（含进度回调、部分成功时的 ZIP 与失败报告、全败不产出空包）。
- **隔离与清理**：核对取消请求、切换来源、更换配音与关闭工作台后旧请求失效且 Worker 正确释放。

## 发布草稿

[.github/workflows/release.yml](.github/workflows/release.yml) 在推送 `main`、PR 和手动触发时执行构建校验。

推送与 `package.json` 版本一致的标签（如 `v0.0.1-pre.1`）后，工作流会自动校验标签、提交号与清单摘要，并创建 GitHub Release 草稿（含 `-` 后缀自动标记为预发布）：

- 构建时从公开发行（含预发布）中按文件名与 SHA-256 查找 `lau-resources-v1.json`，取得原件后校验内容并附入草稿。下载内容与声明不符会中止构建。
- 首次发布、资源修订变化或查询失败时，标签仍可制包。维护者须在公开草稿前补齐并核对资源，不可缺件公开。已有草稿的资源仍须匹配清单摘要。
- 重跑工作流时会逐字节比对已有同名附件，仅补传缺失文件。

## 主分支候选与测试站通知

本仓每次推送到 `main`，`web-release` 都按推送的完整提交构建。使用与标签相同的[公开资源查找逻辑](tools/release-resources.mjs)，必须取得配套原件并通过打包、摘要与实际握手校验，才能上传后端 ZIP、清单和资源三件套。缺件或查询失败时，先核对公开附件及 [tools/resources.json](tools/resources.json)，修复后再重跑构建。未提交的工作树试包不能交接。

[通知工作流](.github/workflows/notify-workbench.yml) 等待该推送构建成功结束，再[核对运行和产物](tools/preview-candidate.mjs)。仅接受该次运行唯一且未过期的 `web-release`，核对来源提交、文件名、大小与摘要后向 `Virace/lol-audio-unpack-workbench` 的 `site-preview.yml@main` 发送 `workflow_dispatch`。三个字符串输入为完整提交 `web_sha`、运行 ID `web_run_id` 和产物 ID `web_artifact_id`。PR、手动构建、标签和公开发行（含预发布）均不触发通知。

**接通顺序** 先确认工作台能接收测试入口并拒绝旧同步请求，核对仍在排队的旧任务。通知使用本仓 GitHub Actions 的 `preview` 环境（仅允许 `main`），与主站授权分开配置。

- 变量 `WORKBENCH_APP_CLIENT_ID`
- 密钥 `WORKBENCH_APP_PRIVATE_KEY`（完整 PEM）

对应 GitHub App 仅需安装到 `Virace/lol-audio-unpack-workbench` 并授予 `Actions: write` 权限，本仓不保存任何 Cloudflare 凭据。

**通知失败** 检查工作台入口和测试环境授权。获准后重跑对应的 `notify-workbench`，复用原构建和产物。若来源已重跑或产物已过期，旧通知会失败，需使用新构建对应的通知。受理只说明工作台已收到请求，装配与切站结果由工作台核对。主站另行选择已验证的组合。
