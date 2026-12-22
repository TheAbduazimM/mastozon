import { pool } from '../db/pool.js';

export async function recordAudit(db, { actorUserId, action, entityType, entityId = null, details = {} }) {
  const runner = db || pool;
  await runner.query(
    `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [actorUserId || null, action, entityType, entityId ? String(entityId) : null, JSON.stringify(details || {})]
  );
}
