import { imageType } from '../core/image-type.js';
import { safeFetchBinary, validateImageUrl } from '../llm/safe-fetch.js';
import { readCachedImageLink } from '../onebot/image-links.js';
import { convertGifToStillStrip, convertVideoToFrameStrip, convertStillImageToJpeg, fetchOversizedImageAsJpeg } from './image-downsample.js';

const VISION_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);
export async function toVisionDataUrl(buffer, mime, signal) {
  if (mime === 'image/gif') {
    try {
      const strip = await convertGifToStillStrip(buffer, signal);
      if (strip?.length) return `data:image/jpeg;base64,${strip.toString('base64')}`;
    } catch { /* 回退原始 GIF */ }
  }
  if (mime !== 'image/gif' && !VISION_MIME.has(mime)) {
    try {
      const jpeg = await convertStillImageToJpeg(buffer, signal);
      if (jpeg?.length) return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    } catch (error) {
      if (signal?.aborted) throw signal.reason || error;
      throw new Error(`图片格式 ${mime || '未知'} 视觉接口不支持，转成 JPEG 也失败：${error?.message ?? error}`);
    }
  }
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

export async function downloadImageAsDataUrl(url, signal, cacheKey = '') {
  signal?.throwIfAborted();
  if (cacheKey) {
    const cached = await readCachedImageLink(cacheKey);
    if (cached) return toVisionDataUrl(cached.buffer, cached.mime, signal);
  }
  if (String(url || '').startsWith('base64://')) {
    const buffer = Buffer.from(String(url).slice('base64://'.length), 'base64');
    if (!buffer.length || buffer.length > 12 * 1024 * 1024) {
      throw new Error('本地表情图片为空或超过 12 MiB');
    }
    const mime = detectMime(buffer);
    if (!mime) throw new Error('本地表情图片格式无效');
    return toVisionDataUrl(buffer, mime, signal);
  }
  const safeUrl = await validateImageUrl(url);
  let buffer;
  let contentType;
  try {
    ({ buffer, contentType } = await safeFetchBinary(safeUrl, 12 * 1024 * 1024, signal));
  } catch (error) {
    // 超过常规上限 → 放宽到 96MiB 重拉 + ffmpeg 降采样（Issue #6：群友发 >12MiB 大图）。
    // 非超限错误原样抛出；ffmpeg 缺失/失败时抛带指引的错误，常规 ≤12MiB 路径不受影响。
    ({ buffer, contentType } = await fetchOversizedImageAsJpeg(safeUrl, error, signal));
  }
  if (!buffer || !buffer.length) throw new Error('图片内容为空');
  const mime = detectMime(buffer) || String(contentType || 'image/jpeg').split(';')[0];
  return toVisionDataUrl(buffer, mime, signal);
}

/**
 * 视频 → 视觉模型能看的 data URL（2×2 帧条）。
 * 视频没有"图片"那种直传路径：先把整段下下来（沿用图片通道的体积上限与内网限制），
 * 再按总时长抽 4 帧拼成一张 JPEG。抽帧失败时抛错（让模型知道看不到画面，而不是当成静默空图）。
 */
export async function downloadVideoAsFrameStrip(url, signal) {
  signal?.throwIfAborted();
  const safeUrl = await validateImageUrl(url);
  const { buffer } = await safeFetchBinary(safeUrl, 64 * 1024 * 1024, signal);
  if (!buffer?.length) throw new Error('视频内容为空');
  const strip = await convertVideoToFrameStrip(buffer, signal);
  if (!strip?.length) throw new Error('视频抽帧失败（服务器上需要可用的 ffmpeg/ffprobe）');
  return `data:image/jpeg;base64,${strip.toString('base64')}`;
}

function detectMime(buf) {
  return imageType(buf) || null;
}
