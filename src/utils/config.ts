import { config } from 'dotenv';
import { OrchestratorConfig } from '../models/types.js';

config();

export function loadConfig(): OrchestratorConfig {
  return {
    port: parseInt(process.env.PORT || '3000', 10),
    host: process.env.HOST || '0.0.0.0',
    apiKey: process.env.API_KEY || '',
    maxResponseTurns: parseInt(process.env.MAX_RESPONSE_TURNS || '5', 10),
    responseTimeoutMs: parseInt(process.env.RESPONSE_TIMEOUT_MS || '30000', 10),
    banterCooldownMs: parseInt(process.env.BANTER_COOLDOWN_MS || '5000', 10),
    wsHeartbeatIntervalMs: parseInt(process.env.WS_HEARTBEAT_INTERVAL_MS || '30000', 10),
    enableBanterSystem: process.env.ENABLE_BANTER_SYSTEM !== 'false',
    enableResponseCap: process.env.ENABLE_RESPONSE_CAP !== 'false',
    enableCrossGuildDetection: process.env.ENABLE_CROSS_GUILD_DETECTION !== 'false',
  };
}

export function validateConfig(cfg: OrchestratorConfig): void {
  if (!cfg.apiKey || cfg.apiKey.length < 16) {
    throw new Error('API_KEY must be at least 16 characters long');
  }
  
  if (cfg.maxResponseTurns < 1 || cfg.maxResponseTurns > 20) {
    throw new Error('MAX_RESPONSE_TURNS must be between 1 and 20');
  }
  
  if (cfg.responseTimeoutMs < 5000 || cfg.responseTimeoutMs > 120000) {
    throw new Error('RESPONSE_TIMEOUT_MS must be between 5000 and 120000');
  }
}
