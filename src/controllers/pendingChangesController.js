import { addCorsHeaders } from '../utils/cors.js';
import { isAdminRequest } from './adminPartnerManagementController.js';
import jwt from '@tsndr/cloudflare-worker-jwt';

/**
 * Partner-update moderation queue.
 *
 * Every partner edit to CUSTOMER-FACING content (profile display fields,
 * service listing text/pricing, and service images/flyers) is parked here as a
 * `pending_changes` row instead of being written straight to the live tables.
 * Customers keep seeing the last admin-approved values until an admin approves
 * the change; reject discards it. Operational data (banking, availability,
 * verification, password) is NOT gated and still applies immediately.
 *
 * Design notes:
 *  - `entity_type` says which live table a row applies to on approval:
 *      'provider_profile' -> providers (WHERE id = provider_id)
 *      'service'          -> services  (WHERE id = entity_id)
 *      'service_image'    -> services  (WHERE id = entity_id) [image_urls etc.]
 *  - `payload_json` holds ONLY the proposed column=value pairs. On approval we
 *    introspect the target table and apply only real columns, so a stray key can
 *    never break the UPDATE (same defensive pattern as PUT /api/partner/profile).
 *  - New service listings are gated separately via services.status
 *    ('pending_review' until approved) so the existing `status='active'` catalog
 *    reads exclude them with no read-side changes.
 */

const json = (body, status = 200) =>
  addCorsHeaders(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }));

const forbidden = () => json({ success: false, message: 'Admin access required' }, 403);

const ENTITY_TABLE = {
  provider_profile: 'providers',
  service: 'services',
  service_image: 'services',
};

/** Resolve the logged-in partner's provider id from their bearer token. */
export async function providerIdFromRequest(request, env) {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.substring(7);
  try {
    if (!(await jwt.verify(token, env.JWT_SECRET))) return null;
    const payload = jwt.decode(token)?.payload || {};
    let id = payload.id || payload.user_id || payload.userId || payload.sub;
    if (!id && payload.user) id = payload.user.id || payload.user.user_id || payload.user.userId;
    return id || null;
  } catch {
    return null;
  }
}

/** Idempotently create the queue table and the services.status gate column. */
export async function ensurePendingChangesSchema(env) {
  await env.KUDDL_DB.prepare(`
    CREATE TABLE IF NOT EXISTS pending_changes (
      id TEXT PRIMARY KEY,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      provider_id TEXT NOT NULL,
      action TEXT NOT NULL DEFAULT 'update',
      payload_json TEXT NOT NULL,
      summary TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      submitted_at TEXT NOT NULL,
      reviewed_at TEXT,
      reviewed_by TEXT,
      review_note TEXT
    )
  `).run();
  await env.KUDDL_DB.prepare(
    'CREATE INDEX IF NOT EXISTS idx_pending_changes_status ON pending_changes(status)'
  ).run();
  await env.KUDDL_DB.prepare(
    'CREATE INDEX IF NOT EXISTS idx_pending_changes_provider ON pending_changes(provider_id)'
  ).run();

  // services.status is already present in most envs; nothing to add. The gate
  // relies on new services getting 'pending_review' at creation time (handled in
  // servicesController), not on a new column.
  return true;
}

/** Admin-triggerable migration endpoint (mirrors the review-status pattern). */
export async function ensurePendingChangesTable(request, env) {
  try {
    await ensurePendingChangesSchema(env);
    return json({ success: true, message: 'pending_changes schema ensured' });
  } catch (error) {
    console.error('ensurePendingChangesTable error:', error);
    return json({ success: false, message: 'Failed to ensure schema', error: error.message }, 500);
  }
}

/**
 * Park a partner edit in the queue. Returns the created row id, or null when the
 * payload has nothing gated to review. Supersedes any earlier still-pending row
 * for the same entity so the admin only ever sees the latest proposal.
 */
export async function enqueuePendingChange(env, {
  entityType, entityId, providerId, payload, summary, action = 'update',
}) {
  // An 'update' with nothing to change is a no-op; a 'create' (new listing) is a
  // visibility approval and legitimately carries an empty payload.
  if (action !== 'create' && (!payload || Object.keys(payload).length === 0)) return null;
  await ensurePendingChangesSchema(env);

  // Merge into an existing still-pending row for the same entity so that partial
  // edits (e.g. the partner saves different profile tabs separately) accumulate
  // into ONE reviewable change instead of overwriting each other.
  const existing = await env.KUDDL_DB.prepare(`
    SELECT id, payload_json FROM pending_changes
    WHERE status = 'pending' AND provider_id = ? AND entity_type = ?
      AND ((entity_id IS NULL AND ? IS NULL) OR entity_id = ?)
    ORDER BY submitted_at DESC LIMIT 1
  `).bind(providerId, entityType, entityId ?? null, entityId ?? null).first();

  if (existing) {
    let base = {};
    try { base = JSON.parse(existing.payload_json) || {}; } catch { base = {}; }
    const merged = { ...base, ...(payload || {}) };
    await env.KUDDL_DB.prepare(
      'UPDATE pending_changes SET payload_json = ?, summary = ?, submitted_at = ? WHERE id = ?'
    ).bind(JSON.stringify(merged), summary || null, new Date().toISOString(), existing.id).run();
    return existing.id;
  }

  const id = crypto.randomUUID();
  await env.KUDDL_DB.prepare(`
    INSERT INTO pending_changes (
      id, entity_type, entity_id, provider_id, action, payload_json, summary,
      status, submitted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `).bind(
    id, entityType, entityId ?? null, providerId, action,
    JSON.stringify(payload || {}), summary || null, new Date().toISOString(),
  ).run();
  return id;
}

/** Columns that actually exist on a table, for safe dynamic UPDATEs. */
async function tableColumns(env, table) {
  const info = await env.KUDDL_DB.prepare(`PRAGMA table_info(${table})`).all();
  return new Set((info.results || []).map((r) => r.name));
}

/** Apply an approved change to its live table. */
async function applyChange(env, change) {
  const table = ENTITY_TABLE[change.entity_type];
  if (!table) throw new Error(`Unknown entity_type: ${change.entity_type}`);

  let payload = {};
  try { payload = JSON.parse(change.payload_json) || {}; } catch { payload = {}; }

  const cols = await tableColumns(env, table);
  const mapped = {};
  for (const [k, v] of Object.entries(payload)) {
    if (cols.has(k)) mapped[k] = v;
  }
  if (Object.keys(mapped).length === 0) return;

  const setClause = Object.keys(mapped).map((k) => `${k} = ?`).join(', ');
  const values = [...Object.values(mapped), new Date().toISOString()];

  if (change.entity_type === 'provider_profile') {
    values.push(change.provider_id);
    await env.KUDDL_DB.prepare(
      `UPDATE ${table} SET ${setClause}, updated_at = ? WHERE id = ?`
    ).bind(...values).run();
  } else {
    // service / service_image: scope to the owning provider for safety.
    values.push(change.entity_id, change.provider_id);
    await env.KUDDL_DB.prepare(
      `UPDATE ${table} SET ${setClause}, updated_at = ? WHERE id = ? AND provider_id = ?`
    ).bind(...values).run();
  }
}

/** Admin: list queued changes (pending by default) with provider context. */
export async function listPendingChanges(request, env) {
  if (!(await isAdminRequest(request, env))) return forbidden();
  try {
    await ensurePendingChangesSchema(env);
    const url = new URL(request.url);
    const status = url.searchParams.get('status') || 'pending';
    const provider = url.searchParams.get('provider'); // optional: one partner only
    const rows = await env.KUDDL_DB.prepare(`
      SELECT pc.*, p.name AS provider_name, p.business_name AS provider_business_name
      FROM pending_changes pc
      LEFT JOIN providers p ON p.id = pc.provider_id
      WHERE pc.status = ?${provider ? ' AND pc.provider_id = ?' : ''}
      ORDER BY pc.submitted_at DESC
    `).bind(...(provider ? [status, provider] : [status])).all();

    const changes = [];
    for (const r of (rows.results || [])) {
      let payload = {};
      try { payload = JSON.parse(r.payload_json) || {}; } catch { /* keep {} */ }

      // Attach the current live values for the payload's fields, so the admin
      // sees a real before/after. Best-effort — never fail the list on a miss.
      let current = {};
      try {
        const table = ENTITY_TABLE[r.entity_type];
        const keys = Object.keys(payload);
        if (table && keys.length) {
          const whereId = r.entity_type === 'provider_profile' ? r.provider_id : r.entity_id;
          if (whereId) {
            const row = await env.KUDDL_DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(whereId).first();
            if (row) for (const k of keys) current[k] = row[k];
          }
        }
      } catch { /* leave current empty */ }

      changes.push({ ...r, payload, current, payload_json: undefined });
    }
    return json({ success: true, changes });
  } catch (error) {
    console.error('listPendingChanges error:', error);
    return json({ success: false, message: 'Failed to list pending changes', error: error.message }, 500);
  }
}

/** Admin: pending counts for the dashboard badge. */
export async function pendingChangesCount(request, env) {
  if (!(await isAdminRequest(request, env))) return forbidden();
  try {
    await ensurePendingChangesSchema(env);
    const row = await env.KUDDL_DB.prepare(
      "SELECT COUNT(*) AS n FROM pending_changes WHERE status = 'pending'"
    ).first();
    return json({ success: true, count: row?.n || 0 });
  } catch (error) {
    return json({ success: false, message: 'Failed to count', error: error.message }, 500);
  }
}

/**
 * Admin: approve a change. Applies the proposed values to the live table and,
 * for a 'service' create, flips the listing from 'pending_review' to 'active'.
 */
export async function approvePendingChange(request, env) {
  if (!(await isAdminRequest(request, env))) return forbidden();
  try {
    const id = new URL(request.url).pathname.split('/').slice(-2)[0];
    const change = await env.KUDDL_DB.prepare(
      "SELECT * FROM pending_changes WHERE id = ?"
    ).bind(id).first();
    if (!change) return json({ success: false, message: 'Change not found' }, 404);
    if (change.status !== 'pending') {
      return json({ success: false, message: `Change already ${change.status}` }, 409);
    }

    // A queued service EDIT is re-run through the real update logic (incl. batch
    // re-sync) so the approved listing is fully consistent; everything else uses
    // the generic column apply.
    if (change.entity_type === 'service' && change.action === 'update' && change.entity_id) {
      const svc = await env.KUDDL_DB.prepare(
        'SELECT id, provider_id FROM services WHERE id = ?'
      ).bind(change.entity_id).first();
      if (svc) {
        let payload = {};
        try { payload = JSON.parse(change.payload_json) || {}; } catch { payload = {}; }
        const { applyServiceUpdate } = await import('./servicesController.js');
        await applyServiceUpdate(env, {
          serviceId: change.entity_id,
          providerId: change.provider_id,
          service: svc,
          updateData: payload,
        });
      }
    } else {
      await applyChange(env, change);
    }

    // New-listing approval: make the service publicly visible.
    if (change.action === 'create' && change.entity_type === 'service' && change.entity_id) {
      await env.KUDDL_DB.prepare(
        "UPDATE services SET status = 'active' WHERE id = ? AND provider_id = ?"
      ).bind(change.entity_id, change.provider_id).run();
    }

    const reviewer = jwt.decode((request.headers.get('Authorization') || '').substring(7))?.payload?.id || 'admin';
    await env.KUDDL_DB.prepare(
      "UPDATE pending_changes SET status = 'approved', reviewed_at = ?, reviewed_by = ? WHERE id = ?"
    ).bind(new Date().toISOString(), reviewer, id).run();

    return json({ success: true, message: 'Change approved and applied' });
  } catch (error) {
    console.error('approvePendingChange error:', error);
    return json({ success: false, message: 'Failed to approve change', error: error.message }, 500);
  }
}

/** Admin: reject a change. Live content is left untouched. */
export async function rejectPendingChange(request, env) {
  if (!(await isAdminRequest(request, env))) return forbidden();
  try {
    const id = new URL(request.url).pathname.split('/').slice(-2)[0];
    const change = await env.KUDDL_DB.prepare(
      "SELECT * FROM pending_changes WHERE id = ?"
    ).bind(id).first();
    if (!change) return json({ success: false, message: 'Change not found' }, 404);
    if (change.status !== 'pending') {
      return json({ success: false, message: `Change already ${change.status}` }, 409);
    }

    let note = null;
    try { note = (await request.json())?.note || null; } catch { /* no body */ }

    // A rejected brand-new listing stays hidden (status remains 'pending_review');
    // admins can hard-delete from the partner's services view if desired.
    const reviewer = jwt.decode((request.headers.get('Authorization') || '').substring(7))?.payload?.id || 'admin';
    await env.KUDDL_DB.prepare(
      "UPDATE pending_changes SET status = 'rejected', reviewed_at = ?, reviewed_by = ?, review_note = ? WHERE id = ?"
    ).bind(new Date().toISOString(), reviewer, note, id).run();

    return json({ success: true, message: 'Change rejected' });
  } catch (error) {
    console.error('rejectPendingChange error:', error);
    return json({ success: false, message: 'Failed to reject change', error: error.message }, 500);
  }
}

/** Partner: list my own still-pending submissions (for "awaiting approval" UI). */
export async function myPendingChanges(request, env) {
  try {
    const providerId = await providerIdFromRequest(request, env);
    if (!providerId) return json({ success: false, message: 'Authorization required' }, 401);
    await ensurePendingChangesSchema(env);
    const rows = await env.KUDDL_DB.prepare(`
      SELECT id, entity_type, entity_id, action, summary, status, submitted_at
      FROM pending_changes
      WHERE provider_id = ? AND status = 'pending'
      ORDER BY submitted_at DESC
    `).bind(providerId).all();
    return json({ success: true, changes: rows.results || [] });
  } catch (error) {
    console.error('myPendingChanges error:', error);
    return json({ success: false, message: 'Failed to list pending changes', error: error.message }, 500);
  }
}
