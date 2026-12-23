import type {
  DeliveryPreview,
  DirectPreview,
  Filename,
  Position,
  Resources,
  SampleFormat,
} from '../../contract/v1';
import type { Catalog } from '../game/catalog';
import type { Check } from '../game/archives';
import type { Listing } from '../game/listing';
import type { Selection } from '../game/selection';
import { exclusive } from '../game/sharing';
import { filenames } from './names';
import { archive, pathOf } from './archive';

export const samples: SampleFormat[] = ['pcm16', 'pcm24', 'pcm32', 'float', 'auto'];
export type Options = DirectPreview & { prefix_lobby?: boolean };
export class InvalidDownload extends Error {}

export function invalid(input: DirectPreview) {
  if (
    input.target !== 'download' ||
    !['wem', 'wav', 'both'].includes(input.format) ||
    (input.sample_format !== undefined && !samples.includes(input.sample_format))
  )
    return { status: 'unsupported' } as const;
  if (
    (input.name_language !== undefined && !['zh', 'en', 'audio'].includes(input.name_language)) ||
    !['zh', 'en'].includes(input.naming_language)
  )
    return { status: 'invalid', error_code: 'export_name_language_invalid' } as const;
  if (
    !Array.isArray(input.items) ||
    !input.items.length ||
    [input.zip, input.organized, input.group_event, input.group_type, input.unique_only].some(
      (v) => v !== undefined && typeof v !== 'boolean',
    )
  )
    return { status: 'invalid', error: '请核对所选声音和导出选项。' } as const;
  if (input.filename !== undefined) {
    if (input.items.length !== 1) return { status: 'invalid', error_code: 'filename_multiple_targets' } as const;
    if (
      typeof input.filename !== 'string' ||
      /[\\/\0]/.test(input.filename) ||
      /^\.\.?$/.test(input.filename.trim())
    )
      return { status: 'invalid', error_code: 'export_filename_invalid' } as const;
  }
}

function groups(client: Catalog, session: Selection, items: Position[]) {
  const result = new Map<string, Map<string, Position>>();
  for (const item of items) {
    session.validate(client, item);
    const group = result.get(item.stamp) ?? new Map<string, Position>();
    const key = JSON.stringify([item.id, item.source]);
    if (!group.has(key)) group.set(key, item);
    result.set(item.stamp, group);
  }
  return [...result.values()].map((g) => [...g.values()]);
}

function reserve(file: Filename, used: Set<string>): Filename {
  const result = { ...file };
  for (let i = 2; ; i++) {
    const path = pathOf(result).normalize('NFC').toLowerCase();
    if (!used.has(path)) {
      used.add(path);
      return result;
    }
    result.stem = file.stem + ' (' + i + ')';
  }
}

type Job = {
  client: Catalog;
  bundle: Resources;
  session: Selection;
  active: (item: Position) => Listing | undefined;
  check: Check;
};
type Preview = DeliveryPreview & { content?: Blob };

/** 路径、筛选和冲突避让共用一个过程。只有提交时才读取交付原件并生成成品。 */
export async function prepare(job: Job, input: Options, submit = false): Promise<Preview> {
  const { client, bundle, session, active, check } = job;
  const { items } = input;
  const used = new Set<string>();
  const files: Filename[] = [];
  const contents: Blob[] = [];
  const verify = new Map<string, () => Promise<void>>();
  let skipped = 0;
  const prefix_lobby =
    input.prefix_lobby ?? new Set(items.map((item) => item.scope.champion).filter(Boolean)).size > 1;
  const options = { ...input, prefix_lobby };

  for (const batch of groups(client, session, items)) {
    const first = batch[0];
    await session.use(
      client,
      first,
      check,
      async (listing) => {
        const entries = batch.map((item) => ({
          item,
          clip: listing.locate({ ...item, stamp: listing.directory.stamp }),
        }));
        const keep = input.unique_only
          ? await exclusive(
              client,
              first.scope,
              entries.map((e) => e.clip.track),
              check,
            )
          : undefined;
        for (const { item, clip } of entries) {
          check();
          const { track } = clip;
          if (keep && !keep.has(track)) {
            skipped++;
            continue;
          }
          if (input.format !== 'wem' && track.fragment) throw new InvalidDownload('预加载片段只能下载原件。');
          if (!verify.has(track.source)) {
            await clip.verifySource();
            verify.set(track.source, clip.verifySource);
          }
          const names = await filenames(
            client,
            bundle,
            options,
            item,
            track,
            listing.events(item),
            listing.directory.events,
          );
          check();
          if (!names.length) throw new Error('没有可用的导出路径。');
          for (const file of names) files.push(reserve(file, used));
          if (!submit) continue;
          const data = await clip.read(check.signal);
          check();
          const original = input.format !== 'wav' ? new Blob([data]) : undefined;
          const wav =
            input.format !== 'wem'
              ? await (await import('../audio/decode')).wav(data, clip.filename, input.sample_format)
              : undefined;
          check();
          for (const file of names) contents.push(file.suffix === '.wav' ? wav! : original!);
        }
      },
      submit ? undefined : active(first),
    );
  }
  check();
  const plan: Preview = { files, skipped };
  if (!files.length) return plan;
  if (input.zip || files.length > 1 || files[0].folder) plan.archive = 'LAU-' + client.source.locale + '.zip';
  if (submit) {
    plan.content = plan.archive ? await archive(files, contents, check) : contents[0];
    // 跨对象处理时，第一项可能在最后一项转换期间已被替换或撤权。
    for (const verifySource of verify.values()) {
      check();
      await verifySource();
    }
    check();
  }
  return plan;
}

export function download(plan: Preview) {
  if (!plan.content) throw new Error('当前选择没有可导出的文件。');
  const link = document.createElement('a');
  link.download = plan.archive ?? pathOf(plan.files[0]);
  const url = (link.href = URL.createObjectURL(plan.content));
  try {
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}
