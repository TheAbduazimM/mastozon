import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { optionalAuth, requireAuth, requireRole } from '../middleware/auth.js';
import { ApiError, asyncHandler, ok } from '../middleware/errorHandler.js';
import { nullableUrlSchema, parseBody, uuidSchema } from '../middleware/validate.js';
import { recordAudit } from '../services/auditService.js';
import { imageUpload, saveValidatedImage } from '../services/mediaService.js';

const router = Router();

const TEAM_USERNAME_RE = /^[A-Za-z0-9_.-]{2,40}$/;

const rolesArraySchema = z
  .array(z.string().trim().min(1).max(80))
  .min(1, 'Выберите хотя бы одну роль')
  .max(15)
  .transform((arr) => {
    const seen = new Set();
    const out = [];
    for (const r of arr) {
      const clean = r.trim();
      const key = clean.toLowerCase();
      if (clean && !seen.has(key)) {
        seen.add(key);
        out.push(clean);
      }
    }
    return out.length > 0 ? out : ['Актёр озвучки'];
  });

const socialsSchema = z
  .record(
    z.string().trim().min(1).max(30),
    z
      .string()
      .trim()
      .max(500)
      .refine((v) => v === '' || /^https?:\/\//i.test(v), 'Social URL must start with http:// or https://')
  )
  .transform((obj) => {
    const clean = {};
    for (const [k, v] of Object.entries(obj)) {
      const key = k.trim().toLowerCase();
      const val = v.trim();
      if (key && val) clean[key] = val;
    }
    return clean;
  });

const createTeamMemberSchema = z.object({
  user_id: uuidSchema.nullable().optional(),
  user_lookup: z.string().trim().max(120).nullable().optional(),
  username: z
    .string()
    .trim()
    .regex(TEAM_USERNAME_RE, 'Username must be 2-40 chars (letters, digits, _, ., -)')
    .optional(),
  display_name: z.string().trim().min(1).max(120).optional(),
  role: z.string().trim().min(1).max(240).optional(),
  roles: rolesArraySchema.optional(),
  bio: z.string().trim().max(4000).optional(),
  avatar_url: nullableUrlSchema,
  socials: socialsSchema.optional().default({}),
  sort_order: z.number().int().min(-1000).max(10000).optional().default(0),
});

const patchTeamMemberSchema = z.object({
  username: z.string().trim().regex(TEAM_USERNAME_RE, 'Username must be 2-40 chars (letters, digits, _, ., -)').optional(),
  display_name: z.string().trim().min(1).max(120).optional(),
  role: z.string().trim().min(1).max(240).optional(),
  roles: rolesArraySchema.optional(),
  bio: z.string().trim().max(4000).optional(),
  avatar_url: nullableUrlSchema,
  socials: socialsSchema.optional(),
  user_id: uuidSchema.nullable().optional(),
  user_lookup: z.string().trim().max(120).nullable().optional(),
  sort_order: z.number().int().min(-1000).max(10000).optional(),
});

function normalizeRolesInput(rolesArr, roleStr) {
  if (Array.isArray(rolesArr) && rolesArr.length > 0) {
    return rolesArr;
  }
  if (typeof roleStr === 'string' && roleStr.trim()) {
    const parts = roleStr
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) return Array.from(new Set(parts));
  }
  return ['Актёр озвучки'];
}

async function resolveUserRecord({ userId, lookup }) {
  if (userId) {
    const res = await pool.query(
      'SELECT id, username, display_name, avatar_url, bio, email FROM users WHERE id = $1 LIMIT 1',
      [userId]
    );
    if (res.rowCount === 0) throw new ApiError(404, 'USER_NOT_FOUND', 'Пользователь не найден');
    return res.rows[0];
  }
  if (lookup && lookup.trim()) {
    const q = lookup.trim();
    const res = await pool.query(
      `SELECT id, username, display_name, avatar_url, bio, email
       FROM users
       WHERE lower(username) = lower($1) OR lower(email) = lower($1) OR id::text = $1
       LIMIT 1`,
      [q]
    );
    if (res.rowCount === 0) {
      throw new ApiError(404, 'USER_NOT_FOUND', `Пользователь "${q}" не найден`);
    }
    return res.rows[0];
  }
  return null;
}

function serializeMember(row, reqUser = null) {
  const isOwner = Boolean(reqUser && row.user_id && reqUser.id === row.user_id);
  const isAdmin = Boolean(reqUser && reqUser.role === 'admin');
  const roles =
    Array.isArray(row.roles) && row.roles.length > 0
      ? row.roles
      : normalizeRolesInput(null, row.role);

  return {
    id: row.id,
    user_id: row.user_id || null,
    linked_user_username: row.linked_user_username || null,
    linked_user_email: isAdmin ? row.linked_user_email || null : undefined,
    username: row.username,
    display_name: row.display_name,
    avatar_url: row.avatar_url || null,
    bio: row.bio || '',
    role: roles.join(', '),
    roles,
    socials: row.socials && typeof row.socials === 'object' ? row.socials : {},
    sort_order: row.sort_order ?? 0,
    episode_count: row.episode_count !== undefined ? Number(row.episode_count) : undefined,
    anime_count: row.anime_count !== undefined ? Number(row.anime_count) : undefined,
    can_edit: isOwner || isAdmin,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function assertCanEditMember(reqUser, member) {
  const isAdmin = reqUser.role === 'admin';
  const isOwner = Boolean(member.user_id && member.user_id === reqUser.id);
  if (!isAdmin && !isOwner) {
    throw new ApiError(403, 'FORBIDDEN', 'Вы можете редактировать только свой профиль участника команды');
  }
  return { isAdmin, isOwner };
}

// GET /api/team (and /api/v1/team) — список всех участников команды
router.get(
  '/',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const params = [];
    let where = '';
    if (q) {
      params.push(`%${q}%`);
      where = `WHERE tm.username ILIKE $1 OR tm.display_name ILIKE $1 OR tm.role ILIKE $1 OR array_to_string(tm.roles, ' ') ILIKE $1`;
    }

    const result = await pool.query(
      `SELECT tm.*,
              u.username AS linked_user_username,
              u.email AS linked_user_email,
              COALESCE(stats.episode_count, 0)::int AS episode_count,
              COALESCE(stats.anime_count, 0)::int AS anime_count
       FROM team_members tm
       LEFT JOIN users u ON u.id = tm.user_id
       LEFT JOIN LATERAL (
         SELECT COUNT(DISTINCT ec.episode_id) AS episode_count,
                COUNT(DISTINCT e.anime_id) AS anime_count
         FROM episode_cast ec
         JOIN episodes e ON e.id = ec.episode_id
         JOIN anime a ON a.id = e.anime_id
         WHERE ec.member_id = tm.id
           AND e.publication_status = 'published'
           AND a.publication_status = 'published'
       ) stats ON true
       ${where}
       ORDER BY tm.sort_order ASC, lower(tm.display_name) ASC`,
      params
    );

    return ok(
      res,
      result.rows.map((row) => serializeMember(row, req.user))
    );
  })
);

// GET /api/team/:username — профиль участника + библиотека озвучек
router.get(
  '/:username',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const username = String(req.params.username || '').trim();
    if (!username) throw new ApiError(400, 'INVALID_USERNAME', 'Username is required');

    const memberRes = await pool.query(
      `SELECT tm.*,
              u.username AS linked_user_username,
              u.email AS linked_user_email
       FROM team_members tm
       LEFT JOIN users u ON u.id = tm.user_id
       WHERE lower(tm.username) = lower($1)`,
      [username]
    );
    if (memberRes.rowCount === 0) {
      throw new ApiError(404, 'TEAM_MEMBER_NOT_FOUND', 'Участник команды не найден');
    }
    const member = memberRes.rows[0];

    const creditsRes = await pool.query(
      `SELECT ec.id,
              ec.episode_id,
              ec.character_name,
              ec.sort_order,
              e.number AS episode_number,
              e.display_number,
              e.title AS episode_title,
              e.thumbnail_url,
              e.published_at,
              s.number AS season_number,
              a.id AS anime_id,
              a.slug AS anime_slug,
              a.title AS anime_title,
              a.poster_url
       FROM episode_cast ec
       JOIN episodes e ON e.id = ec.episode_id
       JOIN seasons s ON s.id = e.season_id
       JOIN anime a ON a.id = e.anime_id
       WHERE ec.member_id = $1
         AND e.publication_status = 'published'
         AND a.publication_status = 'published'
       ORDER BY a.title ASC, s.number ASC, e.number ASC, ec.sort_order ASC`,
      [member.id]
    );

    const projectMap = new Map();
    for (const row of creditsRes.rows) {
      if (!projectMap.has(row.anime_id)) {
        projectMap.set(row.anime_id, {
          anime_id: row.anime_id,
          anime_slug: row.anime_slug,
          anime_title: row.anime_title,
          poster_url: row.poster_url,
          characters: new Set(),
          episodes: [],
        });
      }
      const proj = projectMap.get(row.anime_id);
      proj.characters.add(row.character_name);
      proj.episodes.push({
        id: row.id,
        episode_id: row.episode_id,
        character_name: row.character_name,
        season_number: row.season_number,
        episode_number: row.episode_number,
        display_number: row.display_number,
        episode_title: row.episode_title,
        thumbnail_url: row.thumbnail_url,
        published_at: row.published_at,
      });
    }

    const projects = Array.from(projectMap.values()).map((p) => ({
      ...p,
      characters: Array.from(p.characters),
    }));

    return ok(res, {
      ...serializeMember(
        {
          ...member,
          episode_count: new Set(creditsRes.rows.map((r) => r.episode_id)).size,
          anime_count: projects.length,
        },
        req.user
      ),
      credits: creditsRes.rows,
      projects,
    });
  })
);

// POST /api/team — создать участника команды (только admin; автоподстановка из users)
router.post(
  '/',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const body = parseBody(createTeamMemberSchema, req.body);
    const linkedUser = await resolveUserRecord({ userId: body.user_id, lookup: body.user_lookup });

    const finalUsername = body.username || linkedUser?.username || '';
    if (!finalUsername || !TEAM_USERNAME_RE.test(finalUsername)) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'Укажите username (2-40 символов) или выберите пользователя с заполненным username'
      );
    }
    const finalDisplayName = body.display_name || linkedUser?.display_name || finalUsername;
    const finalAvatarUrl = body.avatar_url !== undefined ? body.avatar_url : linkedUser?.avatar_url || null;
    const finalBio = body.bio !== undefined ? body.bio : linkedUser?.bio || '';
    const finalRoles = normalizeRolesInput(body.roles, body.role);

    const ins = await pool.query(
      `INSERT INTO team_members (user_id, username, display_name, avatar_url, bio, role, roles, socials, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::jsonb, $9)
       RETURNING *`,
      [
        linkedUser?.id || null,
        finalUsername,
        finalDisplayName,
        finalAvatarUrl,
        finalBio,
        finalRoles.join(', '),
        finalRoles,
        JSON.stringify(body.socials || {}),
        body.sort_order,
      ]
    );

    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'team_member.create',
      entityType: 'team_member',
      entityId: ins.rows[0].id,
      details: { username: finalUsername, user_id: linkedUser?.id || null, roles: finalRoles },
    });

    return ok(
      res,
      serializeMember(
        {
          ...ins.rows[0],
          linked_user_username: linkedUser?.username || null,
          linked_user_email: linkedUser?.email || null,
        },
        req.user
      ),
      201
    );
  })
);

// PATCH /api/team/:username — обновление профиля (только владелец или админ)
router.patch(
  '/:username',
  requireAuth,
  asyncHandler(async (req, res) => {
    const username = String(req.params.username || '').trim();
    const curRes = await pool.query('SELECT * FROM team_members WHERE lower(username) = lower($1)', [username]);
    if (curRes.rowCount === 0) {
      throw new ApiError(404, 'TEAM_MEMBER_NOT_FOUND', 'Участник команды не найден');
    }
    const member = curRes.rows[0];
    const { isAdmin } = assertCanEditMember(req.user, member);

    const body = parseBody(patchTeamMemberSchema, req.body);
    const sets = [];
    const vals = [];
    const add = (col, val, cast = '') => {
      vals.push(val);
      sets.push(`${col} = $${vals.length}${cast}`);
    };

    if (body.display_name !== undefined) add('display_name', body.display_name);
    if (body.roles !== undefined || body.role !== undefined) {
      const nextRoles = normalizeRolesInput(body.roles, body.role);
      add('roles', nextRoles, '::text[]');
      add('role', nextRoles.join(', '));
    }
    if (body.bio !== undefined) add('bio', body.bio);
    if (body.avatar_url !== undefined) add('avatar_url', body.avatar_url);
    if (body.socials !== undefined) add('socials', JSON.stringify(body.socials), '::jsonb');

    if (isAdmin) {
      if (body.username !== undefined) add('username', body.username);
      if (body.sort_order !== undefined) add('sort_order', body.sort_order);
      if (body.user_lookup !== undefined) {
        const linked = body.user_lookup ? await resolveUserRecord({ lookup: body.user_lookup }) : null;
        add('user_id', linked ? linked.id : null);
      } else if (body.user_id !== undefined) {
        add('user_id', body.user_id);
      }
    }

    if (sets.length === 0) {
      return ok(res, serializeMember(member, req.user));
    }

    vals.push(member.id);
    const upd = await pool.query(
      `UPDATE team_members SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );

    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'team_member.update',
      entityType: 'team_member',
      entityId: member.id,
      details: { username: upd.rows[0].username, fields: Object.keys(body) },
    });

    return ok(res, serializeMember(upd.rows[0], req.user));
  })
);

// POST /api/team/:username/avatar — загрузка новой аватарки (только владелец или админ)
router.post(
  '/:username/avatar',
  requireAuth,
  imageUpload.single('file'),
  asyncHandler(async (req, res) => {
    const username = String(req.params.username || '').trim();
    const curRes = await pool.query('SELECT * FROM team_members WHERE lower(username) = lower($1)', [username]);
    if (curRes.rowCount === 0) {
      throw new ApiError(404, 'TEAM_MEMBER_NOT_FOUND', 'Участник команды не найден');
    }
    const member = curRes.rows[0];
    assertCanEditMember(req.user, member);

    const saved = await saveValidatedImage(req.file, 'avatars');
    const upd = await pool.query(
      'UPDATE team_members SET avatar_url = $1 WHERE id = $2 RETURNING *',
      [saved.url, member.id]
    );

    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'team_member.avatar_upload',
      entityType: 'team_member',
      entityId: member.id,
      details: { avatar_url: saved.url },
    });

    return ok(res, {
      avatar_url: saved.url,
      member: serializeMember(upd.rows[0], req.user),
    });
  })
);

// DELETE /api/team/:username — удалить участника команды (только admin)
router.delete(
  '/:username',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const username = String(req.params.username || '').trim();
    const del = await pool.query(
      'DELETE FROM team_members WHERE lower(username) = lower($1) RETURNING id, username',
      [username]
    );
    if (del.rowCount === 0) {
      throw new ApiError(404, 'TEAM_MEMBER_NOT_FOUND', 'Участник команды не найден');
    }

    await recordAudit(pool, {
      actorUserId: req.user.id,
      action: 'team_member.delete',
      entityType: 'team_member',
      entityId: del.rows[0].id,
      details: { username: del.rows[0].username },
    });

    return ok(res, { deleted: true, username: del.rows[0].username });
  })
);

export default router;
