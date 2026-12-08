import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/page-header';
import { renderMarkdown } from '@/lib/markdown';

/**
 * 站内文档页。
 *
 * ── 为什么不再指向 `https://orbit.dev/docs` ──
 *
 *   那个域名不存在，首页的「文档」与侧边栏的「开发文档」点下去**毫无反应** ——
 *   用户会以为整个前端坏了（实际上其他功能都正常）。
 *
 *   而仓库里本来就有 10 份真实文档（`docs/*.md`）。
 *   直接把它们渲染出来，比留一个假外链或者干脆删掉入口都有用。
 *
 * ── 实现要点 ──
 *
 *   - 服务端读取（`node:fs`），不打包进客户端 bundle
 *   - 用零依赖的 `renderMarkdown`，输入转义后再生成标签
 *   - 只允许白名单内的文件名，避免路径穿越（`../../etc/passwd`）
 */

export const metadata: Metadata = {
  // ⚠️ 标题不能再带「· Orbit」—— (dashboard) 布局的模板 `%s · Orbit` 会自动补后缀，
  // 手写一遍会变成「文档 · Orbit · Orbit」。
  title: '文档',
  description: '产品定义、架构设计、计费与安全、部署指南等全部项目文档。',
};

/**
 * 白名单：文件名 → 左侧目录里的标题。
 *
 * ⚠️ **必须白名单，不能用 URL 参数直接拼路径。**
 *    `?file=../../.env` 之类的输入会读到仓库里的任意文件。
 *    这里只认列出来的这 10 个名字。
 */
const DOCS = [
  { slug: '01-vision', title: '产品定义', group: '概览' },
  { slug: '02-architecture', title: '架构设计', group: '概览' },
  { slug: '02b-adr', title: '技术决策记录', group: '概览' },
  { slug: '03-roadmap', title: '路线图', group: '概览' },
  { slug: '04-llm-gateway-and-rag', title: '模型网关与 RAG', group: '深度设计' },
  { slug: '05-billing-and-metering', title: '计费与计量', group: '深度设计' },
  { slug: '06-security-and-compliance', title: '安全与合规', group: '深度设计' },
  { slug: '07-engineering-standards', title: '工程规范', group: '工程' },
  { slug: '08-deployment', title: '生产部署指南', group: '工程' },
  { slug: '09-delivery-status', title: '交付说明', group: '工程' },
  { slug: '10-load-testing', title: '压测报告', group: '工程' },
] as const;

const DOCS_ROOT = join(process.cwd(), '..', '..', 'docs');

export default async function DocsPage({
  searchParams,
}: {
  searchParams: Promise<{ doc?: string }>;
}) {
  const { doc } = await searchParams;
  // 未指定或不在白名单内 → 用第一篇
  const current = DOCS.find((d) => d.slug === doc) ?? DOCS[0];

  let markdown = '';
  let readError: string | null = null;
  try {
    // current.slug 来自上面的常量数组，不是用户输入 —— 不存在穿越风险
    markdown = await readFile(join(DOCS_ROOT, `${current.slug}.md`), 'utf8');
  } catch (error) {
    readError =
      error instanceof Error && 'code' in error && error.code === 'ENOENT'
        ? '文档文件不存在（构建产物里可能没有 docs 目录）。'
        : `读取文档失败：${error instanceof Error ? error.message : String(error)}`;
  }

  // 按 group 分组渲染左侧目录
  const groups = new Map<string, (typeof DOCS)[number][]>();
  for (const item of DOCS) {
    const list = groups.get(item.group) ?? [];
    list.push(item);
    groups.set(item.group, list);
  }

  return (
    <div className="editorial-enter space-y-6">
      <PageHeader
        eyebrow="Documentation"
        title="文档"
        description="产品定义、架构设计、计费与安全、部署指南 —— 全部来自仓库里的 docs/*.md，与代码同源。"
      />

      <div className="grid gap-6 lg:grid-cols-[220px_1fr]">
        {/* 左侧目录 */}
        <aside className="lg:sticky lg:top-20 lg:self-start">
          <nav className="space-y-4" aria-label="文档目录">
            {[...groups.entries()].map(([group, items]) => (
              <div key={group} className="space-y-1.5">
                <p className="text-[11px] font-medium tracking-[0.14em] text-muted-foreground uppercase">
                  {group}
                </p>
                <ul className="space-y-0.5">
                  {items.map((item) => {
                    const active = item.slug === current.slug;
                    return (
                      <li key={item.slug}>
                        <Link
                          href={`/docs?doc=${item.slug}`}
                          prefetch={false}
                          aria-current={active ? 'page' : undefined}
                          className={
                            active
                              ? 'block rounded-md bg-muted px-2.5 py-1.5 text-sm font-medium text-foreground'
                              : 'block rounded-md px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground'
                          }
                        >
                          {item.title}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </nav>
        </aside>

        {/* 正文 */}
        <article className="min-w-0">
          {readError ? (
            <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
              {readError}
            </div>
          ) : (
            <div
              className="max-w-none"
              // renderMarkdown 先整体 HTML 转义、再插入自己生成的标签，
              // 链接也做了协议白名单校验 —— 输出可安全注入
              dangerouslySetInnerHTML={{ __html: renderMarkdown(markdown) }}
            />
          )}
        </article>
      </div>
    </div>
  );
}
