# 浏览器后端发行与工作台通知

## 打包

使用 Node.js 24 和本仓锁文件。在全新目录用 `npm ci` 安装。已有依赖的开发目录请沿用原安装方式。构建不访问 LAU、游戏目录或相邻源码。

~~~powershell
$env:LAU_RESOURCES = '完整资源 JSON 的绝对路径'
npm run package
~~~

[打包器](tools/package.mjs) 编译并回读 ZIP，核对逐文件摘要。给出 `LAU_RESOURCES` 后还检查整个 JSON 的字节数、SHA-256、内部修订和格式，调用实际后端握手。未提供时只生成后端 ZIP 和清单，不生成资源。更换资源修订时从 LAU 的已知提交按 [README](README.md#接入工作台) 重新导出，同步 [资源来源和摘要](tools/resources.json)。资源文件只随发行附件分发，不能把临时目录或词表提交到源码。最低工作台 1.1.0，后端 API 1.1，资源格式 1。工作台仍可按能力兼容 API 1.0 的目录来源。

同一次交付的三个文件位于 `release/`。

- `lol-audio-unpack-web-<版本>-backend.zip` 包含整个 `dist/`，保留入口、Worker、WASM 和许可。
- `lol-audio-unpack-web-<版本>-manifest.json` 记录仓库、提交、绑定版本、最低工作台、API、资源和 ZIP 摘要。提交为 null 仅用于本地预览。
- `lau-resources-v1.json` 为清单对应的 LAU 导出原件。文件摘要和 JSON 中的 revision 分别核对。

## 本地配对验收

按[工作台本地装配步骤](../lol-audio-unpack-workbench/RELEASING.md#本地装配)用两份清单生成站点。用实际应用站点 `_headers` 的本地服务打开，核对宿主页和工作台 iframe 响应的 `Content-Security-Policy`。普通静态服务可能忽略这个文件。

Riot CDN 要求[站点响应头](../lol-audio-unpack-workbench/site/_headers)的 `connect-src` 同时覆盖同源、`https://lol.secure.dyn.riotcdn.net/channels/public/releases/` 和 [README 列出的两个 Bundle 目录](README.md#riot-cdn)。核对宿主页和清单 Worker 实际获得的策略。只允许同源时仍能加载目录，但会阻止清单和分片。

用无目录授权的新会话从候选、ID 和文件检测 GAME。核对[样本和各阶段请求](docs/features.md#riot-cdn-联调)、非 GAME 与无效地址、失败后重试、换配音、切源与旧凭据。确认打开不重下清单，文件输入不上传，206 范围与内容正确，整包 200 被拒绝。验证浏览器能从同一来源检索、试听、下载和解包。更新后端随包候选时，以实际 RMAN 和元数据为准。

在浏览器选择真实客户端根目录，选定已安装的配音，等英雄或地图名单加载完成，再检索已知事件、试听和下载原件。启用目录记忆时刷新，核对配音和检索结果。记录浏览器报错，区分实际出声和静音播放、发起下载和写盘完成。

握手和配音列表都不需要解压 WAD。选配音后才会初始化解压器，需确认没有 CSP 拦截。升级 `zstddec` 时复核[内嵌 WASM 的加载方式](vite.config.ts)，站点只允许同源连接时也应能解压。

## 公开预览

[web-release](.github/workflows/release.yml) 对推送 main、PR 和手动运行执行构建。获准发布时推送与 package.json 相同版本的 v 标签，生成草稿。预发布使用形如 `v0.0.1-pre.1` 的标签。重跑会比对同名附件，只给草稿补缺。若近期公开发行中有同摘要 JSON，工作流自动复用。首次或资源变化时，将上面已核验的资源文件附到草稿再公开，不能缺件发布。公开前须完成[本地配对验收](#本地配对验收)。

## 通知工作台

在本仓 GitHub Actions 的 `production` 环境设置变量 `WORKBENCH_APP_CLIENT_ID` 和密钥 `WORKBENCH_APP_PRIVATE_KEY`（完整 PEM）。App 安装到 `Virace/lol-audio-unpack-workbench`，授予 Actions 写权限。建议环境仅允许 main。无需 Cloudflare 凭据。

[notify-workbench](.github/workflows/notify-workbench.yml) 接收公开发行事件，包括预发布，再调度本仓 main 签发仅限工作台仓库的短期令牌。工作台在自己的 main 重新解析已公开附件，见[网站交付规则](https://github.com/Virace/lol-audio-unpack-workbench/blob/main/RELEASING.md#在线工作台)。通知成功只代表调度已受理，还要核对下游运行结果。

手动运行时选 main。默认 `verify` 只请求下游读取部署状态和检查域名。`sync` 会让工作台选包并部署，可在补齐发行或通知失败后使用。两种操作都不触发本机 LAU 发版。
