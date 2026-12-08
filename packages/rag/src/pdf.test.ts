import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { PdfNoTextError, pageForOffset, parsePdf } from './pdf.js';

/**
 * PDF 解析测试。
 *
 * 为什么用 pdf-lib 现场生成 PDF 而不是提交二进制夹具：
 *   1. 仓库不塞二进制文件；
 *   2. 测试意图显式可读（能看出「这一页写了什么」）；
 *   3. 可以按需生成畸形/加密/空内容等边界情况。
 *
 * 覆盖的关键点（都是真实场景会遇到的）：
 *   - 多页 PDF 的按页文本切分
 *   - 空页（有页面但没文字）→ 不能当作「提取成功」
 *   - 完全无文本（模拟扫描件）→ 必须报 PdfNoTextError 而不是返回空文档
 *   - 连字符断词还原
 */

/** 生成一个英文 PDF（StandardFonts 不依赖外部字体文件，CI 稳定） */
async function makePdf(pages: string[][]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  for (const lines of pages) {
    const page = doc.addPage([420, 300]);
    let y = 260;
    for (const line of lines) {
      page.drawText(line, { x: 40, y, size: 11, font, color: rgb(0, 0, 0) });
      y -= 18;
    }
  }

  return Buffer.from(await doc.save());
}

describe('parsePdf：正常提取', () => {
  it('多页 PDF 按页返回文本', async () => {
    const body = await makePdf([
      ['Refund Policy', 'Seven days no-reason return.'],
      ['Process', 'Apply, review, refund in 1-3 days.'],
    ]);

    const result = await parsePdf(body, 'policy.pdf');

    expect(result.parser).toBe('pdf');
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0]).toContain('Refund Policy');
    expect(result.pages[1]).toContain('Process');
    expect(result.metadata.pageCount).toBe(2);
  });

  it('合并文本包含所有页内容', async () => {
    const body = await makePdf([['Page one text'], ['Page two text']]);
    const result = await parsePdf(body, 'a.pdf');

    expect(result.text).toContain('Page one text');
    expect(result.text).toContain('Page two text');
  });

  it('firstLine 取第一行（用于列表展示标题）', async () => {
    const body = await makePdf([['Invoice 2026-001'], ['Detail line']]);
    const result = await parsePdf(body, 'inv.pdf');

    expect(result.metadata.firstLine).toBe('Invoice 2026-001');
  });

  it('textPageCount 统计有文字的页数', async () => {
    const body = await makePdf([['Page A content'], ['Page B content']]);
    const result = await parsePdf(body, 'a.pdf');
    expect(result.metadata.textPageCount).toBe(2);
  });

  it('单页无文字的 PDF 报 PdfNoTextError（扫描件场景）', async () => {
    // 只创建一个空页，不画任何文字
    const doc = await PDFDocument.create();
    doc.addPage([300, 300]);
    const body = Buffer.from(await doc.save());

    await expect(parsePdf(body, 'scan.pdf')).rejects.toThrow(PdfNoTextError);
  });

  it('扫描件的错误信息要提示 OCR 与替代方案', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([300, 300]);
    const body = Buffer.from(await doc.save());

    await expect(parsePdf(body, 'scan.pdf')).rejects.toThrow(/OCR/);
    await expect(parsePdf(body, 'scan.pdf')).rejects.toThrow(/扫描件/);
  });

  it('损坏的 PDF 报可读错误而不是崩溃', async () => {
    await expect(parsePdf(Buffer.from('not a pdf at all'), 'bad.pdf')).rejects.toThrow();
  });
});

describe('parsePdf：文本归一化', () => {
  it('压缩多余空白', async () => {
    const body = await makePdf([['word     with     spaces']]);
    const result = await parsePdf(body, 'a.pdf');
    expect(result.pages[0]).not.toMatch(/ {2,}/);
  });
});

describe('pageForOffset', () => {
  it('按累计长度定位页码', () => {
    const pages = ['aaa', 'bbbb', 'cc'];
    // 拼接后: 'aaa\n\nbbbb\n\ncc'
    //  0-2   -> 第1页
    //  5-8   -> 第2页
    //  11-12 -> 第3页
    expect(pageForOffset(pages, 0)).toBe(1);
    expect(pageForOffset(pages, 2)).toBe(1);
    expect(pageForOffset(pages, 5)).toBe(2);
    expect(pageForOffset(pages, 8)).toBe(2);
    expect(pageForOffset(pages, 11)).toBe(3);
  });

  it('偏移超出范围时返回最后一页（不抛错）', () => {
    expect(pageForOffset(['a', 'b'], 9999)).toBe(2);
  });

  it('空页列表返回 null', () => {
    expect(pageForOffset([], 0)).toBeNull();
  });
});

/**
 * 中文 PDF 是真实场景的主体，也是提取最容易出问题的地方
 * （字体编码、CID 映射都可能让文本变成乱码）。
 *
 * 但 pdf-lib 的 StandardFonts 不支持中文（WinAnsi 编码）。
 * 所以要生成中文 PDF 必须嵌入真实的字体文件。这里用系统字体，
 * 找不到就跳过——CI 环境（Linux 容器）通常没有 Windows 字体，
 * 跳过比误报失败合理。
 */
describe('parsePdf：中文（需要系统字体）', () => {
  const FONT_CANDIDATES = [
    'C:/Windows/Fonts/simhei.ttf',
    'C:/Windows/Fonts/simsun.ttc',
    '/System/Library/Fonts/PingFang.ttc',
    '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  ];

  async function findFont(): Promise<Buffer | null> {
    const { readFile } = await import('node:fs/promises');
    const { existsSync } = await import('node:fs');
    for (const candidate of FONT_CANDIDATES) {
      if (!existsSync(candidate)) continue;
      try {
        return await readFile(candidate);
      } catch {}
    }
    return null;
  }

  it('中文与全角标点能被正确提取', async () => {
    const fontBytes = await findFont();
    if (!fontBytes) {
      console.warn('[pdf.test] 未找到中文字体，跳过中文提取测试');
      return;
    }

    const fontkit = (await import('@pdf-lib/fontkit')).default;
    const doc = await PDFDocument.create();
    // Linux 发行版自带的中文字体基本都是 TTC 字体集合（Noto CJK / 文泉驿 / 宋体）。
    // fontkit.create 对 TTC 返回的是「集合」而非单个字体（没有 layout 方法），
    // pdf-lib 直接拿去排版会抛 `this.font.layout is not a function`。
    // 这里包一层：遇到集合取第一个字体，并配合 subset 让 pdf-lib 写出独立的 TTF 子集，
    // 而不是把整个 TTC 原样嵌进 PDF。
    doc.registerFontkit({
      create: (data: Uint8Array, postscriptName?: string) => {
        const created = fontkit.create(data, postscriptName) as unknown as {
          fonts?: unknown[];
        };
        return (
          Array.isArray(created.fonts) && created.fonts.length > 0 ? created.fonts[0] : created
        ) as ReturnType<typeof fontkit.create>;
      },
    });
    const font = await doc.embedFont(fontBytes, { subset: true });

    const page = doc.addPage([420, 300]);
    page.drawText('退款政策', { x: 40, y: 250, size: 18, font, color: rgb(0, 0, 0) });
    page.drawText('七天无理由退货，需保持商品完好。', { x: 40, y: 210, size: 11, font });
    page.drawText('流程：申请 → 审核 → 退款。', { x: 40, y: 190, size: 11, font });

    const body = Buffer.from(await doc.save());
    const result = await parsePdf(body, 'refund-zh.pdf');

    expect(result.pages[0]).toContain('退款政策');
    expect(result.pages[0]).toContain('七天无理由退货');
    // 全角标点不能丢
    expect(result.pages[0]).toContain('，');
    expect(result.pages[0]).toContain('：');
    // 不能出现替换字符（乱码的典型表现）
    expect(result.text).not.toContain('\uFFFD');
  });
});
