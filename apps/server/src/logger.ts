import { type DestinationStream, type Logger, pino } from 'pino'

/** Secrets never reach the log, whatever object a line carries. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  'headers["set-cookie"]',
  'password',
  '*.password',
  '*.temporary_password',
]

/** What a request line keeps of a request (Fastify's own fields). */
interface LoggedRequest {
  method?: string
  url?: string
  host?: string
  ip?: string
  socket?: { remotePort?: number } | null
}

/**
 * A request as its line says it: «Войти через хаб» carries a one-time code in the address of its
 * callback (`/auth/hub/callback?code=…`), so the query of `/auth/hub/` never reaches the log.
 */
export function requestForLog(req: LoggedRequest) {
  const url =
    typeof req.url === 'string' && req.url.startsWith('/auth/hub/')
      ? req.url.replace(/\?.*$/su, '')
      : req.url
  return {
    method: req.method,
    url,
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  }
}

export interface LoggerOptions {
  level?: string
  role?: string
  /** stdout when absent; tests pass a memory stream. */
  stream?: DestinationStream
}

/** pino JSON lines to stdout, time in UTC ISO (SPEC §12.0, §12.1). */
export function createLogger(options: LoggerOptions = {}): Logger {
  return pino(
    {
      level: options.level ?? 'info',
      base: options.role ? { role: options.role } : null,
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
      serializers: { req: requestForLog },
    },
    options.stream ?? pino.destination(1),
  )
}
