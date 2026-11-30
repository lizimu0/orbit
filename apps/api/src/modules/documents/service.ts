import { createHash } from 'node:crypto';
import { QUEUE_NAMES } from '@orbit/config';
import { type TenantTx, withTenant } from '@orbit/db';
import { buildObjectKey, safeExtension } from '@orbit/storage';
import { AppError, NotFoundError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { getQueue } from '../../lib/queue.js';
import { getStorage, MAX_UPLOAD_BYTES } from '../../lib/storage.js';

/**
 * 文档上传服务。
 *
 * 流程（同步部分，耗时操作交给 worker）：
 *   1. 校验知识库归属与配额
 *   2. 算 sha256 查重（同 KB 内相同内容直接返回已有文档，省一次解析与嵌入）
 *   3. 写入对象存储
 *   4. 建 document 记录（status=PENDING）
 *   5. 入队 document-ingest
 *
 * 为什么查重在存储之前：相同文件重复上传时，连存储写入和排队都省了。
 */

export interface UploadResult {
  documentId: string;
  /** true 表示命中去重，返回的是已存在的文档，未重新入队 */
  deduplicated: boolean;
  status: string;
}

interface KnowledgeBaseRow {
  projectId: string;
}

async function loadKnowledgeBase(
  tx: TenantTx,
  tenantId: string,
  knowledgeBaseId: string,
  projectId?: string,
): Promise<KnowledgeBaseRow> {
  const kb = await tx.knowledgeBase.findFirst({
    where: { id: knowledgeBaseId, tenantId, ...(projectId ? { projectId } : {}) },
    select: { projectId: true },
  });
  if (!kb) {
    // 统一 404：不区分「不存在」与「不属于你」，避免枚举
    throw new NotFoundError('知识库不存在');
  }
  return kb;
}

/**
 * **单知识库**的容量上限（与套餐配额是两个维度）。
 *
 * ── 与套餐配额的关系（第十四轮澄清）──
 *
 *   早期注释写「TODO(M4): 接入 Plan.limits.kbBytes 做真实配额，当前是固定值占位」——
 *   那句话已经过时：**套餐配额在路由层已经生效**
 *   （`documents/routes.ts` 调 `assertResourceQuota(tenantId, 'kbBytes', ...)`）。
 *
 *   这里保留的是**另一条独立约束**：单个知识库不超过 512 MB。
 *   两者不是替代关系：
 *     · 套餐配额  → 整个租户的总容量（FREE 50MB / PRO 5GB …）
 *     · 单库上限  → 防止一个知识库吃掉全部额度
 *
 *   ⚠️ 已知的产品缺口：套餐额度大于 512MB 时（PRO/TEAM），
 *      用户会看到"配额还有但传不进去"。要么把它做成可配置，
 *      要么按套餐档位放大 —— 目前是固定值，属于有意的保守限制。
 *
 *   另一条已知限制：用「已有文档字节数求和」而非计数器，
 *   文档量上万后会变慢，届时需要在 usage_daily 里维护 STORAGE_BYTES 汇总。
 */
const KB_BYTES_LIMIT = 512 * 1024 * 1024; // 单库 512 MB

async function assertQuota(
  tx: TenantTx,
  tenantId: string,
  knowledgeBaseId: string,
  incomingBytes: number,
): Promise<void> {
  const agg = await tx.document.aggregate({
    where: { tenantId, knowledgeBaseId },
    _sum: { sizeBytes: true },
  });

  const used = Number(agg._sum.sizeBytes ?? 0);
  if (used + incomingBytes > KB_BYTES_LIMIT) {
    throw new AppError(
      'QUOTA_EXCEEDED',
      `知识库容量不足：已用 ${formatBytes(used)}，本次需 ${formatBytes(incomingBytes)}，上限 ${formatBytes(KB_BYTES_LIMIT)}`,
      402,
      { usedBytes: used, incomingBytes, limitBytes: KB_BYTES_LIMIT },
    );
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export async function uploadDocument(params: {
  tenantId: string;
  projectId?: string;
  knowledgeBaseId: string;
  fileName: string;
  mimeType: string;
  body: Buffer;
  /** 路由已经在 Redis 里占住的 token。交给 worker，在入库结束时释放。 */
  quotaHoldTokens?: number;
  /**
   * 预扣所在的 Redis 键。
   *
   * ⚠️ 必须随 job 传下去：预扣发生在入队时，释放发生在 worker 任务结束时。
   *    跨月（1/31 入队、2/1 完成）时 worker 若按当前时间重算键，会 DECR
   *    一个不存在的键 → 原预扣只能等 15 分钟 TTL 回收，额度被假占用。
   */
  quotaHoldKey?: string;
}): Promise<UploadResult> {
  const { tenantId, knowledgeBaseId, fileName, mimeType, body } = params;

  if (body.byteLength === 0) {
    throw new AppError('VALIDATION_FAILED', '文件内容为空', 422);
  }
  if (body.byteLength > MAX_UPLOAD_BYTES) {
    throw new AppError(
      'PAYLOAD_TOO_LARGE',
      `文件超过 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB 上限`,
      413,
      { sizeBytes: body.byteLength, maxBytes: MAX_UPLOAD_BYTES },
    );
  }

  const checksum = createHash('sha256').update(body).digest('hex');

  // 查重与建记录必须同一事务：避免并发上传同一文件时产生两条记录
  const prepared = await withTenant(tenantId, async (tx) => {
    const kb = await loadKnowledgeBase(tx, tenantId, knowledgeBaseId, params.projectId);

    const existing = await tx.document.findFirst({
      where: { tenantId, knowledgeBaseId, projectId: kb.projectId, checksum },
      select: { id: true, status: true, name: true },
    });
    if (existing) {
      return { kind: 'duplicate' as const, document: existing };
    }

    await assertQuota(tx, tenantId, knowledgeBaseId, body.byteLength);

    return { kind: 'new' as const, projectId: kb.projectId };
  });

  if (prepared.kind === 'duplicate') {
    logger.info(
      { tenantId, knowledgeBaseId, documentId: prepared.document.id },
      '文档内容重复，返回已有记录',
    );
    return {
      documentId: prepared.document.id,
      deduplicated: true,
      status: prepared.document.status,
    };
  }

  // 存储写入放在事务外：大文件写入不应长时间占着数据库事务
  const documentId = await withTenant(tenantId, async (tx) => {
    const created = await tx.document.create({
      data: {
        tenantId,
        projectId: prepared.projectId,
        knowledgeBaseId,
        name: fileName,
        sourceType: 'UPLOAD',
        mimeType,
        sizeBytes: BigInt(body.byteLength),
        checksum,
        status: 'PENDING',
      },
      select: { id: true },
    });
    return created.id;
  });

  const key = buildObjectKey({
    tenantId,
    knowledgeBaseId,
    documentId,
    extension: safeExtension(fileName, mimeType),
  });

  try {
    await getStorage().put(key, body, {
      contentType: mimeType || 'application/octet-stream',
      metadata: { tenantId, documentId, originalName: encodeURIComponent(fileName) },
    });
  } catch (error) {
    // 存储失败要回滚数据库记录，否则会留下一条永远无法处理的 PENDING 文档
    await withTenant(tenantId, async (tx) => {
      await tx.document.delete({ where: { id: documentId } });
    }).catch((cleanupError: unknown) => {
      logger.error({ err: cleanupError, documentId }, '清理失败的文档记录时出错');
    });
    throw new AppError(
      'STORAGE_ERROR',
      `文件存储失败：${error instanceof Error ? error.message : String(error)}`,
      500,
    );
  }

  await withTenant(tenantId, async (tx) => {
    await tx.document.update({
      where: { id: documentId },
      data: { storageKey: key },
    });
  });

  logger.info(
    { tenantId, documentId, knowledgeBaseId, bytes: body.byteLength },
    '文档已上传，待入库',
  );

  // ── 投递入库任务 ──
  //
  // ⚠️ 这一步此前**完全缺失**：uploadDocument 的注释写着「入库是异步的，
  //    实际解析/切分/嵌入由 worker 完成」，但代码从未把任务放进队列。
  //    结果是文档永远停在 PENDING —— 真实部署时用 docker + 真实 Redis
  //    跑一遍才发现（单元测试与 PGlite 验证都覆盖不到队列投递）。
  //
  // 放在存储成功之后：任务投出去时文件必须已存在，否则 worker 会读不到。
  // 失败时**抛出**而不是静默：文档已入库但没人处理，是最难排查的状态。
  try {
    await getQueue(QUEUE_NAMES.DOCUMENT_INGEST).add(
      'ingest',
      {
        documentId,
        tenantId,
        ...(params.quotaHoldTokens ? { quotaHoldTokens: params.quotaHoldTokens } : {}),
        ...(params.quotaHoldKey ? { quotaHoldKey: params.quotaHoldKey } : {}),
      },
      // ⚠️ jobId **不能含冒号**：BullMQ 会报 "Custom Id cannot contain :"
      //    （冒号是它内部 key 的分隔符）。
      //    早期写成 `doc:${documentId}` 会被直接拒绝——这个错误只有在
      //    真实 Redis 上跑才会暴露，单元测试与 PGlite 都覆盖不到。
      { jobId: `doc_${documentId}` },
    );
  } catch (error) {
    // 投递失败要把文档标记为 FAILED 并说明原因，
    // 否则它会以 PENDING 状态永远悬着，用户完全无从判断。
    await withTenant(tenantId, async (tx) => {
      await tx.document.update({
        where: { id: documentId },
        data: {
          status: 'FAILED',
          errorMessage: '入库任务投递失败（队列不可用）。请稍后重试上传。',
        },
      });
    }).catch(() => undefined);

    throw new AppError(
      'QUEUE_UNAVAILABLE',
      `文档已保存，但入库任务投递失败：${error instanceof Error ? error.message : String(error)}`,
      503,
    );
  }

  return { documentId, deduplicated: false, status: 'PENDING' };
}

/** 删除文档：对象存储 + 数据库（chunks 靠级联删除） */
export async function deleteDocument(params: {
  tenantId: string;
  documentId: string;
  projectId?: string;
}): Promise<void> {
  const doc = await withTenant(params.tenantId, async (tx) => {
    const found = await tx.document.findFirst({
      where: {
        id: params.documentId,
        tenantId: params.tenantId,
        ...(params.projectId ? { projectId: params.projectId } : {}),
      },
      select: { id: true, storageKey: true },
    });
    if (!found) throw new NotFoundError('文档不存在');

    await tx.document.delete({ where: { id: found.id } });
    return found;
  });

  // 数据库已删，对象存储失败只记日志：孤儿对象比「删不掉的记录」危害小，
  // 且可被定期清理任务扫出来（按 tenants/ 前缀比对 documents.storage_key）。
  if (doc.storageKey) {
    try {
      await getStorage().delete(doc.storageKey);
    } catch (error) {
      logger.warn({ err: error, key: doc.storageKey }, '删除对象存储文件失败，留有孤儿对象');
    }
  }
}
