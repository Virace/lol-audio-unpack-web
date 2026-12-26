import type { MediaArchive } from 'league-tools-web';
import type { RawTrack } from '../../contract/v1';
import { readInOrder, type Origin } from './archives';
import type { Banks } from './banks';
import { prefetchBudget, type WindowRange } from './windows';

export type Fragment = {
  track: RawTrack;
  candidates: Map<string, MediaArchive>;
  read: () => Promise<Uint8Array>;
};

// BNK 偏移相对 DATA，必须由绑定读取。限制同时保留的片段字节数，超大单项单独处理。
function* batches(items: Fragment[]) {
  let start = 0,
    bytes = 0;
  for (const [index, item] of items.entries()) {
    if (index > start && bytes + item.track.bytes > prefetchBudget) {
      yield items.slice(start, index);
      start = index;
      bytes = 0;
    }
    bytes += item.track.bytes;
  }
  yield items.slice(start);
}

export async function matchFragments(banks: Banks, items: Fragment[], packs: Map<MediaArchive, Origin>) {
  const { media } = banks.catalog.tools;
  for (const batch of batches(items)) {
    const samples = await readInOrder(true, batch, async ({ track, candidates, read }) => {
      banks.check();
      const bytes = await read();
      const info = media.inspectWem(bytes);
      const ranges: WindowRange[] = [];
      // 仅直存 WPK 可以使用文件内偏移。只预取声明长度吻合的前缀，不据此认定片段。
      if (track.id && info.status === 'short') {
        for (const archive of candidates.values()) {
          const hit = packs.get(archive);
          if (!hit || hit.entry.type !== 0) continue;
          for (const record of archive.findMedia(track.id)) {
            if (BigInt(record.length) !== info.declaredLength) continue;
            ranges.push({
              input: hit.file.input,
              offset: hit.entry.offset + BigInt(record.offset),
              length: BigInt(bytes.length),
            });
          }
        }
      }
      return { track, candidates, bytes, ranges };
    });
    // 每项只回写自身的片段标记，可按 WPK 物理位置分批，避免相邻前缀被拆散。
    for await (const group of banks.files.windows(
      samples,
      (item) => item.ranges,
      () => 0,
    )) {
      await readInOrder(true, group, async ({ track, candidates, bytes }) => {
        banks.check();
        const result = await media.matchWem(track.id, bytes, candidates);
        if (result.matches.length) track.fragment = true;
      });
    }
  }
}
