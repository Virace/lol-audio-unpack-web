# LAU Web · 工作台 WASM 后端

[LoL Audio Unpack](https://github.com/Virace/lol-audio-unpack) 统一工作台的浏览器端 WASM 后端模块，对外导出 `createBackend(resources)`。

- **在线体验**：直接访问 [lauw.oogoo.top](https://lauw.oogoo.top/)（由 [lol-audio-unpack-workbench](https://github.com/Virace/lol-audio-unpack-workbench) 装配），无需安装客户端或启动本机服务。
- **离线完整版**：需要持久化媒体库、跨版本对比或后台批量任务，请使用 [本机版 LAU](https://github.com/Virace/lol-audio-unpack/releases)。

## 功能概览

- **两种音频来源**：支持直接读取本机英雄联盟安装目录（只读，游戏文件不上传），或通过 Riot CDN 按需读取指定版本清单（GAME 与可选 LCU），无需安装游戏。
- **浏览器内解析与检索**：在浏览器中直接解析 WAD、BIN、BNK、WPK 与事件语义，支持按英雄、皮肤、地图、装备、事件和媒体 ID 检索，支持多皮肤对比与独有音频筛选。
- **流式试听**：在 Worker 中分块解码，支持波形显示、跳播、倍速与 A/B 区间循环。
- **原件与转码下载**：支持直接下载原始 WEM / 大厅 Ogg、多种采样格式的 WAV（PCM16/24/32、Float32、自动），以及按对象、类型或事件分组的多文件 ZIP。

网页版与本机版的详细能力对比见 [功能对照表](docs/features.md)，事件分类机制见 [事件分类说明](docs/event-semantics.md)。

## 接入工作台

本仓当前实现工作台 **API 1.3**、资源格式 **1**，最低工作台版本为 **1.3.0**。后端通过 `riotCdn.versions` 提供[动态版本列表](#riot-cdn-版本列表)，不再内置候选。

以下示例假定宿主将本仓构建产物 `dist/` 部署在 `backend/`，工作台接入包放在 `workbench/`，并在同级提供配套资源 `lau-resources-v1.json`：

~~~js
import { mountWorkbench } from './workbench/dist/workbench.js';
import { createBackend } from './backend/backend.js';

const response = await fetch('./lau-resources-v1.json');
if (!response.ok) throw new Error('无法读取 LAU 工作台资源');
const backend = createBackend(await response.json());
const workbench = mountWorkbench(document.querySelector('#workbench'), backend);
await workbench.ready;
// 卸载或切换后端时调用 workbench.close()。
~~~

**部署要求**：

- 将整个 `dist/` 作为一个整体部署，保留 `backend.js`、`assets/`（Worker、动态模块与 WASM）和 `NOTICE.txt` 的相对路径。
- 通过同源 HTTPS 或 `localhost` 提供页面，容器需有明确高度，`.wasm` 文件响应类型须为 `application/wasm`。
- 若启用 Riot CDN 来源，宿主 `Content-Security-Policy` 需放行 Riot CDN 的清单与分片域名，详见 [发行说明](RELEASING.md#本地配对预览)。
- 配套资源 `lau-resources-v1.json` 随本仓 [Releases](https://github.com/Virace/lol-audio-unpack-web/releases) 提供；如需自行从 LAU 主仓导出，在主仓执行：

~~~powershell
uv run --locked python -B -m lol_audio_unpack.web.resources --output lau-resources-v1.json
~~~

### Riot CDN 版本列表

进入新增 CDN 清单表单时，工作台调用 `backend.manifestVersions(ctx)`。每次调用都会请求同源 `/audio-data/v1/versions.json`，该路径可由独立 Worker 提供。启动和握手不读版本表，选择版本后点击「检测可用性」才核实清单和配音。

版本表包含按主次号数值升序的 `live` 数组和同格式的单条 `pbe` 记录或 `null`。每行只含 `patch`（例如 `16.24`）、`gameId` 和 `lcuId`（两个不同的 16 位大写十六进制字符串）。正式服每个补丁只出现一次，双 ID 组合不能重复。菜单先列当前 PBE，再从新到旧列出正式服。

浏览器在 IndexedDB 中只保留最近一次通过校验的版本表及其 ETag。再次请求时带上已有的 ETag，服务返回 304 时直接复用。合法空表会替换旧表。无法持久化时，当前会话仍可复用刚获取的列表。

更新失败时只在控制台记录原因，沿用缓存中的正式服候选。没有可用候选时可手填 ID 或选择文件，重新进入新增表单即可重试。取消请求保留原有状态。

## 本地构建

需要 **Node.js 24**（见 `.node-version`），无需 Rust、Python 或本地游戏文件。

~~~powershell
npm ci
npm run build
~~~

- `npm run check` 先检查 TypeScript 类型，再运行 `npm test`。离线测试覆盖媒体查询、关联、位置读取、经典身份与范围、取消和缓存升级，无需游戏文件。
- 核对真实版本、逐件导出和分片成本时，按[实样回放说明](tests/replay/README.md)准备外部输入后运行 `npm run test:media`。
- `npm run build` 执行 `npm run check`、构建 `dist/` 并生成第三方许可声明 `dist/NOTICE.txt`。
- `npm run package`：生成可发布的后端 ZIP 与清单，详见 [发行说明](RELEASING.md)。

本地环境也可使用 `aube`（共用同一份 `package-lock.json`），同一目录请保持使用同一种包管理器。

## 相关项目与依赖

| 项目 | 说明 |
| --- | --- |
| [lol-audio-unpack-workbench](https://github.com/Virace/lol-audio-unpack-workbench) | 统一工作台前端、v1 业务契约与在线站点装配 |
| [lol-audio-unpack](https://github.com/Virace/lol-audio-unpack) | LAU 本体、本机后端、媒体库、批量任务与业务资源 |
| [league-tools-web](https://www.npmjs.com/package/league-tools-web) `3.0.1` | WAD、BIN、BNK、WPK 解析与 Wwise 播放关系求解 |
| [lol-audio-event-semantics-web](https://www.npmjs.com/package/lol-audio-event-semantics-web) `0.1.0` | 离线事件语义分类与关联对象解析 |
| [vgmstream-lite](https://www.npmjs.com/package/vgmstream-lite) `0.1.1` | 浏览器端音频流式解码与 WAV 生成 |
| [riotmanifest](https://www.npmjs.com/package/riotmanifest) `3.2.0` | Riot CDN 清单（RMAN）解析与分片按需读取 |

## 许可证

本项目采用 [AGPL-3.0-only](licenses/LAU-AGPL-3.0.txt) 许可。构建产物中的第三方依赖版本与许可全文随 `dist/NOTICE.txt` 一并分发。
