import fs from 'node:fs';
import * as store from '../store.js';

export function cmdInit(): void {
  const dir = store.memoriesDir('project');
  fs.mkdirSync(dir, { recursive: true });
  const branch = store.currentBranch();
  console.log(`已初始化项目记忆目录: ${dir}`);
  if (branch) console.log(`项目记忆按分支隔离，当前分支: ${branch}`);
  console.log('');
  console.log('下一步:');
  console.log('  flote add "一条项目记忆"        # 添加项目记忆');
  console.log('  flote add -g "一条全局记忆"     # 添加全局记忆');
  console.log('  flote setup claude|kimi|trae|codex|dsh   # 接入你的 AI Agent');
  console.log('  flote list                     # 查看全部记忆');
}
