import { InMemoryStorage } from '@orbit/storage';
import type { Job } from 'bullmq';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __setStorageForTests,
  type DocumentIngestJob,
  documentIngestProcessor,
} from './document-ingest.js';

const deps = vi.hoisted(() => ({
  embed: vi.fn(),
  add: vi.fn(),
  broadcast: vi.fn(),
  recordUsage: vi.fn(),
  withTenant: vi.fn(),
  pending: { size: 0, enqueueAll: async () => ({ enqueued: 0, failed: [] }) },
}));
vi.mock('@orbit/db', () => ({
  withTenant: deps.withTenant,
  broadcastEvent: deps.broadcast,
  recordUsage: deps.recordUsage,
  EMPTY_PENDING_DELIVERIES: deps.pending,
  Prisma: { sql: vi.fn(), join: vi.fn() },
}));
vi.mock('@orbit/llm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@orbit/llm')>()),
  createGateway: () => ({ embed: deps.embed }),
}));
vi.mock('../queues.js', () => ({ getQueue: () => ({ add: deps.add }) }));
vi.mock('../logger.js', () => {
  const log = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { logger: { ...log, child: () => log } };
});

const kb = {
  id: 'kb',
  projectId: 'project',
  chunkSize: 100,
  chunkOverlap: 0,
  chunkStrategy: 'fixed',
  dimensions: 1536,
  embeddingModel: 'embed',
};
const document = {
  id: 'doc',
  name: 'notes.txt',
  knowledgeBase: kb,
  knowledgeBaseId: kb.id,
  storageKey: 'notes.txt',
  mimeType: 'text/plain',
  sizeBytes: null,
};
const job = {
  id: 'doc_doc',
  data: { documentId: document.id, tenantId: 'tid' },
} as Job<DocumentIngestJob>;
const storage = new InMemoryStorage();
const tx = {
  document: { findFirst: vi.fn(), updateMany: vi.fn(), updateManyAndReturn: vi.fn() },
  webhookDelivery: { findMany: vi.fn() },
  documentChunk: { deleteMany: vi.fn() },
  $executeRaw: vi.fn(),
};

beforeEach(async () => {
  vi.resetAllMocks();
  __setStorageForTests(storage);
  await storage.put(document.storageKey, Buffer.from('abc'), { contentType: 'text/plain' });
  deps.withTenant.mockImplementation((_tenant, callback) => callback(tx));
  deps.broadcast.mockResolvedValue({ pending: deps.pending });
  tx.document.findFirst.mockResolvedValue(document);
  tx.webhookDelivery.findMany.mockResolvedValue([]);
  tx.document.updateMany.mockResolvedValue({ count: 1 });
  tx.document.updateManyAndReturn.mockResolvedValue([document]);
  deps.embed.mockImplementation((_alias: string, input: string[]) => embeddingBatch(input));
});

function embeddingBatch(input: string[], provider = 'openai-embed', model = 'actual-model') {
  return {
    embeddings: input.map(() => Array(kb.dimensions).fill(0.1)),
    provider,
    model,
    usage: { inputTokens: input.length },
  };
}

describe('documentIngestProcessor', () => {
  it('提交后的重投只用原投递 ID 补通知，避免重复嵌入或计费', async () => {
    tx.document.updateMany.mockResolvedValue({ count: 0 });
    tx.webhookDelivery.findMany.mockResolvedValue([{ id: 'delivery' }]);
    await documentIngestProcessor(job);

    expect(tx.document.updateMany.mock.calls[0]?.[0].where).toMatchObject({
      id: document.id,
      tenantId: 'tid',
      status: { in: ['PENDING', 'PROCESSING', 'FAILED'] },
    });
    expect(deps.embed).not.toHaveBeenCalled();
    expect(deps.recordUsage).not.toHaveBeenCalled();
    expect(deps.broadcast).not.toHaveBeenCalled();
    expect(tx.webhookDelivery.findMany.mock.calls[0]?.[0].where).toMatchObject({
      tenantId: 'tid',
      event: 'document.indexed',
      status: 'PENDING',
      attempts: 0,
      payload: { path: ['idempotencyKey'], equals: 'document:doc:indexed' },
    });
    expect(deps.add).toHaveBeenCalledWith(
      'deliver',
      { deliveryId: 'delivery', tenantId: 'tid' },
      { jobId: 'wh_delivery' },
    );
  });

  it.each([
    ['openai-embed', 'openai'],
    ['openai-compat', 'openai_compat'],
    ['google', 'google'],
  ])('可重试的 %s 文档会索引并按 %s 价目记账', async (provider, priceProvider) => {
    deps.embed.mockImplementation((_alias, batch) => embeddingBatch(batch, provider));
    await documentIngestProcessor(job);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(deps.recordUsage).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ model: 'actual-model', provider: priceProvider, quantity: 1 }),
    );
    expect(deps.broadcast).toHaveBeenCalledWith(
      tx,
      'tid',
      expect.objectContaining({ event: 'document.indexed' }),
    );
  });

  it('重叠执行遇到已经提交的索引时不会再次替换 chunks 或发事件', async () => {
    tx.document.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await documentIngestProcessor(job);
    expect(tx.document.updateMany.mock.calls[1]?.[0].where.status.in).not.toContain('READY');
    expect(tx.documentChunk.deleteMany).not.toHaveBeenCalled();
    expect(deps.broadcast).not.toHaveBeenCalled();
    expect(deps.recordUsage).not.toHaveBeenCalled();
  });

  it.each([
    ['openai-embed', 'another-model'],
    ['google', 'actual-model'],
  ])('批次切换到 %s/%s 时拒绝写入混合向量空间', async (provider, model) => {
    await storage.put(document.storageKey, Buffer.from('x'.repeat(20_000)), {
      contentType: 'text/plain',
    });
    deps.embed.mockImplementationOnce((_alias, batch) => embeddingBatch(batch));
    deps.embed.mockImplementation((_alias, batch) => embeddingBatch(batch, provider, model));

    await expect(documentIngestProcessor(job)).rejects.toThrow(/嵌入模型在批次间发生变化/);
    expect(deps.embed).toHaveBeenCalledTimes(2);
    expect(tx.documentChunk.deleteMany).not.toHaveBeenCalled();
    expect(deps.recordUsage).not.toHaveBeenCalled();
    expect(deps.broadcast).toHaveBeenCalledWith(
      tx,
      'tid',
      expect.objectContaining({ event: 'document.failed' }),
    );
  });

  it('首批内部出现维度错误就停止请求下一批，且不会覆盖其他任务提交的 READY', async () => {
    await storage.put(document.storageKey, Buffer.from('x'.repeat(20_000)), {
      contentType: 'text/plain',
    });
    deps.embed.mockImplementation((_alias: string, batch: string[]) => ({
      embeddings: batch.map((_, i) => Array(i === 1 ? 3 : kb.dimensions).fill(0.1)),
    }));
    tx.document.updateManyAndReturn.mockResolvedValue([]);

    await expect(documentIngestProcessor(job)).rejects.toThrow(/第 2 个向量维度不一致/);
    expect(deps.embed).toHaveBeenCalledTimes(1);
    expect(tx.document.updateManyAndReturn.mock.calls[0]?.[0].where).toEqual({
      id: document.id,
      tenantId: 'tid',
      status: 'PROCESSING',
    });
    expect(deps.broadcast).not.toHaveBeenCalled();
    expect(tx.documentChunk.deleteMany).not.toHaveBeenCalled();
  });
});
