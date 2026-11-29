'use client';

import { Button, Card, CardContent, cn } from '@orbit/ui';
import { AlertTriangle, Check, Copy, Eye, EyeOff } from 'lucide-react';
import { useState } from 'react';

/**
 * 一次性密钥展示：默认遮蔽 + 显式复制 + 强制确认已保存。
 */
export function SecretReveal({
  title,
  description,
  secret,
  usage,
  onAcknowledge,
}: {
  title: string;
  description: string;
  secret: string;
  usage?: string;
  onAcknowledge: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      setCopyError(null);
      setTimeout(() => setCopied(false), 3000);
    } catch {
      setCopyError('复制失败，请手动选中下方密钥文本复制');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-2.5 rounded-xl border border-warning-border bg-warning-soft px-3.5 py-2.5 text-warning">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <p className="text-xs font-medium leading-relaxed">
          这是唯一一次显示完整密钥，关闭或离开页面后将无法再次查看。
        </p>
      </div>

      <div>
        <h3 className="text-base font-semibold text-foreground">{title}</h3>
        <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
      </div>

      <Card className="border-border bg-surface/65 shadow-none">
        <CardContent className="p-3.5 sm:p-4">
          <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
            <code
              className={cn(
                'min-w-0 flex-1 break-all rounded-lg border border-border bg-card px-3 py-2 font-mono text-xs text-foreground',
                !revealed && 'select-none blur-[4px]',
              )}
            >
              {secret}
            </code>

            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setRevealed((prev) => !prev)}
                title={revealed ? '隐藏明文' : '显示明文'}
              >
                {revealed ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                {revealed ? '隐藏' : '显示'}
              </Button>

              <Button type="button" variant="default" size="sm" onClick={() => void handleCopy()}>
                {copied ? (
                  <>
                    <Check className="size-3.5" />
                    已复制
                  </>
                ) : (
                  <>
                    <Copy className="size-3.5" />
                    复制
                  </>
                )}
              </Button>
            </div>
          </div>

          {copyError ? <p className="mt-2 text-xs text-destructive">{copyError}</p> : null}
          {!revealed ? (
            <p className="mt-2 text-xs text-muted-foreground">
              密钥默认遮蔽保护，点击「显示」可核对明文。
            </p>
          ) : null}
        </CardContent>
      </Card>

      {usage ? (
        <pre className="soft-scrollbar overflow-x-auto rounded-xl border border-border bg-surface/60 px-3.5 py-2.5 font-mono text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
          {usage}
        </pre>
      ) : null}

      <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border bg-card p-3 text-xs leading-relaxed text-foreground transition-colors hover:bg-surface/60">
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(event) => setAcknowledged(event.target.checked)}
          className="mt-0.5 size-4 shrink-0 rounded accent-accent"
        />
        <span>
          我已把密钥保存到安全位置（如环境变量或密钥管理服务），并了解关闭后无法再次查看。
        </span>
      </label>

      <div className="flex justify-end">
        <Button type="button" disabled={!acknowledged} onClick={onAcknowledge}>
          我已妥善保存，完成
        </Button>
      </div>
    </div>
  );
}
