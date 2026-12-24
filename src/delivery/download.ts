import type {
  DeliveryFailure,
  DeliveryPreview,
  DirectPreview,
  Filename,
  Language,
  Position,
  Resources,
  SampleFormat,
} from '../../contract/v1';
import type { Catalog } from '../game/catalog';
import type { Check } from '../game/archives';
import type { Listing } from '../game/listing';
import type { Selection } from '../game/selection';
import { beginReads } from '../reads';
import type { Feedback } from './feedback';
import { problem, summary, type Step } from './report';
import { exclusive } from '../game/sharing';
import { filenames } from './names';
import { archive, pathOf, reportName } from './archive';

export const samples: SampleFormat[] = ['pcm16', 'pcm24', 'pcm32', 'float', 'auto'];
export type Options = DirectPreview & { prefix_lobby?: boolean };
export class InvalidDownload extends Error {}

export function invalid(input: Options) {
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
    [input.zip, input.organized, input.group_event, input.group_type, input.unique_only, input.allowPartial].some(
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

type Choice = { item: Position; index: number };
type Clip = ReturnType<Listing['locate']>;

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
  language: Language;
  session: Selection;
  active: (item: Position) => Listing | undefined;
  check: Check;
};
type Preview = DeliveryPreview & { content?: Blob; report?: string };

function groups({ client, session }: Job, input: Options) {
  const batches = new Map<string, Choice[]>(),
    seen = new Set<string>();
  for (const [index, item] of input.items.entries()) {
    // 跨来源、过期或未签发的范围不能作为局部错误绕过。先核实整份选择，再访问任何原件。
    session.validate(client, item);
    const key = JSON.stringify([input.allowPartial ? null : item.stamp, item.id, item.source]);
    if (seen.has(key)) continue;
    seen.add(key);
    const batch = batches.get(item.stamp) ?? [];
    batch.push({ item, index });
    batches.set(item.stamp, batch);
  }
  if (input.allowPartial && seen.size > 500) throw new InvalidDownload('一次最多选择 500 个位置。');
  return { batches, total: seen.size };
}

/** 预览与提交共用路径规划。一次调用只持有当前目录，成功成品才进入封包队列。 */
class Preparation {
  private used = new Set<string>();
  private files: Filename[] = [];
  private contents: Blob[] = [];
  private verify = new Map<string, () => Promise<void>>();
  private failures: DeliveryFailure[] = [];
  private skipped = 0;

  constructor(
    private job: Job,
    private input: Options,
    private feedback: Feedback,
    private submit: boolean,
  ) {}

  private fail(choice: Choice, step: Step, error: unknown, files?: Filename[]) {
    const { client, language, check } = this.job;
    check();
    if (
      !this.input.allowPartial ||
      (error instanceof Error &&
        (error.name === 'AbortError' || ('error_code' in error && error.error_code === 'expired')))
    )
      throw error;
    this.failures.push(
      ...problem(client.source, language, choice.item, choice.index, step, error, this.input.format, files),
    );
  }

  private async output(choice: Choice, clip: Clip, listing: Listing) {
    const { client, bundle, check } = this.job;
    const { track } = clip;
    const { item } = choice;
    const input = this.input;
    let paths: Filename[];
    try {
      const names = await filenames(
        client,
        bundle,
        input,
        item,
        track,
        listing.events(item),
        listing.directory.events,
      );
      check();
      if (!names.length) throw new Error('没有可用的导出路径。');
      paths = names.map((name) => reserve(name, this.used));
    } catch (error) {
      return this.fail(choice, 'naming', error);
    }
    if (track.fragment && input.format !== 'wem') {
      this.fail(
        choice,
        'fragment',
        new InvalidDownload('预加载片段只能下载原件。'),
        paths.filter((f) => f.suffix === '.wav'),
      );
      paths = paths.filter((f) => f.suffix !== '.wav');
      if (!paths.length) return;
    }
    if (!this.verify.has(track.source)) {
      try {
        await clip.verifySource();
        check();
        this.verify.set(track.source, clip.verifySource);
      } catch (error) {
        return this.fail(choice, 'verifying', error, paths);
      }
    }
    if (!this.submit) {
      this.files.push(...paths);
      return;
    }
    let data: Uint8Array<ArrayBuffer>;
    try {
      data = await clip.read(check.signal);
      check();
    } catch (error) {
      return this.fail(choice, 'reading', error, paths);
    }
    let original: Blob | undefined;
    if (input.format !== 'wav') {
      try {
        original = new Blob([data]);
      } catch (error) {
        this.fail(
          choice,
          'original',
          error,
          paths.filter((f) => f.suffix !== '.wav'),
        );
      }
    }
    let wav: Blob | undefined;
    if (input.format !== 'wem' && !track.fragment) {
      try {
        wav = await (await import('../audio/decode')).wav(data, clip.filename, input.sample_format);
      } catch (error) {
        this.fail(
          choice,
          'converting',
          error,
          paths.filter((f) => f.suffix === '.wav'),
        );
      }
    }
    check();
    for (const path of paths) {
      const content = path.suffix === '.wav' ? wav : original;
      if (content) {
        this.files.push(path);
        this.contents.push(content);
      }
    }
  }

  private async process(batch: Choice[], listing: Listing) {
    const { client, check } = this.job;
    const entries = batch.map((choice) => {
      check();
      try {
        const clip = listing.locate({ ...choice.item, stamp: listing.directory.stamp });
        return { choice, clip };
      } catch (error) {
        this.fail(choice, error instanceof Error && 'readCode' in error ? 'preparing' : 'locating', error);
        return { choice };
      }
    });
    const tracks = entries.flatMap((e) => (e.clip ? [e.clip.track] : []));
    let keep;
    if (this.input.unique_only && tracks.length) {
      try {
        keep = await exclusive(client, batch[0].item.scope, tracks, check);
      } catch (error) {
        for (const entry of entries) {
          if (entry.clip) this.fail(entry.choice, 'filtering', error);
          await this.feedback.advance('failed');
        }
        return;
      }
    }
    for (const { choice, clip } of entries) {
      check();
      if (!clip) {
        await this.feedback.advance('failed');
      } else if (keep && !keep.has(clip.track)) {
        this.skipped++;
        await this.feedback.advance('skipped');
      } else {
        const before = this.failures.length;
        await this.output(choice, clip, listing);
        await this.feedback.advance(before === this.failures.length ? 'ok' : 'failed');
      }
    }
  }

  async run(): Promise<Preview> {
    const { client, session, active, check } = this.job;
    const { batches, total } = groups(this.job, this.input);
    this.feedback.start(!this.submit ? 'planning' : this.input.format === 'wem' ? 'reading' : 'converting', total);
    for (const batch of batches.values()) {
      const first = batch[0].item;
      let opened = false;
      try {
        await session.use(
          client,
          first,
          check,
          (listing) => {
            opened = true;
            return this.process(batch, listing);
          },
          this.submit ? undefined : active(first),
          this.input.allowPartial,
        );
      } catch (error) {
        // 仅在目录尚未交给逐项处理时把错误归入该组，已处理的输出不能重记或重写。
        if (opened) throw error;
        for (const choice of batch) {
          this.fail(choice, 'preparing', error);
          await this.feedback.advance('failed');
        }
      }
    }
    this.feedback.flush();
    check();
    const { files, contents, failures, skipped } = this;
    const plan: Preview = { files, skipped };
    if (this.input.allowPartial && failures.length) plan.failures = failures;
    if (!files.length) return plan;
    if (failures.length || this.input.zip || files.length > 1 || files[0].folder)
      plan.archive = 'LAU-' + client.source.locale + '.zip';
    if (!this.submit) return plan;
    let report;
    if (failures.length) {
      plan.report = reportName(files);
      report = {
        name: plan.report,
        content: new Blob([JSON.stringify(summary(files.length, failures, skipped), null, 2)], {
          type: 'application/json',
        }),
      };
    }
    if (plan.archive) plan.content = await archive(files, contents, check, this.feedback, report);
    else {
      this.feedback.start('finalizing', files.length);
      plan.content = contents[0];
    }
    // 整体收尾时若原件被替换或撤权，已生成的归档不再可信。
    for (const verifySource of this.verify.values()) {
      check();
      await verifySource();
    }
    check();
    this.feedback.finalized();
    return plan;
  }
}

export async function prepare(job: Job, input: Options, feedback: Feedback, submit = false) {
  const prefix_lobby =
    input.prefix_lobby ?? new Set(input.items.map((item) => item.scope.champion).filter(Boolean)).size > 1;
  const finish = beginReads(job.check.signal, feedback.retry);
  try {
    return await new Preparation(job, { ...input, prefix_lobby }, feedback, submit).run();
  } finally {
    finish();
  }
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
