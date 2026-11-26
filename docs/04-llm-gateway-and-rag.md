# 模型网关与 RAG — 深度设计

## 第一部分：模型网关

### 1.1 要解决什么

| 问题                                      | 不解决的后果                         |
| ----------------------------------------- | ------------------------------------ |
| 供应商 API 各异（协议、错误码、用量字段） | 每接一个供应商就要改一遍业务代码     |
| 供应商会挂、会限流                        | 用户看到 500，而不是「换个模型继续」 |
| 价格随时变                                | 成本算错，账单对不上                 |
| 模型标识硬编码                            | 换模型要发版                         |
| 租户要自带 Key                            | 无法服务有合规要求的大客户           |

### 1.2 分层

```
业务代码
   │  gateway.complete('smart', { messages })
   ▼
┌──────────────────────────────────────────┐
│ DefaultLlmGateway                        │
│  ├─ 别名解析 → 候选列表                   │
│  ├─ 权重分流（灰度）                      │
│  ├─ 重试（指数退避 + 抖动）               │
│  ├─ 降级（换候选）                        │
│  ├─ 用量核算 + 成本计算                   │
│  └─ 遥测（onCall）                        │
└──────────────┬───────────────────────────┘
               │  Provider 接口
   ┌───────────┼───────────┬──────────────┐
   ▼           ▼           ▼              ▼
[OI]协议    Anthropic   Google       本地 vLLM/Ollama
(OpenAI/   (Messages)  (兼容[OI])   (兼容[OI])
 DeepSeek/
 DashScope/
 Moonshot/
 Azure)
```

### 1.3 重试与降级的精确规则

这是最容易做错的地方。明确规则：

| 错误类型                | 是否重试同候选 | 是否降级到下一候选 | 说明                   |
| ----------------------- | -------------- | ------------------ | ---------------------- |
| `rate_limit` (429)      | ✅ 退避后重试  | ✅ 重试耗尽后降级  | 读 `Retry-After` 头    |
| `timeout`               | ✅ 重试 1 次   | ✅                 | 超时可能是偶发         |
| `overloaded` (529/503)  | ✅ 短退避      | ✅                 | 上游过载，换候选更好   |
| `server` (5xx)          | ✅ 重试 1 次   | ✅                 |                        |
| `network`               | ✅ 重试 1 次   | ✅                 | DNS/连接问题           |
| `auth` (401/403)        | ❌             | ✅ 立即降级        | 密钥失效，重试无意义   |
| `invalid_request` (400) | ❌             | ✅ 立即降级        | 可能是模型不支持某参数 |
| `context_length`        | ❌             | ✅ 立即降级        | 换长上下文模型可能成功 |
| `content_filter`        | ❌             | ❌ 直接失败        | 换模型也会被拦，浪费钱 |

**退避公式**：`delay = random(0, 400ms × 2^(attempt-1))`（全抖动，防重试风暴）。

**总超时**：`defaultTimeoutMs`（默认 120s）覆盖所有候选的所有重试。
每轮重试前检查 `Date.now() + delay >= deadline`，超了就放弃。

**流式的特殊规则**：

- **建立连接阶段**失败 → 可以重试/降级（用户还没看到任何内容）
- **已经吐了 token 之后**失败 → **绝不重试**（会产生重复内容），直接抛错给前端
- 实现上用 `emitted` 标记是否已输出过内容

### 1.4 成本核算的精度

```ts
// 缓存命中的输入 token 按 cachedPerMtok 计价
const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
const uncached = usage.inputTokens - cached;
cost =
  (uncached / 1e6) * inputPerMtok +
  (cached / 1e6) * (cachedPerMtok ?? inputPerMtok) +
  (usage.outputTokens / 1e6) * outputPerMtok;
```

**为什么 `Math.min`**：有的供应商返回的 `cached_tokens` 可能大于 `prompt_tokens`（bug 或统计口径不同），
不夹紧会导致成本算成负数。

**为什么保留 6 位小数**：`Decimal(18,6)` 与 DB 对齐，避免浮点尾差在累加几万次后变成可见误差。

**供应商没返回 usage 时**：`estimateTokens()` 粗估（CJK 按 1.5 字符/token，其他按 4 字符/token），
并在 `usage_events.metadata` 里标记 `estimated: true`，便于事后审计。

### 1.5 凭据解析的两条路

```ts
// 租户 BYO 优先，回落平台密钥
const resolver = layeredCredentialResolver(
  async (kind) => {
    const cred = await providerCredentialRepo.findActive(tenantId, kind);
    if (!cred) return null;
    return {
      apiKey: decryptSecret(cred.secretCipher, { tenantId, purpose: 'provider-credential' }),
      baseUrl: cred.config.baseUrl,
      label: `tenant:${cred.label}`,
    };
  },
  envCredentialResolver(), // 平台密钥
);
```

**重要**：BYO 租户的调用**不产生平台模型成本**，因此计费时要区分：

```ts
if (credential.label.startsWith('tenant:')) {
  // 只记用量，不收模型费（只收席位费 + 平台费）
  unitCostUsd = 0;
} else {
  unitCostUsd = computeCompletionCost(usage, pricing);
}
```

这是信任的关键：客户自己买的 token，平台不能重复收费。

### 1.6 遥测数据结构

```ts
interface CallTelemetry {
  alias: string; // 'smart'
  provider: ProviderKind; // 'openai'
  model: string; // 实际模型（可能带日期后缀）
  attempt: number; // 第几次尝试（含跨候选）
  latencyMs: number;
  usage?: TokenUsage;
  costUsd?: number;
  error?: { kind: ProviderErrorKind; message: string };
  streamed: boolean;
}
```

用途：

- 写 `run_steps`（每步的模型、token、成本）
- 打结构化日志（`onCall` 里）
- 聚合指标：每别名的 P95 延迟、错误率、每模型的实际成本

### 1.7 多模态与工具调用

- **图片**：`ContentPart[]` 里放 `ImagePart`，[OI] 驱动转 `image_url`，Anthropic 驱动转 base64 block
- **工具**：`ToolDefinition` 统一，[OI] 转 `tools[].function`，Anthropic 转 `tools[].input_schema`
- **结构化输出**：`responseSchema` → [OI] 用 `response_format: json_schema`，Anthropic 用 tool 强制调用模拟

**已知限制**：不是所有模型都支持 `json_schema`。驱动里用 `supportsJsonSchema` 标记，
不支持时降级为「在提示词里要求返回 JSON + 本地解析 + 校验失败重试一次」。

---

## 第二部分：RAG

### 2.1 全链路

```
文档 → 解析 → 清洗 → 切分 → 嵌入 → 存储
                                    │
用户问题 → 改写(可选) → 嵌入 ────────┤
                                    ├── 向量检索 (topK=30)
                                    ├── 关键词检索 (topK=30)
                                    │
                              RRF 融合 → 去重 → 预算裁剪 → 拼 prompt
                                    │
                                  LLM → 带引用的回答
```

### 2.2 切分策略的取舍

| 策略        | 适用           | 缺点                       |
| ----------- | -------------- | -------------------------- |
| `recursive` | 通用（默认）   | 可能切断表格               |
| `markdown`  | 技术文档、Wiki | 无标题的文档退化           |
| `fixed`     | 兜底、日志类   | 语义断裂                   |
| `semantic`  | 长文叙述       | 仍需句子边界近似，不调模型 |

**默认参数**：`chunkSize=800 tokens`，`chunkOverlap=120 tokens`。

为什么是 800：

- 太小（< 300）→ 上下文碎片化，模型看不懂
- 太大（> 1500）→ 检索精度下降（一个 chunk 混了多个主题），且浪费 token
- 800 是经验值，能容纳 2–4 个段落

**重叠的作用**：避免「答案正好被切在边界上」。120 token ≈ 一两句话。

### 2.3 为什么必须混合检索

实测场景对比：

| 查询                         | 纯向量                        | 纯关键词                      | 混合 |
| ---------------------------- | ----------------------------- | ----------------------------- | ---- |
| 「怎么退款」                 | ✅ 召回退款政策               | ❌ 没有「退款」二字就召回不到 | ✅   |
| 「错误码 E4021」             | ⚠️ 可能召回无关的「错误」段落 | ✅ 精确命中                   | ✅   |
| 「SKU-8823 的保修期」        | ⚠️ 编号向量化后无意义         | ✅                            | ✅   |
| 「我买的那个东西坏了能换吗」 | ✅ 语义匹配                   | ❌                            | ✅   |

**RRF 公式**：`score(d) = Σ_routes 1 / (k + rank_in_route)`，`k=60`。

为什么不用加权分数和：两路分数量纲完全不同（cosine ∈ [0,1]，ts_rank 是无界正数），
归一化会引入对分布形状的假设，RRF 只看排名，鲁棒得多。

### 2.3.1 ⚠️ 实测：中文 tsvector 基本不可用

这是本项目在真实 PostgreSQL 上实测出来的结论，**推翻了「tsvector 能处理中文」的直觉**。

```
to_tsvector('simple', '退款政策：七天无理由退货')
  → '退款政策':1  '七天无理由退货':2      ← 按标点切，整段中文是一个词条

websearch_to_tsquery('simple', '退款')
  → '退款'

匹配结果：false                            ← 子串「退款」匹配不到词条「退款政策」
```

对照英文（`english` 配置有词干化与分词）：

```
to_tsvector('english','refund policy seven days') → 'refund':1 'polici':2 'seven':3 'day':4
websearch_to_tsquery('english','refund')          → 'refund'
匹配结果：true
```

**结论**：

| 语言 | tsvector 效果                       | 实际可用的路径                |
| ---- | ----------------------------------- | ----------------------------- |
| 英文 | ✅ 正常（有词干化与分词）           | tsvector                      |
| 中文 | ❌ 几乎只能匹配「完整词条完全一致」 | **trigram（ILIKE 子串匹配）** |

所以混合检索的三条路里，**中文场景下真正起作用的是 trigram，不是 tsvector**：

```
查询「退款」
  ├─ 向量路      ✅ 召回语义相关段落
  ├─ tsvector 路  ❌ 0 条（中文整段成词条）
  └─ trigram 路   ✅ 命中「退款政策」「退款流程」等含该子串的段落
```

**工程含义**：

1. `pg_trgm` 扩展**不是可选优化，是中文检索的刚需**。缺失时必须**显式告警**，
   否则中文检索会静默退化为纯向量检索，质量下降而不自知（`db-retriever.ts` 里已加 warn）。
2. 生产要显著提升中文质量，需装 `zhparser`（真正的中文分词）或接 Elasticsearch，
   届时 tsvector 路才名副其实。已在 `03-roadmap.md` M3 记录。
3. `TRIGRAM_SEARCH_SQL` 用 `ILIKE '%q%'` 而非 `similarity()`：
   前者能命中子串（「退款」→「退款政策」），后者衡量的是整体相似度，
   对短查询 vs 长段落会给出很低的分甚至优先返回长度相近的无关内容。
   `pg_trgm` 的 GIN 索引同样能加速 `ILIKE`，代价可控。

### 2.4 向量索引与租户过滤的矛盾

**问题**：HNSW 索引不支持「先按 tenant_id 过滤再检索」的高效执行。
如果先过滤再暴力算距离，等于没用索引；如果先用索引取 topK 再过滤，可能全被过滤光。

**我们的做法**：

1. 建全局 HNSW 索引（`vector_cosine_ops`, m=16, ef_construction=64）
2. 检索时 `SET LOCAL hnsw.ef_search = 100`（默认 40，提高以补偿过滤损失）
3. `WHERE tenant_id = $1 AND knowledge_base_id = ANY($2)` + `ORDER BY embedding <=> $3 LIMIT 30`
4. Postgres 会先走 HNSW 取近似 topK，再应用过滤条件

**代价**：如果某租户数据只占全库 0.01%，可能取 100 个候选全被过滤掉。
**缓解**：

- 提高 `ef_search`（可到 200，延迟增加约 30%）
- 单租户 chunk > 500 万时，为该租户建**部分索引**：

  ```sql
  CREATE INDEX CONCURRENTLY chunks_hnsw_tenant_xxx
    ON document_chunks USING hnsw (embedding vector_cosine_ops)
    WHERE tenant_id = 'xxx';
  ```

**触发迁移到专用向量库的信号**：单表 > 2000 万 chunk，或 P95 检索 > 300ms。

### 2.5 上下文预算

```ts
const budget = 6000; // tokens，留给参考资料
const selected = selectWithinBudget(chunks, budget, estimateTokens);
```

为什么是 6000：

- 大多数模型的上下文是 128k，但**塞太多反而降低质量**（lost in the middle 效应）
- 6000 token ≈ 8–10 个 chunk，覆盖足够
- 给回答留出空间，给系统提示词留出空间

**排序很重要**：把最相关的放**最前面**（不是中间）。模型对开头和结尾的注意力最强。

### 2.6 引用与可验证性

每个 chunk 带 `documentId` + `page` + `heading`，回答里的 `[1][2]` 映射回具体 chunk。
前端点击引用 → 打开原文并高亮该片段。

**为什么这是核心功能而非锦上添花**：

- 用户能验证答案 → 建立信任
- 回答错了能定位到「是检索错了还是模型编了」→ 可优化
- 企业采购时这是必问项（「怎么保证不瞎编」）

### 2.7 评估方法（M1 之后必须做）

没有评估的 RAG 就是玄学。最小可行方案：

1. 建一个 50 条问题的评估集（每条标注「应召回的文档片段」+「参考答案要点」）
2. 每次改切分参数/检索策略，跑一遍，看三个指标：
   - **Recall@8**：正确片段是否在 top 8 里（检索质量）
   - **Faithfulness**：回答是否只用了给定上下文（幻觉率）
   - **Answer Relevance**：回答是否切题
3. 用另一个模型做裁判（LLM-as-judge），人工抽检校准

**成本**：跑一次约 $0.5，值得。每次改检索参数都跑。

### 2.8 已知的失败模式

| 失败模式         | 现象               | 对策                           |
| ---------------- | ------------------ | ------------------------------ |
| 表格被切碎       | 回答数字错乱       | 表格整体作为一个 chunk，不切   |
| 跨文档需要综合   | 只答了一半         | 提高 topK，或加「多跳检索」    |
| 问题太模糊       | 召回不相关         | 查询改写（用 fast 模型先扩写） |
| 文档太长超出预算 | 后半部分没进上下文 | 分页检索 + 摘要                |
| 中文分词差       | 关键词路召回低     | 装 zhparser 或接 ES            |
| 答案在图片里     | 完全召回不到       | M3 加 OCR / 多模态解析         |
