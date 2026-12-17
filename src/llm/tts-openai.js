// OpenAI 兼容的语音合成（POST {base}/audio/speech），供「发语音」工具使用。
// 与 ASR 侧的多供应商结构对称：这里先只做兼容端点（硅基流动 / OpenAI / 自建网关），
// 原生厂商（火山/讯飞）等有需求再加适配器。
import { watchTimeWindow } from '../core/time-gate.js';
import { readBytesBounded, readTextBounded } from '../core/http-body.js';
import { ttsServiceOfBaseUrl } from './tts-presets.js';

export function ttsConfigured(cfg) {
  const t = cfg?.tts || {};
  if (t.enabled !== true) return false;
  const provider = (ttsServiceOfBaseUrl(t.baseUrl)?.provider || String(t.provider || 'openai'))
    .trim().toLowerCase();
  // MiMo 有内置官方地址：只填 provider/Key 也能用，不强制再抄一遍地址。
  const hasBase = String(t.baseUrl || '').trim() !== '' || provider === 'mimo';
  if (!hasBase) return false;
  // 只教"必然能跑"的工具：各 provider 必需的模型/音色/AppID 缺一个就不注入。
  if (provider === 'openai' || provider === 'custom') return Boolean(String(t.model || '').trim());
  if (provider === 'volc' || provider === 'volcengine') {
    return Boolean(String(t.appId || '').trim() && String(t.voice || '').trim());
  }
  if (provider === 'doubao' || provider === 'minimax') return Boolean(String(t.voice || '').trim());
  if (provider === 'mimo') return true;
  return Boolean(String(t.model || '').trim() || String(t.voice || '').trim());
}

/**
 * 合成语音。返回 { buffer, format }；失败抛带可读原因的错。
 * cfg: { baseUrl, apiKey, model, voice, format, timeoutMs }
 */
export async function synthesizeSpeech({
  cfg,
  text,
  signal = null,
  fetchFn = fetch
} = {}) {
  const base = String(cfg?.baseUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(cfg?.apiKey || '').trim();
  const model = String(cfg?.model || '').trim();
  const voice = String(cfg?.voice || '').trim() || 'alloy';
  const format = String(cfg?.format || 'mp3').trim() || 'mp3';
  const body = String(text || '').trim().slice(0, 300);
  // 语速/增益：硅基流动实测真实生效（speed 0.7→8.1s / 1.3→4.7s，同一句）；越界先夹紧再发
  const speed = Number(cfg?.speed);
  const gain = Number(cfg?.gain);
  const extras = {};
  // SiliconFlow returns raw audio chunks, not SSE. Other compatible endpoints may reject stream.
  if (ttsServiceOfBaseUrl(base)?.id === 'siliconflow') extras.stream = true;
  if (Number.isFinite(speed) && speed !== 1) extras.speed = Math.min(4, Math.max(0.25, speed));
  if (Number.isFinite(gain) && gain !== 0) extras.gain = Math.min(10, Math.max(-10, gain));
  if (!base) throw new Error('未配置语音合成的 Base URL（设置 → 语音回复）');
  if (!model) throw new Error('未配置语音合成模型（例如 FunAudioLLM/CosyVoice2-0.5B）');
  if (!body) throw new Error('要合成的文本为空');

  const controller = new AbortController();
  const timeoutMs = Math.max(5000, Number(cfg?.timeoutMs) || 30000);
  const timer = setTimeout(() => controller.abort(new Error('语音合成超时')), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason ?? new Error('Run cancelled'));
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason ?? new Error('aborted'));
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const releaseTimeGuard = watchTimeWindow((error) => controller.abort(error));
  try {
    const res = await fetchFn(`${base}/audio/speech`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
      },
      body: JSON.stringify({ model, input: body, voice, response_format: format, ...extras }),
      signal: controller.signal
    });
    if (!res.ok) {
      let detail = '';
      try { detail = String(await readTextBounded(res, 4096)).slice(0, 200); } catch { /* 忽略 */ }
      throw new Error(`语音合成失败 HTTP ${res.status}${detail ? `：${detail}` : ''}`);
    }
    // 按块收集（含硅基流动流式音频），完整接收后才交给 QQ；4MB 上限和总超时仍覆盖下载。
    const contentType = String(res.headers?.get?.('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
    if (/^(?:text\/|application\/(?:json|[^/;]+\+json|x-ndjson|xml|[^/;]+\+xml)$)/.test(contentType)) {
      controller.abort(); // 不把这条永远不用的 SSE/文字响应继续留在连接上。
      throw new Error('语音合成返回了文本而不是音频（' + contentType + '）');
    }
    let buffer;
    try {
      buffer = await readBytesBounded(res, 4 * 1024 * 1024);
    } catch (error) {
      if (error?.code === 'BODY_TOO_LARGE') throw new Error('语音合成结果过大（>4MB）');
      throw error;
    }
    if (!buffer.length) throw new Error('语音合成返回了空音频');
    // Respect raw PCM; other formats must not disguise a textual gateway error as audio.
    if (format.toLowerCase() !== 'pcm') {
      const prefix = buffer.subarray(0, 512).toString('utf8').trimStart();
      if (/^(?:\{\s*["}]|\[\s*[{"\]]|<!doctype\s+html\b|<html\b|(?:data|event):)/i.test(prefix)) {
        throw new Error('语音合成返回了文本而不是音频');
      }
    }
    return { buffer, format };
  } finally {
    clearTimeout(timer);
    releaseTimeGuard();
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}
