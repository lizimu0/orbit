import { describe, expect, it } from 'vitest';
import { assertEmbeddingDimensions, prepareChunks } from './ingest-pipeline.js';

/**
 * 入库流水线测试（纯逻辑，不需要数据库/S3）。
 *
 * 覆盖的是「从字节到 chunk」这一段——它是文档入库最容易出问题的地方：
 *   - 各种格式能不能正确解析
 *   - 解析失败时错误信息是否可操作
 *   - 维度校验是否在写库前拦住（否则会收到 pgvector 的底层错误）
 */

const kb = {
  chunkSize: 800,
  chunkOverlap: 120,
  chunkStrategy: 'recursive',
  dimensions: 1536,
};

const opts = (fileName: string, mimeType: string | null) => ({
  knowledgeBase: kb,
  fileName,
  mimeType,
});

describe('prepareChunks：各格式端到端', () => {
  it('Markdown：保留标题结构并切分', async () => {
    const md = [
      '# 退款政策',
      '## 时效',
      '七天无理由退货。需要保持商品完好，附件齐全。',
      '## 流程',
      '在订单详情页点击申请退款，填写原因后提交。',
    ].join('\n\n');

    const result = await prepareChunks(Buffer.from(md, 'utf8'), opts('refund.md', 'text/markdown'));

    expect(result.parser).toBe('markdown');
    expect(result.chunks.length).toBeGreaterThan(0);
    expect(result.totalTokens).toBeGreaterThan(0);
    // 标题信息应保留在 content 里（markdown 策略依赖它）
    expect(result.chunks.some((c) => c.content.includes('退款政策'))).toBe(true);
  });

  it('HTML：剥离脚本，保留正文与标题层级', async () => {
    const html = `
      <html><head>
        <title>退款说明</title>
        <script>var secret = "不该出现";</script>
        <style>.x{color:red}</style>
      </head><body>
        <h1>退款政策</h1>
        <p>七天无理由退货。</p>
        <h2>流程</h2>
        <ul><li>提交申请</li><li>等待审核</li></ul>
      </body></html>`;

    const result = await prepareChunks(Buffer.from(html, 'utf8'), opts('policy.html', 'text/html'));

    const allText = result.chunks.map((c) => c.content).join('\n');
    expect(allText).toContain('七天无理由退货');
    expect(allText).toContain('# 退款政策');
    expect(allText).not.toContain('不该出现');
    expect(allText).not.toContain('color:red');
    expect(result.documentMetadata.title).toBe('退款说明');
  });

  it('CSV：转成键值对，便于检索具体字段', async () => {
    const csv = '产品,退款天数,备注\n标准版,7,无理由\n企业版,30,需合同';
    const result = await prepareChunks(Buffer.from(csv, 'utf8'), opts('plans.csv', 'text/csv'));

    const allText = result.chunks.map((c) => c.content).join('\n');
    expect(allText).toContain('退款天数: 7');
    expect(allText).toContain('退款天数: 30');
    expect(result.documentMetadata.rows).toBe(2);
  });

  it('纯文本：长文被切成多块', async () => {
    // 需要显著超过 chunkSize(800 token) 才会切分：
    // 中文约 1.5 字/token，所以 800 token ≈ 1200 字。这里给足 4000 字。
    const text = '这是一段纯文本内容，用于验证切分是否按预期工作。'.repeat(160);
    const result = await prepareChunks(Buffer.from(text, 'utf8'), opts('notes.txt', 'text/plain'));

    expect(result.parser).toBe('plain-text');
    expect(result.chunks.length).toBeGreaterThan(1);
    expect(result.totalTokens).toBeGreaterThan(800);
  });

  it('纯文本：短文只有一块（不强行切分）', async () => {
    const result = await prepareChunks(
      Buffer.from('一句话。', 'utf8'),
      opts('short.txt', 'text/plain'),
    );
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0]?.content).toBe('一句话。');
  });

  it('JSON：展开成路径便于检索', async () => {
    const json = JSON.stringify({ policy: { refundDays: 7, note: '七天无理由' } });
    const result = await prepareChunks(
      Buffer.from(json, 'utf8'),
      opts('config.json', 'application/json'),
    );

    const allText = result.chunks.map((c) => c.content).join('\n');
    expect(allText).toContain('policy.refundDays: 7');
  });

  it('chunk 序号连续从 0 开始', async () => {
    const result = await prepareChunks(Buffer.from('段落。'.repeat(400), 'utf8'), {
      knowledgeBase: { ...kb, chunkSize: 100, chunkOverlap: 20 },
      fileName: 'a.txt',
      mimeType: 'text/plain',
    });
    result.chunks.forEach((chunk, index) => {
      expect(chunk.ordinal).toBe(index);
    });
  });

  it('未知策略回落 recursive 而不是让文件失败', async () => {
    const result = await prepareChunks(Buffer.from('内容。'.repeat(50), 'utf8'), {
      knowledgeBase: { ...kb, chunkStrategy: '不存在的策略' },
      fileName: 'a.txt',
      mimeType: 'text/plain',
    });
    expect(result.chunks.length).toBeGreaterThan(0);
  });
});

describe('prepareChunks：失败路径要给可操作信息', () => {
  it('损坏的 PDF 报可读错误而不是抛底层异常', async () => {
    await expect(
      prepareChunks(Buffer.from('%PDF-1.4'), opts('a.pdf', 'application/pdf')),
    ).rejects.toThrow(/PDF/);
  });

  it('DOCX 未实现时同样明确', async () => {
    await expect(prepareChunks(Buffer.from('PK'), opts('a.docx', ''))).rejects.toThrow(
      /Word 解析尚未实现/,
    );
  });

  it('空白文件报「没有可索引内容」而不是产出 0 chunk', async () => {
    await expect(
      prepareChunks(Buffer.from('   \n\n  '), opts('empty.txt', 'text/plain')),
    ).rejects.toThrow(/没有可索引的文本内容/);
  });

  it('只有表头的 CSV 被拒绝（常见于导出工具出错）', async () => {
    await expect(
      prepareChunks(Buffer.from('a,b,c'), opts('broken.csv', 'text/csv')),
    ).rejects.toThrow(/只有表头/);
  });

  it('纯脚本 HTML 被拒绝并说明原因', async () => {
    await expect(
      prepareChunks(Buffer.from('<html><script>x</script></html>'), opts('spa.html', 'text/html')),
    ).rejects.toThrow(/没有任何文本内容/);
  });
});

describe('assertEmbeddingDimensions', () => {
  const base = { knowledgeBaseDimensions: 1536, platformDimensions: 1536, fileName: 'a.txt' };
  const vec = (n: number) => new Array(n).fill(0.1);

  it('维度全部正确时通过', async () => {
    expect(() =>
      assertEmbeddingDimensions({ ...base, vectors: [vec(1536), vec(1536)] }),
    ).not.toThrow();
  });

  it('与知识库配置不符时报错并指向配置', async () => {
    // KB 配置 1024，但模型返回 1536：第一层校验（KB vs 模型）应先生效
    expect(() =>
      assertEmbeddingDimensions({ ...base, knowledgeBaseDimensions: 1024, vectors: [vec(1536)] }),
    ).toThrow(/知识库配置 1024 维，模型返回 1536 维/);
  });

  it('KB 与模型一致但都超出平台维度时报「平台不兼容」并给降维建议', async () => {
    // KB 配 3072，模型也返回 3072 —— 前两层一致，问题在平台列只支持 1536
    expect(() =>
      assertEmbeddingDimensions({
        ...base,
        knowledgeBaseDimensions: 3072,
        platformDimensions: 1536,
        vectors: [vec(3072)],
      }),
    ).toThrow(/平台不兼容[\s\S]*3072 维[\s\S]*1536 维[\s\S]*降维/);
  });

  it('两层校验互相独立：先报 KB 配置错误，再报平台错误', async () => {
    // KB=1024, 平台=1536, 模型返回=2048 → 应报 KB 配置不符（第一层）
    expect(() =>
      assertEmbeddingDimensions({
        ...base,
        knowledgeBaseDimensions: 1024,
        platformDimensions: 1536,
        vectors: [vec(2048)],
      }),
    ).toThrow(/知识库配置 1024 维，模型返回 2048 维/);
  });

  it('批次内维度不一致时被拦住', async () => {
    expect(() => assertEmbeddingDimensions({ ...base, vectors: [vec(1536), vec(512)] })).toThrow(
      /第 2 个向量维度不一致/,
    );
  });

  it('空向量列表报错', async () => {
    expect(() => assertEmbeddingDimensions({ ...base, vectors: [] })).toThrow(/没有产生任何向量/);
  });
});
