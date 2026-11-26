'use client';

import { Button, Card, CardContent, cn } from '@orbit/ui';
import { AlertCircle, Check, Copy, Eye, EyeOff } from 'lucide-react';
import { useState } from 'react';

/**
 * 一次性密钥展示。
 *
 * 为什么单独做成组件并且这么"啰嗦"：
 *   明文密钥**只在创建时出现一次**，数据库里只有哈希。
 *   用户如果关掉弹窗后才发现没复制，就只能吊销重建——这是个不可逆的用户损失。
 *
 * 所以这里做了三重保护：
 *   1. 默认遮蔽显示，强制用户点「显示」才看到明文（避免旁人瞥见）
 *   2. 提供「复制」按钮 + 明确的复制成功反馈
 *   3. 必须勾选「我已保存」才能关闭（防止误点关闭）
 *
 * 真实产品里这三点缺一不可，否则客服工单会大量集中在「密钥没保存」。
 */
export function SecretReveal({
  title,
  description,
  secret,
  /** 使用提示（如「放在环境变量里」或「用于验签」） */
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
      // 3 秒后恢复按钮文案，避免一直显示「已复制」
      setTimeout(() => setCopied(false), 3000);
    } catch {
      // 非 HTTPS 或权限被拒时 clipboard API 不可用
      setCopyError('复制失败，请手动选中下面的密钥文本复制');
    }
  };

  return (
    <div className="space-y-3">
      <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2">
        <p className="flex items-center gap-1.5 text-xs font-medium text-amber-700">
          <AlertCircle className="size-3.5 shrink-0" />
          这是唯一一次显示完整密钥，关闭后无法再次查看
        </p>
      </div>

      <div>
        <h3 className="text-sm font-medium">{title}</h3>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>

      {/* 密钥显示区 */}
      <Card>
        <CardContent className="p-3">
          <div className="flex items-center gap-2">
            <code
              className={cn(
                'min-w-0 flex-1 break-all rounded bg-muted/60 px-2 py-1.5 font-mono text-xs',
                !revealed && 'select-none blur-[3px]',
              )}
            >
              {secret}
            </code>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setRevealed((prev) => !prev)}
              title={revealed ? '隐藏' : '显示'}
            >
              {revealed ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
            </Button>

            <Button type="button" variant="outline" size="sm" onClick={() => void handleCopy()}>
              {copied ? (
                <>
                  <Check className="mr-1 size-3.5 text-emerald-600" />
                  已复制
                </>
              ) : (
                <>
                  <Copy className="mr-1 size-3.5" />
                  复制
                </>
              )}
            </Button>
          </div>

          {copyError && <p className="mt-2 text-xs text-destructive">{copyError}</p>}
          {!revealed && (
            <p className="mt-2 text-xs text-muted-foreground">密钥默认隐藏，点右侧眼睛图标显示。</p>
          )}
        </CardContent>
      </Card>

      {usage && (
        <div className="rounded-md bg-muted/50 px-3 py-2">
          <p className="text-xs text-muted-foreground">{usage}</p>
        </div>
      )}

      {/* 强制确认 */}
      <label className="flex cursor-pointer items-start gap-2 text-xs">
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(event) => setAcknowledged(event.target.checked)}
          className="mt-0.5 size-3.5 shrink-0"
        />
        <span>
          我已把密钥保存到安全位置（如环境变量或密钥管理服务）。我了解关闭后无法再次查看。
        </span>
      </label>

      <div className="flex justify-end">
        <Button type="button" disabled={!acknowledged} onClick={onAcknowledge}>
          完成
        </Button>
      </div>
    </div>
  );
}
