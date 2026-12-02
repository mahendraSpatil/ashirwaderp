import { appendBlock } from './ledger.js';
import { actorOf } from '../middleware/auth.js';

/**
 * Record a clinical/business event on the ledger on behalf of the signed-in user.
 * The actor always comes from the verified token, never from the request body.
 * A ledger failure is logged but does not undo the clinical action that already happened.
 */
export async function logEvent(req, { action, category, entityType, entityId, data }) {
  try {
    return await appendBlock({
      action,
      actor: actorOf(req),
      actorId: req.user?.id,
      category,
      entityType,
      entityId,
      data,
    });
  } catch (err) {
    console.error('[ledger] failed to record event:', action, err.message);
    return null;
  }
}
