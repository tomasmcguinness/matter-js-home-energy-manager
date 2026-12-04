// Minimal tagged logger (the firmware's ESP_LOGx equivalents).

type Level = 'debug' | 'info' | 'warn' | 'error'
const ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 }
let threshold: Level = (process.env.HEMS_LOG_LEVEL as Level) in ORDER ? (process.env.HEMS_LOG_LEVEL as Level) : 'info'

function emit(level: Level, tag: string, msg: string, extra: unknown[]): void {
  if (ORDER[level] < ORDER[threshold]) return
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${tag}] ${msg}`
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
  fn(line, ...extra)
}

export const log = {
  setLevel(l: Level) {
    threshold = l
  },
  debug: (tag: string, msg: string, ...extra: unknown[]) => emit('debug', tag, msg, extra),
  info: (tag: string, msg: string, ...extra: unknown[]) => emit('info', tag, msg, extra),
  warn: (tag: string, msg: string, ...extra: unknown[]) => emit('warn', tag, msg, extra),
  error: (tag: string, msg: string, ...extra: unknown[]) => emit('error', tag, msg, extra),
}
