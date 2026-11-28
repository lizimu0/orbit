/**
 * 供应商驱动工厂。
 *
 * 关键设计：凭据解析分两条路
 *   1. 平台密钥（环境变量）—— 默认，用于 FREE 套餐；
 *   2. 租户 BYO 密钥（DB 加密存储）—— 用于 PRO+ 与合规场景。
 * 工厂本身不碰 DB，凭据由调用方通过 `resolveCredential` 注入，
 * 这样 @orbit/llm 保持无状态、可测试。
 */
import type { Provider, ProviderKind } from '../types.js';
import { ProviderError } from '../types.js';
import { AnthropicProvider } from './anthropic.js';
import { OpenAiCompatProvider } from './openai-compat.js';

export interface Credential {
  apiKey: string;
  baseUrl?: string;
  /** Azure 需要 api-version 与 api-key 头 */
  apiVersion?: string;
  authHeader?: 'bearer' | 'api-key';
  label: string;
}

export type CredentialResolver = (
  kind: ProviderKind,
) => Credential | null | Promise<Credential | null>;

const DEFAULT_BASE_URLS: Record<ProviderKind, string | undefined> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta/openai',
  deepseek: 'https://api.deepseek.com/v1',
  dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  moonshot: 'https://api.moonshot.cn/v1',
  'openai-compat': undefined,
  // embedding 专用端点没有默认值：必须显式配置 EMBEDDING_BASE_URL
  'openai-embed': undefined,
  'azure-openai': undefined,
};

/** 从环境变量构造平台级凭据解析器 */
export function envCredentialResolver(source: NodeJS.ProcessEnv = process.env): CredentialResolver {
  return (kind) => {
    switch (kind) {
      case 'openai': {
        const apiKey = source.OPENAI_API_KEY;
        if (!apiKey) return null;
        return {
          apiKey,
          baseUrl: source.OPENAI_BASE_URL || DEFAULT_BASE_URLS.openai,
          label: 'platform:openai',
        };
      }
      case 'openai-embed': {
        /**
         * 向量化专用端点：优先用自己的 key/baseURL，缺省回落到 OPENAI_*。
         *
         * ⚠️ 必须过滤**空字符串**，不能用 `??`。
         *
         * `.env` 里写 `EMBEDDING_API_KEY=`（声明但未填）时，值是 `''` 而非
         * `undefined` —— `??` 只在 null/undefined 时回退，所以 `'' ?? x` 得到 `''`，
         * 随后 `if (!apiKey) return null` 直接失败。
         *
         * 后果：用户在 .env 里留了一行空的 EMBEDDING_API_KEY 占位，
         * 即使 OPENAI_API_KEY 完全可用，embedding 也会报「没有可用候选」——
         * 排查方向会被误导到"供应商没配"。
         */
        const trim = (v: string | undefined): string | undefined => {
          const t = v?.trim();
          return t ? t : undefined;
        };

        /**
         * ⚠️ **key 与 baseUrl 必须成对回退，不能各自独立回退。**
         *
         * 反例（早期实现）：
         *   apiKey  = EMBEDDING_API_KEY ?? OPENAI_API_KEY
         *   baseUrl = EMBEDDING_BASE_URL ?? OPENAI_BASE_URL
         *
         * 如果只配了 `EMBEDDING_BASE_URL=https://api.siliconflow.cn/v1`
         * 而没配 `EMBEDDING_API_KEY`，就会把 **OpenAI 的密钥发给 SiliconFlow**。
         * 这是一次真实的凭据泄露：对方拿到了能用的第三方 key，
         * 而本方日志里看不出任何异常。
         *
         * 正确规则：
         *   - 配了 EMBEDDING_BASE_URL → 必须同时配 EMBEDDING_API_KEY（否则直接失败）
         *   - 完全没配 embedding 专用端点 → 才回退到 OPENAI_* 这一对
         *
         * 宁可明确报错，也不要把一家供应商的密钥发给另一家。
         */
        const embeddingBaseUrl = trim(source.EMBEDDING_BASE_URL);
        const embeddingApiKey = trim(source.EMBEDDING_API_KEY);
        const openaiBaseUrl = trim(source.OPENAI_BASE_URL);
        const openaiApiKey = trim(source.OPENAI_API_KEY);

        if (embeddingBaseUrl) {
          // 用了专用端点：只接受专用 key，绝不回落
          if (!embeddingApiKey) return null;
          return {
            apiKey: embeddingApiKey,
            baseUrl: embeddingBaseUrl,
            label: 'platform:openai-embed',
          };
        }

        // 没配专用端点：整体回退到 OPENAI 这一对（key 与 url 同源）
        if (!openaiApiKey || !openaiBaseUrl) return null;
        return { apiKey: openaiApiKey, baseUrl: openaiBaseUrl, label: 'platform:openai-embed' };
      }
      case 'anthropic': {
        const apiKey = source.ANTHROPIC_API_KEY;
        if (!apiKey) return null;
        return { apiKey, baseUrl: DEFAULT_BASE_URLS.anthropic, label: 'platform:anthropic' };
      }
      case 'google': {
        const apiKey = source.GOOGLE_AI_API_KEY;
        if (!apiKey) return null;
        return { apiKey, baseUrl: DEFAULT_BASE_URLS.google, label: 'platform:google' };
      }
      case 'deepseek': {
        const apiKey = source.DEEPSEEK_API_KEY;
        if (!apiKey) return null;
        return { apiKey, baseUrl: DEFAULT_BASE_URLS.deepseek, label: 'platform:deepseek' };
      }
      case 'dashscope': {
        const apiKey = source.DASHSCOPE_API_KEY;
        if (!apiKey) return null;
        return { apiKey, baseUrl: DEFAULT_BASE_URLS.dashscope, label: 'platform:dashscope' };
      }
      case 'moonshot': {
        const apiKey = source.MOONSHOT_API_KEY;
        if (!apiKey) return null;
        return { apiKey, baseUrl: DEFAULT_BASE_URLS.moonshot, label: 'platform:moonshot' };
      }
      case 'openai-compat': {
        const baseUrl = source.LOCAL_OPENAI_COMPAT_BASE_URL?.trim();
        if (!baseUrl) return null;
        // 本地推理（Ollama / vLLM）通常不校验 key，但要避免把空字符串
        // 塞进 Authorization 头（`Bearer ` 后面什么都没有，有些实现会 401）。
        //
        // `??` 在这里不够：.env 里 `OPENAI_API_KEY=` 得到的是 '' 而非 undefined。
        const localKey = source.OPENAI_API_KEY?.trim();
        return {
          apiKey: localKey || 'not-needed',
          baseUrl,
          label: 'local:compat',
        };
      }
      case 'azure-openai':
        return null;
      default:
        return null;
    }
  };
}

/**
 * 把凭据变成驱动实例。
 * 每次调用都新建实例（无状态、轻量），不缓存——避免密钥轮换后用到旧实例。
 */
export function createProvider(kind: ProviderKind, credential: Credential): Provider {
  switch (kind) {
    case 'anthropic':
      return new AnthropicProvider({
        apiKey: credential.apiKey,
        ...(credential.baseUrl ? { baseUrl: credential.baseUrl } : {}),
        ...(credential.apiVersion ? { apiVersion: credential.apiVersion } : {}),
        credentialLabel: credential.label,
      });

    case 'openai':
    case 'deepseek':
    case 'dashscope':
    case 'moonshot':
    case 'google':
    case 'openai-compat':
    case 'openai-embed':
    case 'azure-openai': {
      const baseUrl = credential.baseUrl ?? DEFAULT_BASE_URLS[kind];
      if (!baseUrl) {
        throw new ProviderError({
          message: `供应商 ${kind} 缺少 baseUrl 配置`,
          kind: 'invalid_request',
          provider: kind,
          retryable: false,
        });
      }
      return new OpenAiCompatProvider({
        kind,
        baseUrl,
        apiKey: credential.apiKey,
        credentialLabel: credential.label,
        ...(credential.authHeader ? { authHeader: credential.authHeader } : {}),
        ...(kind === 'azure-openai' && credential.apiVersion
          ? { defaultHeaders: { 'api-key': credential.apiKey } }
          : {}),
        // 本地小模型往往不支持 json_schema，自动降级
        supportsJsonSchema: kind !== 'openai-compat',
      });
    }

    default: {
      throw new ProviderError({
        message: `不支持的供应商：${String(kind)}`,
        kind: 'invalid_request',
        provider: 'openai',
        retryable: false,
      });
    }
  }
}

/**
 * 组合解析器：先租户 BYO，再回落平台密钥。
 * 这样租户自带上游时，平台不承担成本，也不该收模型费。
 */
export function layeredCredentialResolver(
  tenantResolver: CredentialResolver,
  platformResolver: CredentialResolver,
): CredentialResolver {
  return async (kind) => {
    const byo = await tenantResolver(kind);
    if (byo) return byo;
    return platformResolver(kind);
  };
}
