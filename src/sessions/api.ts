import type { DatabaseSync } from 'node:sqlite';
import { acquireLock, openIndex } from './index.js';
import { syncLocal } from './local.js';
import { syncDoubao } from './doubao.js';
import { AGENTS, failed, report, type Agent, type SyncOptions, type SyncReport } from './model.js';

export async function withIndex<T>(callback: (db: DatabaseSync) => T | Promise<T>, writable = false): Promise<T> {
  const db = openIndex(writable);
  try { return await callback(db); } finally { db.close(); }
}

export async function sync(options: SyncOptions & { agent?: Agent }): Promise<SyncReport[]> {
  return withIndex(async db => {
    const reports: SyncReport[] = [];
    for (const agent of options.agent ? [options.agent] : AGENTS) {
      if (options.signal?.aborted) break;
      const lock = acquireLock(agent);
      try {
        if (!lock) throw new Error('该来源已有同步进行中');
        reports.push(agent === 'doubao'
          ? await syncDoubao(db, options)
          : await syncLocal(db, agent, options));
      } catch (error) {
        const r = report(agent);
        failed(r, error instanceof Error ? error.message : '同步失败');
        reports.push(r);
      } finally {
        lock?.close();
      }
    }
    return reports;
  }, true);
}
