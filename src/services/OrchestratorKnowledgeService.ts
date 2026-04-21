import { readFile, readdir, mkdir, writeFile } from 'fs/promises';
import { basename, extname, join, resolve } from 'path';
import { createHash } from 'crypto';
import * as lancedb from '@lancedb/lancedb';
import { Index } from '@lancedb/lancedb';
import { Field, FixedSizeList, Float32, Int32, Schema, Utf8 } from 'apache-arrow';
import type { CollectiveKnowledgeCandidate, OrchestratorConfig } from '../models/types.js';
import { createLogger, Logger } from '../utils/logger.js';

interface KnowledgeDocument {
  id: number;
  topic: string;
  title: string;
  content: string;
  keywords: string[];
  type: 'document' | 'link' | 'snippet';
  url?: string;
  priority: number;
  sourceFile: string;
}

interface KnowledgeChunk {
  id: string;
  documentId: number;
  chunkIndex: number;
  title: string;
  topic: string;
  keywordsText: string;
  type: 'document' | 'link' | 'snippet';
  url: string;
  priority: number;
  sourceFile: string;
  chunkText: string;
  searchText: string;
}

interface EmbeddingResponse {
  data?: Array<{ embedding?: number[] }>;
}

interface HybridChunkScore {
  chunk: KnowledgeChunk;
  score: number;
  vectorRelevance?: number;
  ftsRelevance?: number;
  vectorRank?: number;
  ftsRank?: number;
}

interface KnowledgeChunkRow extends KnowledgeChunk, Record<string, unknown> {
  contentHash: string;
  vector: number[];
}

interface VectorManifest {
  schemaVersion: number;
  vectorDimensions: number;
  chunks: Record<string, string>;
}

const TABLE_NAME = 'knowledge_chunks';
const VECTOR_MANIFEST_FILE = 'knowledge_chunks.manifest.json';
const VECTOR_SCHEMA_VERSION = 1;
const CHUNK_SIZE = 1200;
const CHUNK_OVERLAP = 200;
const VECTOR_FETCH_MULTIPLIER = 3;
const RRF_K = 60;
const IGNORED_DIRECTORY_NAMES = new Set(['to_convert']);
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from', 'has', 'have', 'if', 'in', 'into',
  'is', 'it', 'its', 'of', 'on', 'or', 'that', 'the', 'their', 'then', 'there', 'these', 'they', 'this',
  'to', 'was', 'we', 'were', 'with', 'you', 'your'
]);

export class OrchestratorKnowledgeService {
  private readonly logger: Logger;
  private readonly config: OrchestratorConfig;
  private documents: KnowledgeDocument[] = [];
  private chunks: KnowledgeChunk[] = [];
  private chunkMap: Map<string, KnowledgeChunk> = new Map();
  private vectorDimensions: number | null = null;
  private db: Awaited<ReturnType<typeof lancedb.connect>> | null = null;
  private table: Awaited<ReturnType<Awaited<ReturnType<typeof lancedb.connect>>['openTable']>> | null = null;
  private vectorReady = false;

  constructor(config: OrchestratorConfig, logLevel?: string) {
    this.config = config;
    this.logger = createLogger(logLevel);
  }

  async loadFromDirectory(dirPath: string = this.config.knowledgeDir): Promise<void> {
    const resolvedPath = resolve(dirPath);
    const parsedDocuments = await this.importMarkdownDirectory(resolvedPath);

    this.documents = parsedDocuments.map((document, index) => ({
      ...document,
      id: index + 1,
    }));
    this.chunks = this.documents.flatMap((document) => this.chunkDocument(document));
    this.chunkMap = new Map(this.chunks.map((chunk) => [chunk.id, chunk]));
    this.vectorReady = false;
    this.vectorDimensions = null;
    this.table = null;

    if (this.config.knowledgeVectorEnabled && this.chunks.length > 0) {
      await this.buildVectorIndex();
    }
  }

  hasDocuments(): boolean {
    return this.documents.length > 0;
  }

  getDocumentCount(): number {
    return this.documents.length;
  }

  getChunkCount(): number {
    return this.chunks.length;
  }

  isVectorReady(): boolean {
    return this.vectorReady;
  }

  async findCandidates(query: string, maxResults?: number): Promise<CollectiveKnowledgeCandidate[]> {
    const limit = Math.max(1, Math.min(maxResults ?? this.config.knowledgeTopK, this.config.knowledgeTopK));

    if (this.vectorReady && this.table) {
      try {
        return await this.findHybridCandidates(query, limit);
      } catch (error) {
        this.logger.warn('Vector search failed, falling back to lexical orchestrator search', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return this.findLexicalCandidates(query, limit);
  }

  private async buildVectorIndex(): Promise<void> {
    await mkdir(resolve(this.config.knowledgeVectorDbDir), { recursive: true });
    this.db = await lancedb.connect(resolve(this.config.knowledgeVectorDbDir));
    const manifestPath = join(resolve(this.config.knowledgeVectorDbDir), VECTOR_MANIFEST_FILE);
    const existingManifest = await this.readVectorManifest(manifestPath);

    let tableExists = false;
    try {
      this.table = await this.db.openTable(TABLE_NAME);
      tableExists = true;
    } catch {
      tableExists = false;
    }

    const chunkHashes = new Map(this.chunks.map((chunk) => [chunk.id, this.buildChunkHash(chunk)]));

    if (!tableExists || !this.table || !existingManifest || existingManifest.schemaVersion !== VECTOR_SCHEMA_VERSION) {
      await this.rebuildVectorTable(chunkHashes, manifestPath);
      return;
    }

    this.vectorDimensions = existingManifest.vectorDimensions;

    const changedChunks = this.chunks.filter((chunk) => existingManifest.chunks[chunk.id] !== chunkHashes.get(chunk.id));
    const removedChunkIds = Object.keys(existingManifest.chunks).filter((chunkId) => !chunkHashes.has(chunkId));

    if (changedChunks.length > 0) {
      const embeddings = await this.embedTexts(changedChunks.map((chunk) => chunk.searchText));
      if (embeddings[0]?.length && this.vectorDimensions && embeddings[0].length !== this.vectorDimensions) {
        this.logger.warn('Embedding dimensions changed; rebuilding orchestrator vector table', {
          previousDimensions: this.vectorDimensions,
          nextDimensions: embeddings[0].length,
        });
        await this.rebuildVectorTable(chunkHashes, manifestPath);
        return;
      }

      const rows: KnowledgeChunkRow[] = changedChunks.map((chunk, index) => ({
        ...chunk,
        contentHash: chunkHashes.get(chunk.id)!,
        vector: embeddings[index]!,
      }));

      if (!this.vectorDimensions && embeddings[0]?.length) {
        this.vectorDimensions = embeddings[0].length;
      }

      await this.table
        .mergeInsert('id')
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .execute(rows);
    }

    if (removedChunkIds.length > 0) {
      for (const chunkIdBatch of this.chunkArray(removedChunkIds, 100)) {
        await this.table.delete(`id IN (${chunkIdBatch.map((chunkId) => this.quoteSqlString(chunkId)).join(', ')})`);
      }
    }

    await this.writeVectorManifest(manifestPath, {
      schemaVersion: VECTOR_SCHEMA_VERSION,
      vectorDimensions: this.vectorDimensions || existingManifest.vectorDimensions,
      chunks: Object.fromEntries(chunkHashes.entries()),
    });

    this.vectorReady = true;
    this.logger.info('Updated orchestrator vector index incrementally', {
      changedChunks: changedChunks.length,
      removedChunks: removedChunkIds.length,
      totalChunks: this.chunks.length,
    });
  }

  private async rebuildVectorTable(chunkHashes: Map<string, string>, manifestPath: string): Promise<void> {
    const embeddings = await this.embedTexts(this.chunks.map((chunk) => chunk.searchText));
    if (embeddings.length === 0 || embeddings[0]?.length === 0) {
      this.logger.warn('No embeddings returned for orchestrator knowledge graph; vector search disabled');
      return;
    }

    this.vectorDimensions = embeddings[0]!.length;

    const schema = new Schema([
      new Field('id', new Utf8()),
      new Field('documentId', new Int32()),
      new Field('chunkIndex', new Int32()),
      new Field('title', new Utf8()),
      new Field('topic', new Utf8()),
      new Field('keywordsText', new Utf8()),
      new Field('type', new Utf8()),
      new Field('url', new Utf8()),
      new Field('sourceFile', new Utf8()),
      new Field('priority', new Int32()),
      new Field('chunkText', new Utf8()),
      new Field('searchText', new Utf8()),
      new Field('contentHash', new Utf8()),
      new Field('vector', new FixedSizeList(this.vectorDimensions, new Field('item', new Float32()))),
    ]);

    const rows: KnowledgeChunkRow[] = this.chunks.map((chunk, index) => ({
      ...chunk,
      contentHash: chunkHashes.get(chunk.id)!,
      vector: embeddings[index]!,
    }));

    this.table = await this.db!.createTable(TABLE_NAME, rows, { mode: 'overwrite', schema });

    await this.table.createIndex('vector', {
      config: Index.hnswPq({
        distanceType: 'cosine',
        numPartitions: 1,
        numSubVectors: this.calculateNumSubVectors(this.vectorDimensions),
        m: 32,
        efConstruction: 400,
        maxIterations: 80,
        sampleRate: 512,
      }),
    });
    await this.table.createIndex('searchText', {
      config: Index.fts({ withPosition: true, language: 'English' }),
    });

    await this.writeVectorManifest(manifestPath, {
      schemaVersion: VECTOR_SCHEMA_VERSION,
      vectorDimensions: this.vectorDimensions,
      chunks: Object.fromEntries(chunkHashes.entries()),
    });

    this.vectorReady = true;
  }

  private buildChunkHash(chunk: KnowledgeChunk): string {
    return createHash('sha256')
      .update(JSON.stringify({
        title: chunk.title,
        topic: chunk.topic,
        keywordsText: chunk.keywordsText,
        type: chunk.type,
        url: chunk.url,
        priority: chunk.priority,
        sourceFile: chunk.sourceFile,
        chunkText: chunk.chunkText,
        searchText: chunk.searchText,
      }))
      .digest('hex');
  }

  private async readVectorManifest(filePath: string): Promise<VectorManifest | null> {
    try {
      const content = await readFile(filePath, 'utf-8');
      return JSON.parse(content) as VectorManifest;
    } catch {
      return null;
    }
  }

  private async writeVectorManifest(filePath: string, manifest: VectorManifest): Promise<void> {
    await writeFile(filePath, JSON.stringify(manifest, null, 2), 'utf-8');
  }

  private chunkArray<T>(values: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let index = 0; index < values.length; index += size) {
      chunks.push(values.slice(index, index + size));
    }
    return chunks;
  }

  private quoteSqlString(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
  }

  private calculateNumSubVectors(dimensions: number): number {
    for (const candidate of [96, 64, 48, 32, 24, 16, 12, 8, 6, 4]) {
      if (dimensions % candidate === 0) {
        return candidate;
      }
    }

    for (let candidate = Math.min(dimensions, 32); candidate >= 2; candidate -= 1) {
      if (dimensions % candidate === 0) {
        return candidate;
      }
    }

    return 1;
  }

  private async embedTexts(texts: string[]): Promise<number[][]> {
    const results: number[][] = [];
    for (let index = 0; index < texts.length; index += this.config.embeddingBatchSize) {
      const batch = texts.slice(index, index + this.config.embeddingBatchSize);
      const response = await fetch(this.buildEmbeddingsUrl(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.embeddingApiKey}`,
        },
        body: JSON.stringify({
          model: this.config.embeddingModel,
          input: batch,
        }),
      });

      if (!response.ok) {
        throw new Error(`Embedding request failed (${response.status} ${response.statusText})`);
      }

      const payload = await response.json() as EmbeddingResponse;
      const embeddings = payload.data?.map((item) => item.embedding || []) || [];
      if (embeddings.length !== batch.length) {
        throw new Error(`Embedding response count mismatch: expected ${batch.length}, received ${embeddings.length}`);
      }

      results.push(...embeddings);
    }

    return results;
  }

  private buildEmbeddingsUrl(): string {
    return `${this.config.embeddingApiBaseUrl.replace(/\/$/, '')}/embeddings`;
  }

  private async findHybridCandidates(query: string, maxResults: number): Promise<CollectiveKnowledgeCandidate[]> {
    if (!this.table) {
      return this.findLexicalCandidates(query, maxResults);
    }

    const [queryEmbedding] = await this.embedTexts([query]);
    if (!queryEmbedding) {
      return this.findLexicalCandidates(query, maxResults);
    }

    const fetchLimit = Math.max(maxResults, this.config.knowledgeTopK) * VECTOR_FETCH_MULTIPLIER;
    const [vectorRows, ftsRows] = await Promise.all([
      this.table.search(queryEmbedding).limit(fetchLimit).toArray(),
      this.table.search(query, 'fts').limit(fetchLimit).toArray(),
    ]);

    const fusedChunks = this.fuseChunkResults(query, vectorRows as Array<Record<string, unknown>>, ftsRows as Array<Record<string, unknown>>);
    if (fusedChunks.length === 0) {
      return this.findLexicalCandidates(query, maxResults);
    }

    return this.aggregateChunkMatches(query, fusedChunks, maxResults);
  }

  private fuseChunkResults(
    query: string,
    vectorRows: Array<Record<string, unknown>>,
    ftsRows: Array<Record<string, unknown>>,
  ): HybridChunkScore[] {
    const scores = new Map<string, HybridChunkScore>();
    const queryTokens = this.extractTokens(query);
    const maxFtsScore = ftsRows.reduce((max, row) => {
      const score = this.extractNumericField(row, ['_score', 'score']);
      return score !== undefined ? Math.max(max, score) : max;
    }, 0);

    vectorRows.forEach((row, index) => {
      const chunk = this.resolveChunkFromRow(row);
      if (!chunk) {
        return;
      }

      const vectorRelevance = this.computeVectorRelevance(row);
      if (vectorRelevance < this.config.knowledgeOnlyIncludeOver) {
        return;
      }

      const entry = scores.get(chunk.id) || { chunk, score: 0 };
      entry.vectorRank = index + 1;
      entry.vectorRelevance = vectorRelevance;
      entry.score += vectorRelevance * 0.7;
      entry.score += 0.15 / (RRF_K + index + 1);
      entry.score += this.calculateMetadataBoost(chunk, queryTokens);
      scores.set(chunk.id, entry);
    });

    ftsRows.forEach((row, index) => {
      const chunk = this.resolveChunkFromRow(row);
      if (!chunk) {
        return;
      }

      const ftsRelevance = this.computeFtsRelevance(row, maxFtsScore);
      const entry = scores.get(chunk.id) || { chunk, score: 0 };
      entry.ftsRank = index + 1;
      entry.ftsRelevance = ftsRelevance;
      entry.score += ftsRelevance * 0.3;
      entry.score += 0.1 / (RRF_K + index + 1);
      entry.score += this.calculateMetadataBoost(chunk, queryTokens) * 0.5;
      scores.set(chunk.id, entry);
    });

    return Array.from(scores.values())
      .filter((entry) => entry.score >= this.config.knowledgeOnlyIncludeOver)
      .sort((left, right) => right.score - left.score);
  }

  private computeVectorRelevance(row: Record<string, unknown>): number {
    const distance = this.extractNumericField(row, ['_distance', 'distance']);
    if (distance === undefined) {
      return 0;
    }

    return 1 / (1 + Math.max(0, distance));
  }

  private computeFtsRelevance(row: Record<string, unknown>, maxScore: number): number {
    const score = this.extractNumericField(row, ['_score', 'score']);
    if (score === undefined || maxScore <= 0) {
      return 0;
    }

    return Math.max(0, Math.min(1, score / maxScore));
  }

  private extractNumericField(row: Record<string, unknown>, keys: string[]): number | undefined {
    for (const key of keys) {
      const value = row[key];
      if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
      }
    }

    return undefined;
  }

  private calculateMetadataBoost(chunk: KnowledgeChunk, queryTokens: string[]): number {
    let boost = 0;
    const title = chunk.title.toLowerCase();
    const topic = chunk.topic.toLowerCase();
    const keywords = chunk.keywordsText.toLowerCase();

    for (const token of queryTokens) {
      if (title.includes(token)) {
        boost += 0.02;
      }
      if (topic.includes(token)) {
        boost += 0.015;
      }
      if (keywords.includes(token)) {
        boost += 0.0125;
      }
    }

    return boost + Math.max(0, chunk.priority) * 0.002;
  }

  private resolveChunkFromRow(row: Record<string, unknown>): KnowledgeChunk | undefined {
    const chunkId = typeof row.id === 'string' ? row.id : undefined;
    return chunkId ? this.chunkMap.get(chunkId) : undefined;
  }

  private aggregateChunkMatches(query: string, scoredChunks: HybridChunkScore[], maxResults: number): CollectiveKnowledgeCandidate[] {
    const queryTokens = this.extractTokens(query);
    const documentScores = new Map<number, {
      document: KnowledgeDocument;
      score: number;
      matchedKeywords: Set<string>;
      bestChunk: KnowledgeChunk;
      chunkHits: number;
    }>();

    for (const entry of scoredChunks) {
      const document = this.documents.find((candidate) => candidate.id === entry.chunk.documentId);
      if (!document) {
        continue;
      }

      const matchedKeywords = this.matchQueryTokens(document, queryTokens);
      const existing = documentScores.get(document.id);
      if (!existing) {
        documentScores.set(document.id, {
          document,
          score: entry.score,
          matchedKeywords: new Set(matchedKeywords),
          bestChunk: entry.chunk,
          chunkHits: 1,
        });
        continue;
      }

      existing.score += entry.score * 0.5;
      existing.chunkHits += 1;
      if (entry.score > existing.score) {
        existing.bestChunk = entry.chunk;
      }
      matchedKeywords.forEach((keyword) => existing.matchedKeywords.add(keyword));
    }

    return Array.from(documentScores.values())
      .map((entry) => ({
        ...entry,
        score: Math.min(1, entry.score + entry.chunkHits * 0.01),
      }))
      .filter((entry) => entry.score >= this.config.knowledgeOnlyIncludeOver)
      .sort((left, right) => right.score - left.score)
      .slice(0, maxResults)
      .map(({ document, score, matchedKeywords, bestChunk }) => ({
        id: document.id,
        title: document.title,
        topic: document.topic,
        type: document.type,
        url: document.url,
        relevanceScore: Number.parseFloat(score.toFixed(4)),
        matchedKeywords: Array.from(matchedKeywords),
        preview: this.buildPreview(bestChunk.chunkText, 220),
        excerpt: this.buildPreview(bestChunk.chunkText, 700),
      }));
  }

  private findLexicalCandidates(query: string, maxResults: number): CollectiveKnowledgeCandidate[] {
    const queryTokens = this.extractTokens(query);
    if (queryTokens.length === 0) {
      return [];
    }

    return this.documents
      .map((document) => this.scoreDocument(document, queryTokens))
      .filter((result): result is { document: KnowledgeDocument; score: number; matchedKeywords: string[] } => !!result)
      .sort((left, right) => right.score - left.score)
      .slice(0, maxResults)
      .map(({ document, score, matchedKeywords }) => ({
        id: document.id,
        title: document.title,
        topic: document.topic,
        type: document.type,
        url: document.url,
        relevanceScore: score,
        matchedKeywords,
        preview: this.buildPreview(document.content, 220),
        excerpt: this.buildPreview(document.content, 700),
      }));
  }

  private chunkDocument(document: KnowledgeDocument): KnowledgeChunk[] {
    const paragraphs = document.content
      .split(/\n\s*\n/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean);

    const rawChunks: string[] = [];
    let current = '';

    for (const paragraph of paragraphs) {
      if (!current) {
        current = paragraph;
        continue;
      }

      if (`${current}\n\n${paragraph}`.length <= CHUNK_SIZE) {
        current = `${current}\n\n${paragraph}`;
        continue;
      }

      rawChunks.push(current);
      current = this.buildOverlappedChunk(current, paragraph);
    }

    if (current) {
      rawChunks.push(current);
    }

    if (rawChunks.length === 0) {
      rawChunks.push(document.content.trim());
    }

    return rawChunks.map((chunkText, index) => {
      const keywordsText = document.keywords.join(', ');
      const searchText = [
        `Title: ${document.title}`,
        `Topic: ${document.topic}`,
        keywordsText ? `Keywords: ${keywordsText}` : '',
        `Type: ${document.type}`,
        '',
        chunkText,
      ].filter(Boolean).join('\n');

      return {
        id: `${document.id}:${index}`,
        documentId: document.id,
        chunkIndex: index,
        title: document.title,
        topic: document.topic,
        keywordsText,
        type: document.type,
        url: document.url || '',
        priority: document.priority,
        sourceFile: document.sourceFile,
        chunkText,
        searchText,
      };
    });
  }

  private buildOverlappedChunk(previousChunk: string, nextParagraph: string): string {
    const overlap = previousChunk.slice(Math.max(0, previousChunk.length - CHUNK_OVERLAP)).trim();
    return `${overlap}\n\n${nextParagraph}`.trim();
  }

  private async importMarkdownDirectory(dirPath: string): Promise<Omit<KnowledgeDocument, 'id'>[]> {
    const results: Omit<KnowledgeDocument, 'id'>[] = [];

    try {
      const entries = await readdir(dirPath, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = join(dirPath, entry.name);

        if (entry.isDirectory()) {
          if (IGNORED_DIRECTORY_NAMES.has(entry.name)) {
            continue;
          }
          results.push(...await this.importMarkdownDirectory(fullPath));
          continue;
        }

        if (!entry.isFile() || extname(entry.name).toLowerCase() !== '.md' || entry.name.toLowerCase() === 'readme.md') {
          continue;
        }

        const parsed = await this.parseMarkdownFile(fullPath);
        if (parsed) {
          results.push(parsed);
        }
      }
    } catch {
      return [];
    }

    return results;
  }

  private async parseMarkdownFile(filePath: string): Promise<Omit<KnowledgeDocument, 'id'> | null> {
    try {
      const content = await readFile(filePath, 'utf-8');
      const fileName = basename(filePath);
      const frontmatterMatch = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/);

      if (frontmatterMatch && frontmatterMatch[1] && frontmatterMatch[2]) {
        const metadata = this.parseMetadataBlock(frontmatterMatch[1]);
        const bodyContent = frontmatterMatch[2].trim();
        const title = metadata.title || this.extractTitle(bodyContent, fileName);
        return this.buildDocument(metadata, title, bodyContent, fileName);
      }

      const title = this.extractTitle(content, fileName);
      const metadata = this.parseInlineMetadata(content);
      const bodyContent = this.stripInlineMetadata(content, metadata);
      return this.buildDocument(metadata, title, bodyContent, fileName);
    } catch {
      return null;
    }
  }

  private buildDocument(metadata: Record<string, string>, title: string, content: string, sourceFile: string): Omit<KnowledgeDocument, 'id'> {
    return {
      topic: metadata.topic || 'general',
      title: title || 'Untitled',
      content,
      keywords: this.parseKeywords(metadata.keywords),
      type: (metadata.type as 'document' | 'link' | 'snippet') || 'document',
      url: metadata.url,
      priority: Number.parseInt(metadata.priority || '5', 10),
      sourceFile,
    };
  }

  private parseMetadataBlock(input: string): Record<string, string> {
    const metadata: Record<string, string> = {};
    for (const line of input.split('\n')) {
      const match = line.match(/^([^:]+):\s*(.+)$/);
      if (match && match[1] && match[2]) {
        metadata[match[1].trim().toLowerCase()] = match[2].trim();
      }
    }
    return metadata;
  }

  private parseInlineMetadata(content: string): Record<string, string> {
    const metadata: Record<string, string> = {};
    const metaRegex = /\*\*([^:]+):\*\*\s*(.+?)(?=\n\n|\n\*\*|$)/g;
    let match: RegExpExecArray | null;
    while ((match = metaRegex.exec(content)) !== null) {
      if (match[1] && match[2]) {
        metadata[match[1].trim().toLowerCase()] = match[2].trim();
      }
    }
    return metadata;
  }

  private stripInlineMetadata(content: string, metadata: Record<string, string>): string {
    let bodyContent = content;
    for (const [key, value] of Object.entries(metadata)) {
      bodyContent = bodyContent.split(`**${key}:** ${value}`).join('');
    }
    return bodyContent
      .replace(/^#\s+.+$/m, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  private extractTitle(content: string, fallbackFileName: string): string {
    const headingMatch = content.match(/^#\s+(.+)$/m);
    return headingMatch?.[1]?.trim() || fallbackFileName.replace(/\.md$/i, '');
  }

  private parseKeywords(rawKeywords?: string): string[] {
    if (!rawKeywords) {
      return [];
    }

    return rawKeywords.split(',').map((keyword) => keyword.trim()).filter(Boolean);
  }

  private extractTokens(input: string): string[] {
    return input
      .toLowerCase()
      .replace(/<[^>]+>/g, ' ')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
  }

  private matchQueryTokens(document: KnowledgeDocument, queryTokens: string[]): string[] {
    const searchable = `${document.title} ${document.topic} ${document.keywords.join(' ')} ${document.content}`.toLowerCase();
    return queryTokens.filter((token) => searchable.includes(token));
  }

  private scoreDocument(document: KnowledgeDocument, queryTokens: string[]): { document: KnowledgeDocument; score: number; matchedKeywords: string[] } | null {
    let score = 0;
    const matchedKeywords = new Set<string>();
    const title = document.title.toLowerCase();
    const topic = document.topic.toLowerCase();
    const keywords = document.keywords.map((keyword) => keyword.toLowerCase());
    const content = document.content.toLowerCase();

    for (const token of queryTokens) {
      if (title.includes(token)) {
        score += 3.5;
        matchedKeywords.add(token);
      }
      if (topic.includes(token)) {
        score += 2.5;
        matchedKeywords.add(token);
      }
      if (keywords.some((keyword) => keyword.includes(token))) {
        score += 2;
        matchedKeywords.add(token);
      }
      if (content.includes(token)) {
        score += 0.75;
        matchedKeywords.add(token);
      }
    }

    if (matchedKeywords.size === 0) {
      return null;
    }

    score += Math.max(0, document.priority) * 0.1;

    return {
      document,
      score: Number.parseFloat(score.toFixed(2)),
      matchedKeywords: Array.from(matchedKeywords),
    };
  }

  private buildPreview(content: string, maxLength: number): string {
    const normalized = content.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLength) {
      return normalized;
    }

    return `${normalized.slice(0, maxLength - 3).trimEnd()}...`;
  }
}
