# 发行与交付说明

本文件面向维护者，记录本仓的打包产物、本地配对预览、发布草稿与跨仓同步工作台的流程。

## 本地打包

需要 Node.js 24 与本仓锁文件，无需安装 LAU、游戏客户端或相邻仓库。

~~~powershell
npm ci
$env:LAU_RESOURCES = 'lau-resources-v1.json 的绝对路径'
npm run package
~~~

[打包脚本](tools/package.mjs) 会完成类型检查、构建、ZIP 压缩与逐文件 SHA-256 校验。指定 `LAU_RESOURCES` 后，还会校验资源大小、摘要与修订号，并调用实际后端验证握手与能力声明；未指定时仅生成后端 ZIP 与清单（不产出资源文件）。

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

- 若近期公开发行中已有同 SHA-256 的 `lau-resources-v1.json`，工作流会自动复用并附入草稿。
- 首次发布或资源修订变化时，维护者需在公开草稿前手动上传已核验的 `lau-resources-v1.json`，不可缺件公开。
- 重跑工作流时会逐字节比对已有同名附件，仅补传缺失文件。

## 自动通知工作台

[.github/workflows/notify-workbench.yml](.github/workflows/notify-workbench.yml) 监听本仓的公开发行事件（含预发布），并向 `Virace/lol-audio-unpack-workbench` 的 `deploy-site.yml` 派发同步任务。

**环境配置**：在本仓 GitHub Actions 的 `production` 环境（建议仅允许 `main` 分支）中配置：

- 变量 `WORKBENCH_APP_CLIENT_ID`
- 密钥 `WORKBENCH_APP_PRIVATE_KEY`（完整 PEM）

对应 GitHub App 仅需安装到 `Virace/lol-audio-unpack-workbench` 并授予 `Actions: write` 权限，本仓不保存任何 Cloudflare 凭据。

**手动触发**：在 Actions 中选择 `main` 分支运行 `notify-workbench`：

- `verify`（默认）会派发工作台工作流，检查认证、部署状态和域名，不执行站点部署。触发仍需远端操作授权。
- `sync`：触发工作台重新选包并部署站点（用于补齐发行附件或通知失败后的补同步）。

上述流程仅更新在线站点，不触发本机版 LAU 发版。
