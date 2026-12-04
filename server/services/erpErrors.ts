export class ErpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: Record<string, any>;

  constructor(statusCode: number, code: string, message: string, details?: Record<string, any>) {
    super(message);
    this.name = 'ErpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function sendErpError(res: any, err: unknown, logPrefix = '[ERP]') {
  if (err instanceof ErpError) {
    return res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {}),
    });
  }
  const e = err as any;
  if (e?.code === 11000) {
    return res.status(409).json({
      error: 'Duplicate record or idempotency conflict',
      code: 'DUPLICATE_KEY',
    });
  }
  if (e?.name === 'ValidationError' || e instanceof RangeError) {
    return res.status(400).json({ error: e.message || 'Validation error' });
  }
  console.error(logPrefix, err);
  return res.status(500).json({ error: e?.message || 'Server error' });
}
