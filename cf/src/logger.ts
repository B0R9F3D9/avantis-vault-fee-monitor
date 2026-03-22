export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  requestId: string;
  message: string;
  context?: Record<string, unknown>;
}

export function createLogEntry(
  level: LogLevel,
  message: string,
  requestId: string,
  context?: Record<string, unknown>
): LogEntry {
  return {
    timestamp: new Date().toISOString(),
    level,
    requestId,
    message,
    context,
  };
}

function output(entry: LogEntry): void {
  const json = JSON.stringify(entry);
  switch (entry.level) {
    case "error":
      console.error(json);
      break;
    case "warn":
      console.warn(json);
      break;
    default:
      console.log(json);
  }
}

export function createRequestLogger() {
  const requestId = crypto.randomUUID();
  return {
    requestId,
    info(message: string, context?: Record<string, unknown>) {
      output(createLogEntry("info", message, requestId, context));
    },
    warn(message: string, context?: Record<string, unknown>) {
      output(createLogEntry("warn", message, requestId, context));
    },
    error(message: string, context?: Record<string, unknown>) {
      output(createLogEntry("error", message, requestId, context));
    },
  };
}

export function log(
  level: LogLevel,
  message: string,
  context?: Record<string, unknown>
) {
  output(createLogEntry(level, message, "system", context));
}
