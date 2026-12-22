import { ZodError } from 'zod';
import multer from 'multer';

export class ApiError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function asyncHandler(fn) {
  return function wrapped(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function ok(res, data, status = 200) {
  return res.status(status).json({ data });
}

export function paginated(res, { items, page, limit, total }) {
  const pages = total === 0 ? 0 : Math.ceil(total / limit);
  return res.status(200).json({
    data: {
      items,
      page,
      limit,
      total,
      pages,
    },
  });
}

export function notFoundHandler(req, res) {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: `Route ${req.method} ${req.originalUrl} not found`,
    },
  });
}

export function errorHandler(err, req, res, _next) {
  if (err instanceof ApiError) {
    return res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== null && err.details !== undefined ? { details: err.details } : {}),
      },
    });
  }

  if (err instanceof ZodError) {
    return res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request parameters',
        details: err.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      },
    });
  }

  if (err instanceof multer.MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({
      error: {
        code: err.code || 'UPLOAD_ERROR',
        message: err.message,
      },
    });
  }

  // PostgreSQL error codes
  if (err && typeof err.code === 'string') {
    if (err.code === '23505') {
      return res.status(409).json({
        error: {
          code: 'CONFLICT',
          message: 'Resource already exists or violates a unique constraint',
          details: err.constraint ? { constraint: err.constraint } : undefined,
        },
      });
    }
    if (err.code === '23503') {
      return res.status(404).json({
        error: {
          code: 'RELATED_NOT_FOUND',
          message: 'Referenced resource does not exist',
          details: err.constraint ? { constraint: err.constraint } : undefined,
        },
      });
    }
    if (err.code === '22P02' || err.code === '23514' || err.code === '22007') {
      return res.status(400).json({
        error: {
          code: 'INVALID_INPUT',
          message: 'Invalid field format or constraint violation',
        },
      });
    }
  }

  console.error('[api error]', err);
  return res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    },
  });
}
