import { rangeSource, type RangeSource } from 'league-tools-web';

const needed =
  /^(?:Game\/(?:code|content)-metadata\.json|Game\/DATA\/FINAL\/(?:Champions|Maps\/Shipping)\/[^/]+\.wad\.client|(?:LeagueClient\/)?Plugins\/rcp-be-lol-game-data\/[^/]+-assets[^/]*\.wad)$/i;
const wrongFolder = '请选择包含 Game/DATA/FINAL 的客户端根目录。';

export const champs = 'Game/DATA/FINAL/Champions';
export const maps = 'Game/DATA/FINAL/Maps/Shipping';
export const plugin = 'Plugins/rcp-be-lol-game-data';
const assetFolders = [plugin, 'LeagueClient/' + plugin];

async function folder(root: FileSystemDirectoryHandle, path: string) {
  let current = root;
  try {
    for (const name of path.split('/')) current = await current.getDirectoryHandle(name);
    return current;
  } catch (e) {
    if (e && typeof e === 'object' && 'name' in e && e.name === 'NotFoundError') return null;
    throw e;
  }
}

export type Span = { offset: bigint; length: bigint };
export type ChunkCost = { request: number; id: bigint; size: number; bundle: bigint; offset: bigint };

export type GameSource = Pick<RangeSource, 'size'> & {
  readAt(offset: bigint, length: number, signal?: AbortSignal): Promise<Uint8Array> | Uint8Array;
  plan?(ranges: Span[], signal: AbortSignal): Promise<ChunkCost[]>;
  prefetch?(ranges: Span[], signal: AbortSignal): Promise<void>;
};

/** 目录和清单共用逻辑路径与配音判定，实际读取始终回到当前来源。 */
export abstract class GameFiles<T = unknown> {
  private items = new Map<string, { path: string; file: T }>();
  rootName = '';
  assets = '';
  readonly remote: boolean = false;

  abstract open(path: string): Promise<{ path: string; file: GameSource }>;
  abstract versions(): Promise<Record<string, string>>;
  mapWadBytes?(base: string, voice: string): number | undefined;

  protected register(path: string, file: T) {
    const key = path.toLowerCase();
    if (this.items.has(key)) throw new Error('同名来源不唯一 · ' + path);
    this.items.set(key, { path, file });
  }

  protected lookup(path: string) {
    const item = this.items.get(path.toLowerCase());
    if (!item) throw new Error('找不到文件 · ' + path);
    return item;
  }

  locales() {
    const installed = new Set<string>();
    for (const dir of [champs, maps]) {
      for (const name of this.list(dir)) {
        const match = /^([^.]+)\.([a-z]{2}_[A-Z]{2})\.wad\.client$/.exec(name);
        if (!match || !(dir === maps ? /^(Common|Map\d+)$/i : /^[a-z0-9]+$/i).test(match[1])) continue;
        if (this.has(dir + '/' + match[1] + '.wad.client')) installed.add(match[2]);
      }
    }
    if (!installed.size) throw new Error('没有找到与基础包配套的英雄或地图语言包。请检查客户端是否完整。');
    return [...installed].sort();
  }

  list(dir: string) {
    const prefix = dir.toLowerCase() + '/';
    return [...this.items.values()]
      .filter((item) => item.path.toLowerCase().startsWith(prefix))
      .map((item) => item.path.slice(prefix.length))
      .filter((name) => !name.includes('/'))
      .sort();
  }

  has(path: string) {
    return this.items.has(path.toLowerCase());
  }
}

export class Files extends GameFiles<FileSystemFileHandle> {
  private stamps = new Map<FileSystemFileHandle, [number, number]>();

  async scan(source: FileSystemDirectoryHandle) {
    this.rootName = source.name;
    // 只枚举几个相关目录。打开页面时不扫描其它文件，也不获取游戏目录的写权限。
    await Promise.all(
      ['Game', champs, maps, ...assetFolders].map(async (path) => {
        const dir = await folder(source, path);
        if (!dir) return;
        for await (const entry of dir.values()) {
          const name = path + '/' + entry.name;
          if (entry.kind === 'file' && needed.test(name)) this.register(name, entry);
        }
      }),
    );
    if (!this.list(champs).length && !this.list(maps).length)
      throw new Error('未找到英雄或地图资源。' + wrongFolder);
    const found = assetFolders.filter((path) => this.list(path).length);
    if (found.length > 1) throw new Error('存在多个 rcp-be-lol-game-data 资料目录，请核对安装目录。');
    this.assets = found[0] ?? '';
  }

  private async current(file: FileSystemFileHandle) {
    const current = await file.getFile();
    const stamp = this.stamps.get(file);
    if (stamp && (stamp[0] !== current.size || stamp[1] !== current.lastModified)) {
      throw new Error('游戏文件已变化，请重新选择游戏目录 · ' + file.name);
    }
    this.stamps.set(file, [current.size, current.lastModified]);
    return current;
  }

  async open(path: string) {
    const item = this.lookup(path);
    return { file: rangeSource(await this.current(item.file)), path: item.path };
  }

  // 准备期间目录可能被撤权或更新。只重新核实已用的只读句柄，不申请权限。
  async verify(signal: AbortSignal) {
    if (!this.stamps.size) {
      const dir = this.list(champs).length ? champs : maps;
      await this.open(dir + '/' + this.list(dir)[0]);
    }
    for (const file of this.stamps.keys()) {
      signal.throwIfAborted();
      await this.current(file);
    }
    signal.throwIfAborted();
  }

  async versions() {
    const versions: Record<string, string> = {};
    for (const kind of ['code', 'content']) {
      const path = 'Game/' + kind + '-metadata.json';
      if (!this.has(path)) continue;
      const file = await this.current(this.lookup(path).file);
      if (file.size > 65536) throw new Error('版本文件过大 · ' + path);
      const row = JSON.parse(await file.text());
      if (typeof row.version !== 'string') throw new Error('无效的版本标识 · ' + path);
      versions[kind] = row.version;
    }
    return versions;
  }
}
