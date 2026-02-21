import { MemoryUsageInfo } from '../models/types.js';

export enum LogLevel {
  DEBUG = 0,
  INFO = 1,
  WARN = 2,
  ERROR = 3,
}

export class Logger {
  private level: LogLevel;
  private format: 'json' | 'text';

  constructor(level: string = 'info', format: string = 'text') {
    this.level = this.parseLevel(level);
    this.format = format === 'json' ? 'json' : 'text';
  }

  private parseLevel(level: string): LogLevel {
    switch (level.toLowerCase()) {
      case 'debug': return LogLevel.DEBUG;
      case 'info': return LogLevel.INFO;
      case 'warn': return LogLevel.WARN;
      case 'error': return LogLevel.ERROR;
      default: return LogLevel.INFO;
    }
  }

  private log(level: LogLevel, message: string, meta?: Record<string, any>): void {
    if (level < this.level) return;

    const timestamp = new Date().toISOString();
    const levelName = LogLevel[level];

    if (this.format === 'json') {
      console.log(JSON.stringify({
        timestamp,
        level: levelName,
        message,
        ...meta,
      }));
    } else {
      const metaStr = meta ? ` ${JSON.stringify(meta)}` : '';
      console.log(`[${timestamp}] ${levelName}: ${message}${metaStr}`);
    }
  }

  debug(message: string, meta?: Record<string, any>): void {
    this.log(LogLevel.DEBUG, message, meta);
  }

  info(message: string, meta?: Record<string, any>): void {
    this.log(LogLevel.INFO, message, meta);
  }

  warn(message: string, meta?: Record<string, any>): void {
    this.log(LogLevel.WARN, message, meta);
  }

  error(message: string, error?: Error, meta?: Record<string, any>): void {
    const errorMeta = error ? { error: error.message, stack: error.stack, ...meta } : meta;
    this.log(LogLevel.ERROR, message, errorMeta);
  }
}

export const createLogger = (level?: string, format?: string): Logger => {
  return new Logger(level, format);
};

export const getMemoryUsage = (): MemoryUsageInfo => {
  const usage = process.memoryUsage();
  return {
    rss: usage.rss,
    heapTotal: usage.heapTotal,
    heapUsed: usage.heapUsed,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
  };
};
