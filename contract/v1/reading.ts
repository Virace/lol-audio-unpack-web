import type { Opened } from './index';

/** 单个业务请求的快照。累计正文流量包含重传，完成项数只计算校验成功的唯一工作。 */
export type ReadProgress = {
  request_id: string;
  sequence: number;
  phase: 'waiting' | 'reading' | 'processing' | 'retrying' | 'cached';
  received_bytes: number;
  total_bytes?: number;
  completed?: number;
  total?: number;
  role?: 'GAME' | 'LCU';
  attempt?: number;
  max_attempts?: number;
  cached?: boolean;
  storage?: 'memory' | 'persistent';
  /** 多个调用共享物理响应时，按该标识合并本次响应的累计字节。每次实际重试分配新标识。 */
  execution_id?: string;
  execution_bytes?: number;
};

/** 仅记录公开资源标识。区间两端均包含，未收到 HTTP 响应头时省略 status。 */
export type ReadTrace = {
  request_id: string;
  execution_id: string;
  role?: 'GAME' | 'LCU';
  bundle?: string;
  start?: number;
  end?: number;
  attempt: number;
  received_bytes: number;
  status?: number;
  outcome: 'started' | 'success' | 'cancelled' | 'retry' | 'failed' | 'cached';
  reason?: 'caller' | 'source' | 'closed' | 'timeout' | 'network' | 'http' | 'invalid' | 'storage';
};

export type PreparedSource = { preparation: string; source: Opened };
export type PreparedPortraitInput = { preparation: string } & (
  { champion: string } | { map: number; state?: 'default' | 'active' }
);
