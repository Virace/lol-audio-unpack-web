import type { Position, TrackScope } from '../../contract/v1';
import { skinIds } from './banks';
import type { Catalog } from './catalog';
import type { Check } from './archives';
import { Listing } from './listing';

export function scopeKey(scope: TrackScope) {
  return JSON.stringify([scope.champion, scope.map, skinIds(scope.skin_ids), !!scope.lobby, scope.category]);
}

/** 只记已签发凭据对应的范围。离开对象即可释放 WAD、事件图和媒体，切源则撤销全部凭据。 */
export class Selection {
  private issued = new Map<string, string>();

  issue(scope: TrackScope, listing: Listing) {
    this.issued.set(listing.directory.stamp, scopeKey(scope));
  }

  clear() {
    this.issued.clear();
  }

  validate(client: Catalog, item: Position) {
    const target = client.target(item.scope);
    if (this.issued.get(item.stamp) !== scopeKey(item.scope))
      throw new Error('媒体目录与选择范围不符，请重新选择。');
    return target;
  }

  async use<T>(
    client: Catalog,
    item: Position,
    check: Check,
    run: (listing: Listing) => Promise<T>,
    active?: Listing,
    partial = false,
  ) {
    check();
    const target = this.validate(client, item);
    if (active?.directory.stamp === item.stamp && active.directory.events) return run(active);
    // 旧凭据验证通过后，仍须从同一来源重建声明、核实媒体号、物理位置和首选事件。
    const listing = await Listing.open(client, target, item.scope, check, partial ? 'partial' : 'joint');
    try {
      await listing.loadEvents(client, target, check.signal);
      check();
      return await run(listing);
    } finally {
      listing.close();
    }
  }
}
