export const AGENTS = ['codex', 'dsh', 'doubao'] as const;
export type Agent = (typeof AGENTS)[number];
export type Role = 'user' | 'assistant';

export interface Message {
  role: Role;
  body: string;
  time: number | null;
}

export interface Session {
  id: string; // agent:原始 ID，避免跨来源冲突
  agent: Agent;
  workspace: string | null;
  title: string;
  messages: Message[];
}

export interface SyncReport {
  agent: Agent;
  found: number;
  indexed: number;
  skipped: number;
  empty: number;
  failed: number;
  removed: number;
  errors: string[];
}

export function report(agent: Agent): SyncReport {
  return { agent, found: 0, indexed: 0, skipped: 0, empty: 0, failed: 0, removed: 0, errors: [] };
}

export function failed(r: SyncReport, reason: string): void {
  r.failed++;
  if (r.errors.length < 8) r.errors.push(reason);
}

export interface SyncOptions {
  force?: boolean;
  prune?: boolean;
  automatic?: boolean;
  signal?: AbortSignal;
  progress?: (message: string) => void;
}

// 只接收可见文本。脱敏在写入 FTS 和标题字段之前执行，并移除终端控制字符。
export function clean(text: string): string {
  return text
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g, '[私钥]')
    .replace(/<(think|reasoning|tool_call|tool_result|system-reminder)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
    .replace(/((?:set-cookie|cookie|authorization)\s*:\s*)[^\r\n]+/gi, '$1[已隐藏]')
    .replace(/\b(?:Bearer|Basic)\s+[a-z0-9+._~\/=-]{8,}/gi, '[凭据]')
    .replace(/((?:^|[^\w])(?:[\w-]*[_-])?(?:token|secret|api[_-]?key|access[_-]?key|password|passwd|sessionid|session_id|cookie|authorization)["']?\s*[:=]\s*["']?)[^\s"'&;,}]+/gi, '$1[已隐藏]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{15,}|github_pat_[\w-]{15,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[凭据]')
    .replace(/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, '[手机号]')
    .replace(/(?<!\d)\d{6}(?:19|20)\d{6}\d{3}[\dxX](?!\d)/g, '[身份证号]')
    .trim();
}

export function addText(session: Session, role: Role, text: unknown, time: number | null): void {
  if (typeof text !== 'string') return;
  const body = clean(text);
  if (body) session.messages.push({ role, body, time });
}

export function titleOf(s: Session): string {
  const text = clean(s.title) || s.messages.find(m => m.role === 'user')?.body || s.messages[0]?.body || '';
  return Array.from(text.replace(/\s+/g, ' ')).slice(0, 120).join('');
}
