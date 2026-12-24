# LAU Web · 工作台 WASM 后端

本仓提供浏览器内运行的 `createBackend(resources)`。在统一工作台选择 [Riot CDN](#riot-cdn) 或本机英雄联盟客户端，按英雄、皮肤或地图查声音，试听并下载原件、WAV 或多文件 ZIP。使用 CDN 无需安装游戏或授权目录。本机目录只读，游戏文件和所选清单不会上传。两种来源都无需安装 LAU 或启动本机服务。

## 一套工作台，两个后端

| 仓库 | 维护范围 |
| --- | --- |
| [lol-audio-unpack-workbench](../lol-audio-unpack-workbench/README.md) | 统一前端和 [v1 业务契约](../lol-audio-unpack-workbench/contract/v1/README.md)。负责界面、搜索筛选、选中状态、播放器控件和导出交互 |
| [lol-audio-unpack-web](src/index.ts) | 本仓。把授权目录或 GAME 与可选 LCU 清单映射为工作台来源，提供游戏资料、媒体目录、事件关联、试听会话和下载 |
| [lol-audio-unpack](../../Python/lol-audio-unpack/README.md) | LAU 本体、Python 本机后端、业务资源、媒体库及任务。完整版随包带工作台 |

这三个项目和下列四个上游均由同一维护者维护。每个上游在同一个源码仓维护 Python 与 Web 两套绑定，分别交付 Python 包和 npm 包。修复按职责放回对应仓，按影响范围协调发版。仓间链接供维护者定位，构建只使用本仓文件和锁定依赖。

| 上游仓 | npm 包 | 本仓用法 |
| --- | --- | --- |
| [league-tools](../../Python/league-tools/web/README.md) | [league-tools-web](https://www.npmjs.com/package/league-tools-web) 3.0.0 | 共享一个 Wasm 实例，读取 WAD、BIN、BNK、WPK，求解 Wwise 播放关系并核对预加载片段。宿主提供区间读取和 gzip、Zstd 解压 |
| [lol-event-semantics](../../Python/lol-event-semantics/core/README.md) | [lol-audio-event-semantics-web](https://www.npmjs.com/package/lol-audio-event-semantics-web) 0.1.0 | 首次请求事件时加载随包 WASM。基础内核 0.1.0、协议 1，离线分类并解析关联对象候选 |
| [pyvgmstream](../../Python/pyvgmstream/web/README.md) | [vgmstream-lite](https://www.npmjs.com/package/vgmstream-lite) 0.1.1 | 按需加载。试听在 Worker 分块解码，WAV 从所选原件重新生成 |
| [RiotManifest，本地目录 PyManifest](../../Python/PyManifest/docs/web.md) | [riotmanifest](https://www.npmjs.com/package/riotmanifest) 3.1.0 | 检测时在 Worker 解析 RMAN，按 WAD 需要的区间合并读取、重试、解压和校验 Riot 分片 |

## 构建

在本仓根目录使用 Node.js 24，mise 可按 `.node-version` 选择版本。本地用 aube 2.13 按现有 `package-lock.json` 安装。构建脚本仍会调用 Node 自带的 npm 执行检查。无需 Rust、Python 或相邻源码。

~~~powershell
aube install --frozen-lockfile
aube run check
aube run build
~~~

使用 npm 的环境沿用 `npm ci`、`npm run check` 和 `npm run build`。两种方式共用同一份锁文件。

`check` 运行 TypeScript 检查，`build` 也会先检查。将整个 `dist/` 作为一个单元交给宿主，保留 `backend.js`、`assets/` 和 `NOTICE.txt` 的相对位置。`assets/` 内含 Worker、动态模块与 WASM。本仓没有 HTML 入口。发行时运行 `npm run package`，配套资源、发行附件和工作台通知见[交付说明](RELEASING.md)。在同一目录开发时沿用初次安装的包管理器，避免混用两种依赖布局。

## 功能验收

每次改动按受影响的功能选场景。先明确用户要完成的操作、可观察的结果和应保持不变的行为。预期取自已确认的需求、[工作台契约](../lol-audio-unpack-workbench/contract/v1/README.md)或[真实客户端对照](docs/features.md#真实客户端对照)。旧版有缺陷时用它复现问题，修复结果按独立预期判断。

1. 除本次要改变的条件外，保持客户端、配音、资源修订、输入和配置一致。能复用对照脚本时，用同一脚本跑旧版和最终构建，逐项解释差异。新功能没有旧结果时直接按预期验收。性能优化先核对结果，再比较同一操作的耗时和资源占用。
2. 从实际入口操作，直到下游用到改动并产生最终结果。API 变更用配套工作台核对，涉及兼容性时再走仍承诺支持的旧调用。按影响复核取消、重试、切源或刷新等分支。依赖浏览器权限、资源加载或 Worker 时，用[带站点响应头的配对页面](RELEASING.md#本地配对验收)验证。
3. 交付时说清测了哪个版本、输入和操作，预期是什么，改动前后实际得到什么，哪些环节仍未验证。复用已有脚本和实测记录时核对版本与环境。类型检查、打包和替身验证各自只覆盖实际执行的步骤。

| 改动 | 至少要观察到的结果 |
| --- | --- |
| 目录、配音或归档读取 | 从选择根目录走到选配音、加载名单、检索已知事件并读到对应原件。仅列出配音还没有触发首次解压 |
| Riot CDN | 从无目录授权的会话走完选版、检测、配音、检索、试听和保存。对照[同版原件和请求量](docs/features.md#riot-cdn-联调)，区分下载清单与读取分片，核对检测取消、切源失败、换配音和旧凭据 |
| 事件或媒体 API | 工作台能用返回的范围、凭据和来源找到正确位置。用同号多来源样本核对所选原件，防止条数相同却选错文件 |
| 试听或导出 | 试听核对播放进度和结束状态。导出从未试听的选择开始，核对成品内容和路径，ZIP 要解包检查。分别说明设备出声和写盘的实测范围 |

## 接入工作台

后端提供 API 1.3，资源格式 1，最低工作台 1.1.0。[来源准备和读取反馈](#来源准备和读取反馈)、[下载能力](#浏览器下载反馈)分别按握手协商。双清单需要支持 [`riotCdn.pairs`](../lol-audio-unpack-workbench/contract/v1/riot-cdn.md) 的工作台构建。只识别 `riotCdn.manifests` 的旧构建仍可使用 API 1.1 的单 GAME 输入。目录调用沿用 API 1.0。站点的跨域策略与配对检查见[发行说明](RELEASING.md#本地配对验收)。

本仓的[八份类型快照](contract/v1/index.ts)仅参与类型检查。升级时按工作台发行清单核对同一份 `-contract.zip` 和文件摘要，同步 `contract/v1/` 下的 `index.ts`、`operations.ts`、`playback.ts`、`delivery.ts`、[`reading.ts`](contract/v1/reading.ts) 和三份 `wire-*.ts`。使用 [LAU 资源生成器](../../Python/lol-audio-unpack/lol_audio_unpack/web/resources.py) 的完整输出，保留原修订。需要生成时在 **LAU 主仓** 运行，输出文件须尚不存在。

~~~powershell
uv run --locked python -B -m lol_audio_unpack.web.resources --output lau-resources-v1.json
~~~

以下示例假定宿主将本仓 `dist/` 放到 `backend/`，将工作台接入包解压到 `workbench/`，并在同级提供资源 JSON。用同源 HTTPS 或 localhost 打开宿主页面，WASM 类型为 `application/wasm`。容器需有明确高度。

~~~js
import { mountWorkbench } from './workbench/dist/workbench.js';
import { createBackend } from './backend/backend.js';

const response = await fetch('./lau-resources-v1.json');
if (!response.ok) throw new Error('无法读取 LAU 工作台资源');
const backend = createBackend(await response.json());
const workbench = mountWorkbench(document.querySelector('#workbench'), backend);
await workbench.ready;
// 宿主卸载或切换后端时调用 workbench.close()。
~~~

每次挂载使用独立实例。启动握手只返回身份、能力和资料，不申请目录权限或访问 Riot。

### 来源准备和读取反馈

按[工作台 v1 约定](../lol-audio-unpack-workbench/contract/v1/reading.md)检查 `capabilities.features`。旧调用仍可直接 `open(input, ctx)`，每次操作使用新的 `request_id`。

- 有 `prepareSource` 时，选好只读目录或检测完清单后，调用 [`prepareSource(input, ctx)`](src/sources.ts) 取得 `{ preparation, source }`。候选只提供名单与图标。用 `preparedPortrait({ preparation, champion }, ctx)` 逐张取图，地图传 `{ preparation, map, state }`。合法缺图返回空数据。读取失败、图片损坏和取消分别报告，损坏用 `image_invalid`。
- 提交时使用同一份来源和配音，调用 `open(input, { ...ctx, preparation })`。目录会重新核对已用文件的读权限、大小和修改时间。成功后一次切换来源、试听与媒体授权。提交前取消、失败或替换候选时，原工作台仍可用。提前进入后允许继续取候选图标，完成后调用 `discardPreparation({ preparation }, ctx)` 释放标识，可重复调用。准备标识空闲五分钟失效，释放或过期不关闭已提交来源。
- 有 `readProgress` 时，`ctx.onReadProgress` 回报等待、读取、处理、重试和缓存命中。序号按调用递增。`received_bytes` 只累加实际读取的响应正文，含重传。并行操作按 `execution_id` 和 `execution_bytes` 统计一次物理尝试，共享读者不重复加流量。终态以业务回执、异常或取消为准。下载流程仍独立使用 `onProgress`。
- `ctx.onReadTrace` 可接收每次尝试的角色、公开 Bundle 编号、闭区间、字节数、状态和结果。没有响应头时省略状态。取消区分调用者、来源变化与关闭。业务取消立即返回。Worker 已发出的诊断可能稍后送达，按原 `request_id` 和 `execution_id` 归并，不恢复进度或更改业务结果。后端不保留诊断历史，也不往回调写入私有地址、路径或原始异常。

### Riot CDN

在“Riot CDN”里选版本，点“检测可用性”，选配音，再确认进入。首次可用时优先简体中文。[随包候选](src/cdn/sessions.ts)按 16.24、10.11 的顺序各提供一组 GAME 和 LCU，旧版工作台可选对应的单 GAME。候选取自 [EUW1 Windows 清单快照](https://github.com/Morilli/riot-manifests/tree/6f3882ccb145a6ac5fafee2dd53d241276ff95e4/LoL/EUW1/windows)，由后端逐份核对，可能被上游下架。

支持[在线选版](../lol-audio-unpack-workbench/contract/v1/riot-cdn.md)的工作台在 `riotCdn.pairs` 非空时，从同源 `/audio-data/v1/versions.json` 读取游戏版本。首版随站附带固定表。后续更换供表方仍用同一路径和字段。工作台选好后只把两个 ID 交给后端检测。读表失败可重新展开，仍能用随包候选、手填或文件，当前来源不变。根目录 `/versions.json` 记录站点组成。

手动输入时 GAME 必填，LCU 可留空。两侧各选 16 位十六进制 ID 或非空的 `.manifest` 文件，每份上限 64 MiB，可以混用。保留 ID 的前导零。选文件能省去该侧清单下载，版本与资源分片仍需联网读取。

- **GAME** 提供游戏声音。CDN 从[固定的 18 个配音地区](src/cdn/reader-worker.ts)中列出当前清单有配套基础包和语言包的选项。`zh_TW`、`th_TH`、`vi_VN` 不单列为配音。选定后只列包齐全的对象。只提供 GAME 时保留英雄内部名、主包 BIN 能核实的皮肤序号、地图编号和原始事件，跳过大厅和依赖名单的关联。
- [历史配音](src/game/banks.ts)可能在 BIN 声明 `VO/en_US`，在实际 WAD 使用所选地区。仅当原路径不存在且地区路径唯一命中所选语言包时，按实际路径关联事件、媒体及导出。两种布局冲突时拒绝猜选。不同补丁的事件名和媒体 ID 可能不同，见[两版样本](docs/features.md#riot-cdn-联调)。
- **LCU** 提供名称、皮肤、技能、图像和大厅音频。打开时读取所需语言的资料包目录和名单，按当前 GAME 和配音重新筛选可用对象。选择英雄后复用目录，按需读取详情和图像。经典英雄与主款的关联需逐个核对英雄详情，目前仅本机目录提供。缺少相应地区的大厅语音时保留提示。
- [检测](src/cdn/reader-worker.ts)分别核对 RMAN 头、请求 ID、角色和内容。GAME 读取根目录 `content-metadata.json`，缺文件才查游戏程序版本。LCU 核对 `LeagueClient.exe` 和 `Plugins/rcp-be-lol-game-data`，读取客户端版本。两份清单的游戏主次版本须一致。指定 LCU 后若校验失败，需修正或主动留空再检测。
- [会话](src/cdn/sessions.ts)接受 `inspectManifest({ game, lcu }, ctx)`，两侧各传 `{ manifest_id }` 或 `{ file }`。只用 GAME 时直接传 `inspectManifest({ manifest_id }, ctx)` 或 `inspectManifest({ file }, ctx)`。两种模式都可在顶层指定 `bundle_url`。配对回执在 GAME 的完整版本、ID、配音和 `source_ref` 之外提供 `lcu` 的完整版本与 ID。`open({ kind: 'cdn', source_ref, locale }, ctx)` 成功后才切源。换配音沿用引用，重新取得 `source_stamp`。检测、取消或打开失败保留当前来源。工作台按站点记录成功打开的 ID 组合。
- 索引按角色、清单内容和 Bundle 目录隔离。同侧按 ID 合并下载，文件与在线清单核对字节摘要后才共享索引。每个角色最多保留两份索引，空闲引用过期时重新检测。更换任一侧会得到不同的组合引用。
- 同一清单组合内，最多保留三种资料语言的已核实名单和地图索引。英雄详情和原画共用同一资料语言的索引。独立音频核对按本次来源、配音和英雄共享，不随皮肤切换重算。只保留最近四位英雄的完整结果，进行中的任务独立管理。媒体位置仍逐一核对皮肤、范围和凭据。远端装备列表先查图标目录，工作台实际请求时再读取和验证 PNG。
- [网络读取](src/cdn/transport.ts)默认使用 `https://lol.secure.dyn.riotcdn.net/channels/public/`。自定义 Bundle 目录仅接受该地址下的 `bundles/` 或 `https://lol.dyn.riotcdn.net/channels/public/bundles/`，不带凭据、查询和片段，不跟随重定向。分片须返回 206，检查可见的范围头、长度和内容，拒绝整包 200。每份索引的分片缓存上限为 16 MiB，关闭挂载释放 Worker。
- [清单 GET](src/cdn/retry.ts) 由 Web 执行有限重试，物理 Bundle 区间只由 [RiotManifest](src/cdn/reader-worker.ts) 执行。每次读取含首次最多尝试 3 次，单次 25 秒，含退避总计 60 秒。网络中断、超时、短读、429 和 500/502/503/504 可重试，退避带抖动，并考虑可见的 `Retry-After`。404/410、错误范围、来源或内容校验失败直接停止。清单按可见长度或传输错误识别短读，已完整收到但无法解析的 RMAN 直接报错。共享读取只用一份预算，最后一个等待者退出时取消。已耗尽的分片只影响本次交付中依赖它的目标。

**刷新和存储。** 支持自动恢复的工作台在握手后按上次成功的默认地址、GAME 和可选 LCU ID、配音重新检测，再准备并提交。可以取消恢复。文件和自定义地址需再次确认。会话引用、准备标识和位置凭据只在当前挂载有效。

默认地址的纯 ID 输入可以使用本站 [IndexedDB 缓存](src/cdn/storage.ts)。相同清单和资料语言全部命中时，刷新核对版本和准备名单无需下载。首次使用新版会保留已有清单和图标，补齐缺少的版本、目录和资料。选择英雄后的详情、封面和声音仍按需读取，见[分阶段实测](docs/features.md#riot-cdn-联调)。

| 内容 | 复用条件 | 最多份数 | 总容量 |
| --- | --- | ---: | ---: |
| RMAN | 角色和清单 ID | 8 | 96 MiB |
| [已核实的版本原文](src/cdn/reader-worker.ts) | GAME 和 LCU 各按角色、清单 ID 和 RMAN 摘要 | 32 | 256 KiB |
| [LCU WAD 目录](src/cdn/assets.ts) | LCU 清单 ID、摘要和资源包路径 | 64 | 24 MiB |
| 英雄摘要、地图名称、地图模式 | LCU 清单 ID、摘要和资料语言，三份 JSON 分开保存 | 96 | 8 MiB |
| 图标 | LCU 清单 ID、摘要、对象和状态 | 800 | 24 MiB |

各类副本按可信地址和格式修订隔离，写入 14 天后过期。读取时核对长度和 SHA-256。每次重新检测仍解析 RMAN，核对角色、版本来源、配音和两侧主次版本。WAD 目录交给原绑定重新解析。更换单侧清单时，另一侧仍可复用。损坏或过期只补读对应项。存储被拒或容量不足时以 `storage: 'memory'` 提示。文件输入、混合输入和自定义地址不使用持久缓存。单英雄详情、Bundle 和游戏音频不写入该缓存，清除站点数据也会清除副本。

### 本机目录

目录来源需要浏览器支持目录句柄。上例由后端在点击时打开只读目录选择器。使用支持[目录授权与恢复](../lol-audio-unpack-workbench/contract/v1/README.md#权限与恢复)的工作台时，同源宿主可给 `mountWorkbench` 传第三个参数 `{ directoryHandles: true }`。此时点选、拖放和恢复都由工作台通过 `drop` 传入只读句柄。恢复时由工作台先查询权限，需要重新授权时等待用户点击。

请选择包含 `Game/DATA/FINAL` 的安装根目录。英雄目录 `Champions` 或地图目录 `Maps/Shipping` 至少有一组配套的基础包与语言包。多语言由工作台提示选择，具体对象缺少所选语言时提示切换。

名称来自安装根目录或 `LeagueClient` 下的 `Plugins/rcp-be-lol-game-data`。有对应资料时，工作台可切换随界面或随配音显示。缺少名单时只用英雄内部名和原皮、地图编号，保留能从声明确定的动作和原名。缺资料时无法核实的关联对象和大厅原件不显示。

## 当前能力与验证边界

[LAU 本机与 WASM 功能对照及开发顺序](docs/features.md)逐项列出可用范围和验证依据。可在国服亚索原皮搜“初遇 易”“击杀 永恩”，在阿卡丽 102 搜“初遇 伊芙琳65”。

- 在英雄的选肤窗口可同时勾选多款，筛选独立音频或展开重复款式。有关联的普通和经典英雄可以一起查看。[共用判定](src/game/sharing.ts)分别核实同款、与全部普通款的差异、事件声明及实际位置。展开单条声音的“查看来源”可核对[容器归属和声明皮肤](src/game/banks.ts)。经典大厅按选用、禁用和选人音效分别查找，保留实际资产编号。
- 在左侧“搜索目录”输入媒体 ID 可跨对象查全部皮肤和地图。来源不完整时单列未核实对象。“装备”按公共资源的 `ITEMS_Global` 列出[已匹配和编号线索](src/game/items.ts)，未识别项保留在全部事件里。[头像、地图图标、封面和原画](src/game/art.ts)按需读取本地资料，缺图仍能用文字选择。

### 调用与交付

- [媒体目录](src/game/listing.ts)按声明范围绑定位置。调用 `media` 时传 `with_events: true` 可同时取得事件。默认先返回媒体，随后用同一范围调用 `extensions.relations`，只合并 `stamp` 相同的结果。[事件分类与关联对象](docs/event-semantics.md)保留原始声明、控制动作和播放目标。TFT 沿用原 Web 标签，未加载详细语义增强。
- 多皮肤用 `skin_ids` 传序号。两种模式一起看时，先用 `extensions.skinFamily` 取得关联，再用 `extensions.familyMedia` 传两侧各自的序号数组。返回顺序为普通、经典，均带事件。共用分组 `audio_group` 只在这次联合查询内有效。试听和下载仍传所选一侧的范围、`stamp`、媒体 ID 和完整来源。
- `extensions.parameters` 按当前目录凭据探测 1 至 16 个位置，逐项返回时长、声道、采样率和解码器默认输出格式或错误。按需读取可见行的完整原件，不生成 WAV 或自动入库。资料语言和探测结果不改变下载文件名。
- [试听](src/audio/preview.ts)支持波形、跳播、调速和 A/B 区间循环。可在“设置 → 播放器”开启区间控件。浏览器需支持 WebAssembly 异常处理。若浏览器未允许起播，状态为 `blocked`。手动点播放可在同一会话沿用已读取的原件，不会自动重试。保存无需先试听，播放进度、音量和区间不裁剪或改变文件。
- 切换对象后仍能从“仅看已选”复核同一会话的选择。[位置凭据](src/game/selection.ts)绑定当前来源、配音和查询范围。重新打开目录、换配音或关闭后失效。勾选不写入站点存储。
- [直接下载](src/delivery/download.ts)支持 `wem`（按原容器保留 WEM 或大厅 Ogg）、`wav` 和 `both`。WAV 忽略循环，可选 PCM16、PCM24、PCM32、Float32 和自动。片段只允许下载原件。单次读取和解压上限为 256 MiB，单件 WAV 的 PCM 上限为 512 MiB。
- 单条可用台词命名，游戏专名和动作标签可分别选语言。分目录时可按类型或事件分组。多文件或含目录时自动打包，单文件也可选 ZIP。`previewDelivery` 和 `deliver` 共用[路径规则](src/delivery/names.ts)和独有筛选。已核实的共用位置才会被排除。ZIP 使用 `fflate@0.8.4` 逐项存储，浏览器仍需容纳整个包。
- 工作台按站点保存语言、布局、播放及导出偏好，清除站点数据会移除这些记录。新版工作台忽略旧的 `bookmarks` 声明。原件收藏、直接写目录、自动入库和批量任务仍由本机 LAU 提供。
- 可用国服 `16.24.8476386` 亚索原皮检索“大招”，核对施放语音的三个位置和 `1578307795` 的 16,074 字节原件。地图 11 的 `1033476362` 有两个 WPK 正文和两个 BNK 片段。升级语义包时按[真实事件对照](docs/event-semantics.md#升级时如何验证)核对，历史实验见[接手入口](AGENTS.md)。

### 浏览器下载反馈

[API 1.3 的下载约定](../lol-audio-unpack-workbench/contract/v1/delivery.md)在 `delivery.zip` 上独立协商两项能力。工作台继续向 [Backend](src/index.ts) 发送完整选择，预览不下载。提交时保留相同的选项，附唯一 `submission`，同号最多触发一次下载。

- `delivery.progress` 允许预览和提交分别在 `CallContext.onProgress` 接收快照。回调只属于这次调用，不放进业务参数。规划、读取或转码按位置计，封包和收尾按音频文件计。各阶段独立，`processed` 包含已处理的失败项。常规变化约每 200 ms 合并，阶段切换、重试和最终计数及时回报。重试的 `attempt` 含首次读取，不增加完成数。
- `delivery.partialZip` 允许两次调用都显式传 `allowPartial: true`，最多 500 个去重位置。缺少该请求时保持原有完整交付语义。预览 `files` 只列能规划的路径，`failures` 可列出问题。提交仍传原选择，最终明细覆盖预览。每条失败的 `index` 从 0 起指向原始 `items`，路径未知时按所选格式记录。页面和包内清单共用失败明细，`error_code` 供程序识别，`error` 跟随本次 `CallContext.language`，独立于配音与命名语言。
- `outcome` 为 `complete` 时不附清单。部分成功为 `partial`，自动下载一个 ZIP，包含成功音频和 `report` 指定的 JSON。双格式按目标分别核算，转换失败仍保留选中的原件，单选 WAV 不补原件。事件副本各算一个输出，`succeeded`、`failed` 均排除报告，`skipped` 按独有筛选排除的位置计算。
- 全败为 `failed`，无匹配为 `empty`，两者均返回 `status: 'failed'` 和 `count: 0`。取消、切源、无法归属的选择和归档收尾错误会中止操作，不交付空包或坏包。成功时 `status: 'download_started'` 与 `count: 1` 只表示发起一次下载。浏览器决定写盘结果。
