# LAU Web · 工作台 WASM 后端

本仓提供浏览器内运行的 `createBackend(resources)`。用户在统一工作台选择本地英雄联盟客户端，按英雄、皮肤、地图或装备查声音，试听并下载所选原件、WAV 或多文件 ZIP。目录只读，游戏文件留在浏览器，运行时无需安装 LAU 或启动本机服务。

## 一套工作台，两个后端

| 仓库 | 维护范围 |
| --- | --- |
| [lol-audio-unpack-workbench](../lol-audio-unpack-workbench/README.md) | 统一前端和 [v1 业务契约](../lol-audio-unpack-workbench/contract/v1/README.md)。负责界面、搜索筛选、选中状态、播放器控件和导出交互 |
| [lol-audio-unpack-web](src/index.ts) | 本仓。把浏览器授权的目录映射为工作台来源，提供媒体目录、事件关联、试听会话和下载 |
| [lol-audio-unpack](../../Python/lol-audio-unpack/README.md) | LAU 本体、Python 本机后端、业务资源、媒体库及任务。完整版随包带工作台 |

这三个项目和下列四个上游均由同一维护者维护。每个上游在同一个源码仓维护 Python 与 Web 两套绑定，分别交付 Python 包和 npm 包。修复按职责放回对应仓，按影响范围协调发版。仓间链接供维护者定位，构建只使用本仓文件和锁定依赖。

| 上游仓 | npm 包 | 本仓用法 |
| --- | --- | --- |
| [league-tools](../../Python/league-tools/web/README.md) | [league-tools-web](https://www.npmjs.com/package/league-tools-web) 3.0.0 | 共享一个 Wasm 实例，读取 WAD、BIN、BNK、WPK，求解 Wwise 播放关系并核对预加载片段。宿主提供区间读取和 gzip、Zstd 解压 |
| [lol-event-semantics](../../Python/lol-event-semantics/core/README.md) | [lol-audio-event-semantics-web](https://www.npmjs.com/package/lol-audio-event-semantics-web) 0.1.0 | 首次请求事件时加载随包 WASM。基础内核 0.1.0、协议 1，离线分类并解析关联对象候选 |
| [pyvgmstream](../../Python/pyvgmstream/web/README.md) | [vgmstream-lite](https://www.npmjs.com/package/vgmstream-lite) 0.1.1 | 按需加载。试听在 Worker 分块解码，WAV 从所选原件重新生成 |
| [RiotManifest，本地目录 PyManifest](../../Python/PyManifest/docs/web.md) | [riotmanifest](https://www.npmjs.com/package/riotmanifest) | 按 RMAN 清单定位文件和读取区间。当前只读本地安装目录，未引入此依赖或远端下载 |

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
| 事件或媒体 API | 工作台能用返回的范围、凭据和来源找到正确位置。用同号多来源样本核对所选原件，防止条数相同却选错文件 |
| 试听或导出 | 试听核对播放进度和结束状态。导出从未试听的选择开始，核对成品内容和路径，ZIP 要解包检查。分别说明设备出声和写盘的实测范围 |

## 接入工作台

沿用 API 1.0 和资源格式 1。多文件预览、站点偏好和位置收藏要求包含 `ade20cc` 的[工作台源码](../lol-audio-unpack-workbench/README.md)或对应的新发行包。已发布的 v1.0.0 不含这些入口。本仓的[六份类型快照](contract/v1/index.ts)仅参与类型检查，尚未引入可选的 Riot CDN 接口。升级时按工作台发行清单核对同一份 `-contract.zip` 和文件摘要，同步 `contract/v1/` 下的 `index.ts`、`operations.ts`、`playback.ts` 和三份 `wire-*.ts`。使用 [LAU 资源生成器](../../Python/lol-audio-unpack/lol_audio_unpack/web/resources.py) 的完整输出，保留原修订。需要生成时在 **LAU 主仓** 运行，输出文件须尚不存在。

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

每次挂载使用独立实例。启动握手只返回身份、能力和资料。上例由后端在点击时打开只读目录选择器。使用支持[目录授权与恢复](../lol-audio-unpack-workbench/contract/v1/README.md#权限与恢复)的工作台时，同源宿主可给 `mountWorkbench` 传第三个参数 `{ directoryHandles: true }`。此时点选、拖放和恢复都由工作台通过 `drop` 传入只读句柄。恢复时由工作台先查询权限，需要重新授权时等待用户点击。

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
- [试听](src/audio/preview.ts)支持波形、跳播、调速和 A/B 区间循环。可在“设置 → 播放器”开启区间控件。浏览器需支持 WebAssembly 异常处理。保存无需先试听，播放进度、音量和区间不裁剪或改变文件。
- 切换对象后仍能从“仅看已选”复核同一会话的选择。[位置凭据](src/game/selection.ts)绑定当前来源、配音和查询范围。重新打开目录、换配音或关闭后失效。勾选不写入站点存储。
- [直接下载](src/delivery/download.ts)支持 `wem`（按原容器保留 WEM 或大厅 Ogg）、`wav` 和 `both`。WAV 忽略循环，可选 PCM16、PCM24、PCM32、Float32 和自动。片段只允许下载原件。单次读取和解压上限为 256 MiB，单件 WAV 的 PCM 上限为 512 MiB。
- 单条可用台词命名，游戏专名和动作标签可分别选语言。分目录时可按类型或事件分组。多文件或含目录时自动打包，单文件也可选 ZIP。`previewDelivery` 和 `deliver` 共用[路径规则](src/delivery/names.ts)和独有筛选。已核实的共用位置才会被排除。ZIP 使用 `fflate@0.8.4` 逐项存储，浏览器仍需容纳整个包。`download_started` 只表示发起一次下载，实际保存位置和结果请在浏览器中确认。
- 当前要求浏览器支持目录句柄。工作台在本站保存语言、布局、播放及导出偏好。心形按钮只收藏位置线索，重新授权后需按版本、配音、对象和来源匹配。清除站点数据会移除这些记录。直接写目录、自动入库、外部清单和批量任务尚未接入。
- 可用国服 `16.24.8476386` 亚索原皮检索“大招”，核对施放语音的三个位置和 `1578307795` 的 16,074 字节原件。地图 11 的 `1033476362` 有两个 WPK 正文和两个 BNK 片段。升级语义包时按[真实事件对照](docs/event-semantics.md#升级时如何验证)核对，历史实验见[接手入口](AGENTS.md)。
