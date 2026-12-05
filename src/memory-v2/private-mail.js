import { createHash } from 'node:crypto';
import { memoryError } from './store.js';

export const privateMailRequest = content => /^(?:请)?整理(?:我的)?邮件(?:并|，|,|\s)+私聊(?:发给)?我[。！]?$/u.test(String(content).trim());

// Group tools receive a fixed status only. Read results live in this private
// invocation and never become group tool content, model messages or history.
export async function deliverPrivateMail(memory, origin, source) {
  const ctx = origin.ctx;
  if (ctx.kind !== 'group' || !source?.platformId || !privateMailRequest(source.content)) throw memoryError('DENIED');
  if (!memory.config().admin?.ownerUin || ctx.actorId !== String(memory.config().admin.ownerUin)) throw memoryError('DENIED');
  if (!memory.effects || !memory.sender) throw memoryError('MAIL_ADAPTER_UNAVAILABLE');
  const destination = memory.context({ botId: ctx.botId, kind: 'private', peerId: ctx.actorId, actorId: ctx.actorId });
  const guard = () => {
    origin.guard();
    const ownerId = String(memory.config().admin?.ownerUin || '');
    if (!ownerId || ctx.actorId !== ownerId) throw memoryError('DENIED');
    let allowed = false;
    try {
      allowed = memory.mailCanRun({ context: ctx, destination }) === true
        && memory.authorize({ context: ctx, ownerId, callerId: ctx.actorId, origin: ctx.scopeId,
          destination: destination.scopeId, action: 'mail.read', resource: `mail:${ownerId}` }) === true;
    } catch { /* Missing/uncertain authorization cannot approve a mailbox read. */ }
    if (!allowed) throw memoryError('DENIED');
  };
  guard();
  const turn = memory.beginTurn(destination, { isCurrentIdentity: () => { guard(); return true; } });
  turn.requirePermission('mail.read');
  const key = createHash('sha256').update(JSON.stringify([ctx.botId, ctx.scopeId, ctx.actorId, source.platformId])).digest('hex');
  const effect = memory.effects.begin({ kind: 'memory-mail', chatKey: `private:${ctx.actorId}`, idemKey: key });
  if (effect.action === 'done') return { privateDelivery: 'delivered' };
  if (effect.action !== 'proceed') return { privateDelivery: 'needs_reconcile' };
  let transportStarted = false;
  try {
    const result = await memory.summarizeMail(turn);
    turn.guard();
    // No model is required for an adapter's bounded read-only summaries. Avoid
    // passing mailbox IDs/titles/senders through the group generation at all.
    const message = result.items.length ? `邮件整理：\n${result.items.map(item => item.summary).join('\n')}` : '邮件整理：暂无可展示内容。';
    const sent = await memory.wrapSender(turn).sendTextBatch(`private:${ctx.actorId}`, [message], {
      privateContext: true, onTransportStart: () => { transportStarted = true; }
    });
    if (!Array.isArray(sent?.sent) || !sent.sent.length || sent.failed?.length
      || sent.sent.some(entry => entry.messageId == null || String(entry.messageId) === '')) throw memoryError('DELIVERY_UNKNOWN');
    if (!memory.effects.settle(effect.id, 'sent')) throw memoryError('DELIVERY_UNKNOWN');
    return { privateDelivery: 'delivered' };
  } catch (error) {
    const unknown = transportStarted && error.outcome !== 'failed';
    memory.effects.settle(effect.id, unknown ? 'unknown' : 'failed', { code: unknown ? 'DELIVERY_UNKNOWN' : 'PRIVATE_MAIL_BLOCKED' });
    if (unknown) return { privateDelivery: 'needs_reconcile' };
    throw memoryError(['DENIED', 'DISABLED', 'SCOPE_FROZEN', 'STALE_EPOCH', 'MAIL_ADAPTER_UNAVAILABLE'].includes(error.code)
      ? error.code : 'PRIVATE_MAIL_UNAVAILABLE');
  }
}
