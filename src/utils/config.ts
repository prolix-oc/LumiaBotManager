import { config } from 'dotenv';
import { OrchestratorConfig } from '../models/types.js';

config();

export function loadConfig(): OrchestratorConfig {
  return {
    port: parseInt(process.env.PORT || '3000', 10),
    host: process.env.HOST || '0.0.0.0',
    apiKey: process.env.API_KEY || '',
    councilFamilyName: process.env.COUNCIL_FAMILY_NAME || '',
    knowledgeEnabled: process.env.KNOWLEDGE_GRAPH_ENABLED !== 'false',
    knowledgeDir: process.env.KNOWLEDGE_GRAPH_DIR || './knowledge_documents',
    knowledgeTopK: parseInt(process.env.KNOWLEDGE_GRAPH_TOP_K || '8', 10),
    knowledgeOnlyIncludeOver: parseFloat(process.env.KNOWLEDGE_ONLY_INCLUDE_OVER || '0'),
    knowledgeVectorEnabled: process.env.KNOWLEDGE_VECTOR_ENABLED === 'true',
    knowledgeVectorDbDir: process.env.KNOWLEDGE_VECTOR_DB_DIR || './data/lancedb',
    embeddingApiBaseUrl: process.env.KNOWLEDGE_VECTOR_EMBEDDING_BASE_URL || '',
    embeddingApiKey: process.env.KNOWLEDGE_VECTOR_EMBEDDING_API_KEY || '',
    embeddingModel: process.env.KNOWLEDGE_VECTOR_EMBEDDING_MODEL || '',
    embeddingBatchSize: parseInt(process.env.KNOWLEDGE_VECTOR_EMBEDDING_BATCH_SIZE || '20', 10),
    maxResponseTurns: parseInt(process.env.MAX_RESPONSE_TURNS || '5', 10),
    responseTimeoutMs: parseInt(process.env.RESPONSE_TIMEOUT_MS || '30000', 10),
    responseLeaseMs: parseInt(process.env.RESPONSE_LEASE_MS || '15000', 10),
    banterCooldownMs: parseInt(process.env.BANTER_COOLDOWN_MS || '5000', 10),
    wsHeartbeatIntervalMs: parseInt(process.env.WS_HEARTBEAT_INTERVAL_MS || '30000', 10),
    sessionInactivityMs: parseInt(process.env.SESSION_INACTIVITY_MS || '180000', 10),
    silencePassLimit: parseInt(process.env.SILENCE_PASS_LIMIT || '1', 10),
    impulseSpeakThreshold: parseFloat(process.env.IMPULSE_SPEAK_THRESHOLD || '0.55'),
    enableBanterSystem: process.env.ENABLE_BANTER_SYSTEM !== 'false',
    enableResponseCap: process.env.ENABLE_RESPONSE_CAP !== 'false',
    enableCrossGuildDetection: process.env.ENABLE_CROSS_GUILD_DETECTION !== 'false',
  };
}

export function validateConfig(cfg: OrchestratorConfig): void {
  if (!cfg.apiKey || cfg.apiKey.length < 16) {
    throw new Error('API_KEY must be at least 16 characters long');
  }

  if (!cfg.knowledgeDir || cfg.knowledgeDir.trim().length === 0) {
    throw new Error('KNOWLEDGE_GRAPH_DIR must not be empty');
  }

  if (cfg.knowledgeTopK < 1 || cfg.knowledgeTopK > 50) {
    throw new Error('KNOWLEDGE_GRAPH_TOP_K must be between 1 and 50');
  }

  if (Number.isNaN(cfg.knowledgeOnlyIncludeOver) || cfg.knowledgeOnlyIncludeOver < 0 || cfg.knowledgeOnlyIncludeOver > 1) {
    throw new Error('KNOWLEDGE_ONLY_INCLUDE_OVER must be between 0 and 1');
  }

  if (cfg.embeddingBatchSize < 1 || cfg.embeddingBatchSize > 512) {
    throw new Error('KNOWLEDGE_VECTOR_EMBEDDING_BATCH_SIZE must be between 1 and 512');
  }

  if (cfg.knowledgeVectorEnabled) {
    if (!cfg.embeddingApiBaseUrl || !cfg.embeddingApiKey || !cfg.embeddingModel) {
      throw new Error('KNOWLEDGE_VECTOR_ENABLED requires KNOWLEDGE_VECTOR_EMBEDDING_BASE_URL, KNOWLEDGE_VECTOR_EMBEDDING_API_KEY, and KNOWLEDGE_VECTOR_EMBEDDING_MODEL');
    }

    if (!cfg.knowledgeVectorDbDir || cfg.knowledgeVectorDbDir.trim().length === 0) {
      throw new Error('KNOWLEDGE_VECTOR_DB_DIR must not be empty when KNOWLEDGE_VECTOR_ENABLED=true');
    }
  }
  
  if (cfg.maxResponseTurns < 1 || cfg.maxResponseTurns > 20) {
    throw new Error('MAX_RESPONSE_TURNS must be between 1 and 20');
  }
  
  if (cfg.responseTimeoutMs < 5000 || cfg.responseTimeoutMs > 120000) {
    throw new Error('RESPONSE_TIMEOUT_MS must be between 5000 and 120000');
  }

  if (cfg.responseLeaseMs < 3000 || cfg.responseLeaseMs >= cfg.responseTimeoutMs) {
    throw new Error('RESPONSE_LEASE_MS must be at least 3000 and less than RESPONSE_TIMEOUT_MS');
  }

  if (cfg.sessionInactivityMs < 10000 || cfg.sessionInactivityMs > 3600000) {
    throw new Error('SESSION_INACTIVITY_MS must be between 10000 and 3600000');
  }

  if (cfg.silencePassLimit < 1 || cfg.silencePassLimit > 5) {
    throw new Error('SILENCE_PASS_LIMIT must be between 1 and 5');
  }

  if (Number.isNaN(cfg.impulseSpeakThreshold) || cfg.impulseSpeakThreshold < 0 || cfg.impulseSpeakThreshold > 1.5) {
    throw new Error('IMPULSE_SPEAK_THRESHOLD must be between 0 and 1.5');
  }
}
