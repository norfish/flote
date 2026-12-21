import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as store from '../src/store.js';

let tmpRoot: string;
let homeDir: string;
let projectDir: string;
let origCwd: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flote-test-'));
  homeDir = path.join(tmpRoot, 'home');
  projectDir = path.join(tmpRoot, 'project');
  fs.mkdirSync(projectDir, { recursive: true });
  process.env.FLOTE_HOME = homeDir;
  origCwd = process.cwd();
  process.chdir(projectDir);
});

afterEach(() => {
  process.chdir(origCwd);
  delete process.env.FLOTE_HOME;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('store', () => {
  it('add + list：frontmatter 往返一致', () => {
    const m = store.addMemory('project', '记住使用 pnpm 而不是 npm', ['pkg', 'tool']);
    const file = path.join(projectDir, '.flote', 'memories', `${m.id}.md`);
    expect(fs.existsSync(file)).toBe(true);
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).toContain(`id: ${m.id}`);
    expect(raw).toContain('记住使用 pnpm 而不是 npm');

    const [loaded] = store.listMemories('project');
    expect(loaded.id).toBe(m.id);
    expect(loaded.tags).toEqual(['pkg', 'tool']);
    expect(loaded.content).toBe('记住使用 pnpm 而不是 npm');
    expect(loaded.created).toBe(m.created);
    expect(loaded.updated).toBe(m.updated);
    expect(loaded.scope).toBe('project');
    // ISO 时间可解析
    expect(new Date(loaded.created).toISOString()).toBe(loaded.created);
  });

  it('id 为内容 slug + 4 位 hash，同 slug 不同内容生成不同 id', () => {
    const a = store.addMemory('project', 'hello world foo bar baz');
    expect(a.id).toMatch(/^hello-world-foo-bar-[0-9a-f]{4}$/);
    const b = store.addMemory('project', 'hello world foo bar qux');
    expect(b.id).not.toBe(a.id);
    expect(b.id).toMatch(/^hello-world-foo-bar-[0-9a-f]{4}$/);
  });

  it('项目/全局作用域隔离', () => {
    store.addMemory('project', '项目记忆');
    store.addMemory('global', '全局记忆');

    expect(store.listMemories('project').map((m) => m.content)).toEqual(['项目记忆']);
    expect(store.listMemories('global').map((m) => m.content)).toEqual(['全局记忆']);
    expect(store.listAllMemories()).toHaveLength(2);

    // 文件落在各自目录
    expect(fs.existsSync(path.join(homeDir, 'memories'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.flote', 'memories'))).toBe(true);
    expect(fs.readdirSync(path.join(homeDir, 'memories'))).toHaveLength(1);
    expect(fs.readdirSync(path.join(projectDir, '.flote', 'memories'))).toHaveLength(1);
  });

  it('search：内容和 tags 大小写不敏感子串匹配', () => {
    store.addMemory('project', 'Use TypeScript strict mode', ['Style']);
    store.addMemory('global', '喜欢深色主题', ['ui']);

    expect(store.searchMemories('typescript').map((m) => m.content)).toEqual([
      'Use TypeScript strict mode',
    ]);
    expect(store.searchMemories('STYLE')).toHaveLength(1);
    expect(store.searchMemories('深色')).toHaveLength(1);
    expect(store.searchMemories('不存在的词')).toHaveLength(0);
    // 限定全局作用域
    expect(store.searchMemories('typescript', 'global')).toHaveLength(0);
    expect(store.searchMemories('深色', 'global')).toHaveLength(1);
  });

  it('edit：替换正文并更新 updated 字段', () => {
    const m = store.addMemory('project', '旧内容', ['a']);
    const updated = store.updateMemoryContent(m.id, '新内容');
    expect(updated).not.toBeNull();
    expect(updated!.content).toBe('新内容');
    expect(updated!.tags).toEqual(['a']);
    expect(updated!.created).toBe(m.created);
    expect(updated!.updated >= m.updated).toBe(true);

    const [loaded] = store.listMemories('project');
    expect(loaded.content).toBe('新内容');

    expect(store.updateMemoryContent('不存在', 'x')).toBeNull();
  });

  it('remove：删除文件', () => {
    const m = store.addMemory('project', '要删除的记忆');
    const file = path.join(projectDir, '.flote', 'memories', `${m.id}.md`);
    expect(fs.existsSync(file)).toBe(true);
    expect(store.removeMemory(m.id)).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(store.removeMemory(m.id)).toBe(false);
  });

  it('findMemory：未指定 scope 时先项目后全局；指定 scope 时隔离', () => {
    const p = store.addMemory('project', '项目');
    const g = store.addMemory('global', '全局');
    expect(store.findMemory(p.id)?.scope).toBe('project');
    expect(store.findMemory(g.id)?.scope).toBe('global');
    expect(store.findMemory(p.id, 'global')).toBeNull();
    expect(store.findMemory(g.id, 'global')?.id).toBe(g.id);
  });
});

describe('add 限制（防上下文膨胀）', () => {
  it('内容超过 500 字被拒绝', () => {
    expect(() => store.addMemory('project', 'x'.repeat(501))).toThrow(store.AddMemoryError);
    expect(() => store.addMemory('project', 'x'.repeat(501))).toThrow(/过长/);
    expect(store.listMemories('project')).toHaveLength(0);
    // 恰好 500 字可以写入
    expect(() => store.addMemory('project', 'x'.repeat(500))).not.toThrow();
  });

  it('完全重复或互相包含的内容被拒绝，并提示已有记忆 id', () => {
    const m = store.addMemory('project', '使用 pnpm 管理依赖');
    // 完全重复
    expect(() => store.addMemory('project', '使用 pnpm 管理依赖')).toThrow(
      new RegExp(`已有相似记忆 ${m.id}`),
    );
    // 新内容是已有记忆的子集
    expect(() => store.addMemory('project', 'pnpm 管理依赖')).toThrow(store.AddMemoryError);
    // 新内容是已有记忆的超集
    expect(() => store.addMemory('project', '使用 pnpm 管理依赖和构建')).toThrow(
      store.AddMemoryError,
    );
    expect(store.listMemories('project')).toHaveLength(1);
    // 不同 scope 不受影响
    expect(() => store.addMemory('global', '使用 pnpm 管理依赖')).not.toThrow();
  });

  it('项目记忆超过每分支上限被拒绝，全局独立计数', () => {
    for (let i = 0; i < 20; i++) {
      store.addMemory('project', `第 ${i} 条项目记忆`);
    }
    expect(() => store.addMemory('project', '第 21 条项目记忆')).toThrow(/已达上限/);
    // 删掉一条后可以再写
    const [first] = store.listMemories('project');
    store.removeMemory(first.id);
    expect(() => store.addMemory('project', '第 21 条项目记忆')).not.toThrow();
    // 全局 scope 独立计数
    expect(() => store.addMemory('global', '全局不受项目上限影响')).not.toThrow();
  });
});

describe('分支隔离（git 仓库）', () => {
  beforeEach(() => {
    execSync('git init -b main', { cwd: projectDir, stdio: 'ignore' });
  });

  const gitMemoriesDir = (): string => path.join(projectDir, '.git', 'flote', 'memories');

  it('项目记忆按分支存到 .git/flote 下，branch 字段带回分支名', () => {
    const m = store.addMemory('project', 'main 分支记忆');
    expect(m.branch).toBe('main');
    const [branchDir] = fs.readdirSync(gitMemoriesDir());
    expect(branchDir.startsWith('main-')).toBe(true);
    expect(fs.existsSync(path.join(gitMemoriesDir(), branchDir, `${m.id}.md`))).toBe(true);
    // 不再写工作区目录
    expect(fs.existsSync(path.join(projectDir, '.flote'))).toBe(false);

    const [loaded] = store.listMemories('project');
    expect(loaded.branch).toBe('main');
  });

  it('切换分支后记忆隔离，切回后恢复', () => {
    store.addMemory('project', 'main 的记忆');
    execSync('git checkout -b feature/foo', { cwd: projectDir, stdio: 'ignore' });
    expect(store.currentBranch()).toBe('feature/foo');
    expect(store.listMemories('project')).toHaveLength(0);

    store.addMemory('project', 'feature 的记忆');
    expect(store.listMemories('project').map((m) => m.content)).toEqual(['feature 的记忆']);

    // 空仓库中分支尚未有提交，用 symbolic-ref 切回 main
    execSync('git symbolic-ref HEAD refs/heads/main', { cwd: projectDir, stdio: 'ignore' });
    expect(store.listMemories('project').map((m) => m.content)).toEqual(['main 的记忆']);

    // 分支目录各自独立
    const dirs = fs.readdirSync(gitMemoriesDir()).sort();
    expect(dirs).toHaveLength(2);
    expect(dirs[0].startsWith('feature-foo-')).toBe(true);
    expect(dirs[1].startsWith('main-')).toBe(true);
  });

  it.each(['mote', 'cross-memory'])('沿用已有 .git/%s，保留分支数据且不创建第二份存储', (legacyName) => {
    const first = store.addMemory('project', '旧版本记忆');
    const oldDir = path.join(projectDir, '.git', legacyName);
    fs.renameSync(path.join(projectDir, '.git', 'flote'), oldDir);
    const second = store.addMemory('project', '升级后的内容');
    expect(store.listMemories('project').map((m) => m.id).sort()).toEqual([first.id, second.id].sort());
    expect(fs.existsSync(path.join(projectDir, '.git', 'flote'))).toBe(false);
  });

  it.each(['.cross-memory', '.mote', '.flote'])('%s/memories 自动迁移到当前分支目录', (name) => {
    const legacy = path.join(projectDir, name, 'memories');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(
      path.join(legacy, 'old-1.md'),
      '---\nid: old-1\ntags:\n  - legacy\n---\n旧记忆\n',
      'utf8',
    );

    const list = store.listMemories('project');
    expect(list.map((m) => m.id)).toEqual(['old-1']);
    expect(list[0].content).toBe('旧记忆');
    expect(list[0].tags).toEqual(['legacy']);
    // 旧目录已清理，文件落在分支目录
    expect(fs.existsSync(path.join(projectDir, name))).toBe(false);
    const [branchDir] = fs.readdirSync(gitMemoriesDir());
    expect(fs.existsSync(path.join(gitMemoriesDir(), branchDir, 'old-1.md'))).toBe(true);
  });
});
