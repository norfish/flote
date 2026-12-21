import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cmdSetup } from '../src/commands/setup.js';
import { globalHome } from '../src/store.js';
import { syncTraeRulesIfExists, writeTraeRules } from '../src/trae-rules.js';

let home: string;
const cwd = process.cwd();

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mote-upgrade-'));
  const project = path.join(home, 'project');
  fs.mkdirSync(project);
  process.chdir(project);
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubEnv('FLOTE_HOME', undefined);
  vi.stubEnv('MOTE_HOME', undefined);
  vi.stubEnv('CROSS_MEMORY_HOME', undefined);
});

afterEach(() => {
  process.chdir(cwd);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it('全局目录和环境变量优先使用新名称，兼容已有目录与旧变量', () => {
  const current = path.join(home, '.flote');
  const prev = path.join(home, '.mote');
  const legacy = path.join(home, '.cross-memory');
  expect(globalHome()).toBe(current);
  fs.mkdirSync(legacy);
  expect(globalHome()).toBe(legacy);
  fs.mkdirSync(prev);
  expect(globalHome()).toBe(prev);
  fs.mkdirSync(current);
  expect(globalHome()).toBe(current);
  vi.stubEnv('CROSS_MEMORY_HOME', '/legacy');
  expect(globalHome()).toBe('/legacy');
  vi.stubEnv('MOTE_HOME', '/prev');
  expect(globalHome()).toBe('/prev');
  vi.stubEnv('FLOTE_HOME', '/current');
  expect(globalHome()).toBe('/current');
});

it('Codex 原地升级托管块和 MCP 子表，保留其他配置，重复安装无变化', () => {
  const config = path.join(home, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(config));
  const old = '[mcp_servers.mote]\ncommand = "mote"\nargs = ["mcp"]\n' +
    '[mcp_servers.mote.env]\nX = "custom"\n[mcp_servers.other]\ncommand = "other"\n';
  fs.writeFileSync(config, old);
  fs.writeFileSync('AGENTS.md', 'before\n<!-- mote:start -->\nold\n<!-- mote:end -->\nafter');
  cmdSetup('codex');
  const updated = fs.readFileSync('AGENTS.md', 'utf8');
  expect(updated).toMatch(/^before\n<!-- flote:start -->[\s\S]+<!-- flote:end -->\nafter$/);
  expect(updated).not.toContain('mote:start');
  cmdSetup('codex');
  expect(fs.readFileSync('AGENTS.md', 'utf8')).toBe(updated);
  expect(fs.readFileSync(config, 'utf8')).toBe(old.replaceAll('mote', 'flote'));
});

it('Trae 同步只迁移旧版生成的规则，保留手写的同名文件', () => {
  const root = process.cwd();
  const old = '.trae/rules/mote.md';
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, 'custom');
  expect(syncTraeRulesIfExists(root)).toBeNull();
  fs.writeFileSync(old, '<!-- 本文件由 Mote 自动生成，请勿手改 -->');
  const file = syncTraeRulesIfExists(root)!;
  expect(path.basename(file)).toBe('flote.md');
  expect(fs.readFileSync(file, 'utf8')).toContain('flote add');
  expect(fs.existsSync(old)).toBe(false);
  fs.writeFileSync(file, 'custom');
  expect(() => writeTraeRules(root)).toThrow(/自定义/);
  expect(fs.readFileSync(file, 'utf8')).toBe('custom');
});
