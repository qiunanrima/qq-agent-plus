// TTS 各适配器共用的 HTTP 调用：统一超时、外部取消（signal）与"时间窗口"守卫。
// 单独一个文件是为了让 tts.js 与 tts-doubao.js 都能直接 import —— 之前把它当参数传进适配器，
// 会被 ops scan 当成"未定义调用点"误报（和插件里的 rng 同一类）。
import { watchTimeWindow } from '../core/time-gate.js';
import { readTextBounded } from '../core/http-body.js';

export const DEFAULT_TIMEOUT_MS = 30000;

export async function callJson(fetchFn, url, { method = 'POST', headers = {}, body, timeoutMs, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('语音合成超时')), Math.max(5000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  const onAbort = () => controller.abort(signal?.reason ?? new Error('Run cancelled'));
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason ?? new Error('aborted'));
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const releaseTimeGuard = watchTimeWindow((error) => controller.abort(error));
  try {
    const res = await fetchFn(url, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    // 有界读：TTS 网关的 JSON 响应正常远小于 1MB，超限视为上游异常并中断（2026-10-09 审查）
    const text = await readTextBounded(res, 1024 * 1024);
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* 下面按原文报错 */ }
    return { ok: res.ok, status: res.status, parsed, text };
  } finally {
    clearTimeout(timer);
    releaseTimeGuard();
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/** 解码 TTS 的 Base64 音频。Buffer.from 会跳过非法字符；回编码比对可防止坏数据被当成好音频。 */
export function decodeTtsBase64(value) {
  if (typeof value !== 'string') return null;
  // 允许按行折叠的 MIME、带/不带标准填充和 URL 安全字符。其余内容必须逐字可逆。
  const wire = value.replace(/[ \t\r\n]+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!wire) return null;
  const audio = Buffer.from(wire, 'base64');
  const canonical = audio.toString('base64');
  return audio.length && (wire === canonical || wire === canonical.replace(/=+$/, '')) ? audio : null;
}
