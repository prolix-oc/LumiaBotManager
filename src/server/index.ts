import express, { Request, Response, NextFunction } from 'express';
import { createServer } from 'http';
import { loadConfig, validateConfig } from '../utils/config.js';
import { createLogger, getMemoryUsage } from '../utils/logger.js';
import { BotRegistry } from '../services/BotRegistry.js';
import { OrchestratorKnowledgeService } from '../services/OrchestratorKnowledgeService.js';
import { ResponseCoordinator } from '../services/ResponseCoordinator.js';
import { StateStore } from '../services/StateStore.js';
import { WebSocketManager } from '../services/WebSocketManager.js';
import { setupRoutes } from './routes.js';
import { HealthStatus } from '../models/types.js';

const config = loadConfig();
validateConfig(config);

const logger = createLogger(process.env.LOG_LEVEL, process.env.LOG_FORMAT);
const botRegistry = new BotRegistry(process.env.LOG_LEVEL);
const stateStore = new StateStore();
const orchestratorKnowledgeService = new OrchestratorKnowledgeService(config, process.env.LOG_LEVEL);
const coordinator = new ResponseCoordinator(
  {
    councilFamilyName: config.councilFamilyName,
    maxResponseTurns: config.maxResponseTurns,
    responseTimeoutMs: config.responseTimeoutMs,
    responseLeaseMs: config.responseLeaseMs,
    banterCooldownMs: config.banterCooldownMs,
    sessionInactivityMs: config.sessionInactivityMs,
    silencePassLimit: config.silencePassLimit,
    impulseSpeakThreshold: config.impulseSpeakThreshold,
    enableBanterSystem: config.enableBanterSystem,
    enableResponseCap: config.enableResponseCap,
    enableCrossGuildDetection: config.enableCrossGuildDetection,
  },
  botRegistry,
  process.env.LOG_LEVEL,
  stateStore
);

if (config.knowledgeEnabled) {
  await orchestratorKnowledgeService.loadFromDirectory(config.knowledgeDir);
  logger.info('Loaded orchestrator knowledge graph documents', {
    directory: config.knowledgeDir,
    documentCount: orchestratorKnowledgeService.getDocumentCount(),
    chunkCount: orchestratorKnowledgeService.getChunkCount(),
    vectorEnabled: config.knowledgeVectorEnabled,
    vectorReady: orchestratorKnowledgeService.isVectorReady(),
  });
} else {
  logger.info('Orchestrator-side knowledge graph disabled');
}

const app = express();
const server = createServer(app);

const wsManager = new WebSocketManager(
  server,
  botRegistry,
  coordinator,
  orchestratorKnowledgeService,
  stateStore,
  config.responseLeaseMs,
  config.wsHeartbeatIntervalMs,
  process.env.LOG_LEVEL
);

app.use(express.json());

app.use((req: Request, res: Response, next: NextFunction) => {
  logger.debug(`${req.method} ${req.path}`, {
    ip: req.ip,
    userAgent: req.get('user-agent'),
  });
  next();
});

const apiKeyAuth = (req: Request, res: Response, next: NextFunction) => {
  const apiKey = req.headers['x-api-key'] || req.headers['authorization']?.toString().replace('Bearer ', '');
  
  if (!apiKey || apiKey !== config.apiKey) {
    logger.warn('Unauthorized API request', { ip: req.ip });
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  next();
};

setupRoutes(app, botRegistry, coordinator, wsManager, apiKeyAuth);

app.get('/health', (req: Request, res: Response) => {
  const health: HealthStatus = {
    status: 'healthy',
    uptime: process.uptime(),
    connectedBots: botRegistry.getOnlineBots().length,
    activeSessions: coordinator.getActiveSessions().length,
    memoryUsage: getMemoryUsage(),
    timestamp: new Date(),
  };

  res.json(health);
});

app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  logger.error('Unhandled error', err, {
    path: req.path,
    method: req.method,
  });
  
  res.status(500).json({
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : undefined,
  });
});

const PORT = config.port;
const HOST = config.host;

server.listen(PORT, HOST, () => {
  logger.info(`${config.councilFamilyName || 'Lumia'} Orchestrator server started`, {
    port: PORT,
    host: HOST,
    environment: process.env.NODE_ENV,
    councilFamilyName: config.councilFamilyName || undefined,
  });
});

process.on('SIGTERM', () => {
  logger.info('SIGTERM received, shutting down gracefully');
  
  wsManager.stop();
  server.close(() => {
    logger.info('Server closed');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  logger.info('SIGINT received, shutting down gracefully');
  
  wsManager.stop();
  server.close(() => {
    logger.info('Server closed');
    process.exit(0);
  });
});

export { app, server, botRegistry, coordinator, wsManager };
