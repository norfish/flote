import { sync } from './api.js';
import { acquireLock } from './index.js';
import { enabled, saveState, type LiveState, type Check } from './auto.js';
import { watchSources } from './watch.js';

async function main() {
  if (!enabled()) return;
  const lock = acquireLock('watch');
  if (!lock) return;
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const state: LiveState = { pid: process.pid, started: Date.now(), checks: {} };
  const control = setInterval(() => { if (!enabled()) stop(); }, 1000);
  try {
    saveState(state);
    await watchSources({
      signal,
      onMode(agent, mode) {
        state.modes ??= {};
        if (state.modes[agent] === mode) return;
        state.modes[agent] = mode;
        saveState(state);
      },
      async run(agent) {
        const check: Check = { started: Date.now() };
        state.checks[agent] = check;
        saveState(state);
        try {
          const [r] = await sync({ agent, automatic: true, signal });
          if (!r || signal.aborted) return;
          check.indexed = r.indexed;
          check.failed = r.failed;
          if (r.failed) {
            // 状态中不记录问答、标题、文件名、会话 ID 或 CLI 输出。
            check.error = r.errors[0] === '该来源已有同步进行中' ? r.errors[0] :
              agent === 'doubao' ? '请检查豆包登录状态和网络' : '请检查会话文件和 zstd';
          }
        } catch {
          check.failed = 1;
          check.error = '索引暂时不可用，下轮重试';
        } finally {
          check.finished = Date.now();
          saveState(state);
        }
      },
    });
  } finally {
    clearInterval(control);
    state.pid = null;
    saveState(state);
    lock.close();
  }
}

await main();
