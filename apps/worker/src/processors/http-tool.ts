import {
  SsrfError,
  type UrlGuardOptions,
  type VettedUrl,
  vetRedirect,
  vetUrl,
} from './ssrf-guard.js';

/**
 * HTTP 工具执行器。
 *
 * 安全约束（每一条都对应一种真实攻击）：
 *   1. 请求前 vetUrl：协议 + 私网 IP + 白名单
 *   2. `redirect: 'manual'`：**绝不自动跟随**。
 *      否则合法 URL 302 到 169.254.169.254 就绕过全部防护。
 *   3. 重定向目标必须重新过 vetRedirect（最多跟 3 跳，每跳都验）
 *   4. 响应体大小上限：防止 1GB 响应把内存打爆
 *   5. 超时：连接与总时长都限制
 *
 * 为什么不复用 @orbit/llm 的 HTTP 驱动：
 *   那个是给模型 API 用的（固定 baseUrl、无 SSRF 顾虑）。
 *   工具调用面对的是**用户配置的任意 URL**，防护要求完全不同，
 *   混在一起会让两边的安全假设互相污染。
 */

export interface HttpToolConfig {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** 额外请求头；值支持 {{var}} 模板占位 */
  headers?: Record<string, string>;
  /** 请求体模板（JSON 字符串，支持 {{var}} 占位）；仅非 GET 使用 */
  bodyTemplate?: string;
  /** 超时，默认 30s */
  timeoutMs?: number;
}

export interface ToolExecutionInput {
  /** 模型给出的参数，用于模板占位替换 */
  args: Record<string, unknown>;
  /** 额外上下文（如 run.input），同样可用于占位 */
  context?: Record<string, unknown>;
}

export interface ToolExecutionResult {
  ok: boolean;
  status: number;
  /** 解析后的响应体（JSON 或纯文本） */
  body: unknown;
  /** 实际请求的最终 URL（含重定向后） */
  finalUrl: string;
  /** 经过校验的 IP（审计用） */
  resolvedIps: string[];
  latencyMs: number;
  error?: string;
}

/** 响应体上限：1MB。工具调用返回的是结构化数据，不需要更大的。 */
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** 最多跟随的重定向次数 */
const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 30_000;

export interface HttpToolOptions extends UrlGuardOptions {
  /** 自定义 fetch（测试注入） */
  fetchImpl?: typeof fetch;
}

/**
 * 模板替换：`{{key}}` 从 args 取，取不到则从 context 取。
 *
 * 不做表达式求值：工具的入参是**数据**，不是逻辑。
 * 需要逻辑时在图的 transform 节点里算好，再把结果作为 args 传入。
 */
export function renderTemplate(template: string, scope: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (_match, path: string) => {
    const value = resolvePath(path, scope);
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  });
}

function resolvePath(path: string, scope: Record<string, unknown>): unknown {
  const segments = path.split('.').filter(Boolean);
  let current: unknown = scope;
  for (const segment of segments) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * 执行 HTTP 工具。
 *
 * 所有错误都被归一化为 `ok: false` 而不是抛出：
 *   工具调用失败应该让 Agent 知道「这个工具不能用了」并决定下一步，
 *   而不是让整个 run 崩溃。
 */
export async function executeHttpTool(
  config: HttpToolConfig,
  input: ToolExecutionInput,
  options: HttpToolOptions = {},
): Promise<ToolExecutionResult> {
  const startedAt = Date.now();
  const fetchImpl = options.fetchImpl ?? fetch;
  // let：跨源 301/302/303 重定向需要按 RFC 降级为 GET
  let method = config.method ?? 'GET';
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const scope: Record<string, unknown> = { ...input.context, ...input.args };

  // --- 1) 模板替换 ---
  const renderedUrl = renderTemplate(config.url, scope);

  // --- 2) URL 安全校验（发请求之前） ---
  let vetted: VettedUrl;
  try {
    vetted = await vetUrl(renderedUrl, options);
  } catch (error) {
    return {
      ok: false,
      status: 0,
      body: null,
      finalUrl: renderedUrl,
      resolvedIps: [],
      latencyMs: Date.now() - startedAt,
      error: error instanceof SsrfError ? `${error.message}（${error.code}）` : String(error),
    };
  }

  const headers: Record<string, string> = {
    accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
    'user-agent': 'Orbit-ToolCall/1.0',
  };
  for (const [key, value] of Object.entries(config.headers ?? {})) {
    headers[key.toLowerCase()] = renderTemplate(value, scope);
  }

  // 非 GET 才带 body
  let body: string | undefined;
  if (method !== 'GET' && config.bodyTemplate) {
    const rendered = renderTemplate(config.bodyTemplate, scope);
    body = rendered;
    if (!headers['content-type']) {
      headers['content-type'] = 'application/json';
    }
  }

  // --- 3) 发请求（手动处理重定向） ---
  let currentUrl = vetted.url.toString();
  let resolvedIps = vetted.resolvedIps;
  let response: Response | null = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let hopResponse: Response;
    try {
      hopResponse = await fetchImpl(currentUrl, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        // **关键**：绝不自动跟随。跟随就等于把 SSRF 防护作废。
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return {
        ok: false,
        status: 0,
        body: null,
        finalUrl: currentUrl,
        resolvedIps,
        latencyMs: Date.now() - startedAt,
        error: `请求失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // 304 之类非 3xx 重定向：直接当作结果
    if (hopResponse.status < 300 || hopResponse.status >= 400) {
      response = hopResponse;
      break;
    }

    const location = hopResponse.headers.get('location');
    if (!location) {
      return {
        ok: false,
        status: hopResponse.status,
        body: null,
        finalUrl: currentUrl,
        resolvedIps,
        latencyMs: Date.now() - startedAt,
        error: `收到重定向响应（${hopResponse.status}）但没有 Location 头`,
      };
    }

    if (hop === MAX_REDIRECTS) {
      return {
        ok: false,
        status: hopResponse.status,
        body: null,
        finalUrl: currentUrl,
        resolvedIps,
        latencyMs: Date.now() - startedAt,
        error: `重定向次数超过上限 ${MAX_REDIRECTS}`,
      };
    }

    // --- 4) 重定向目标必须重新过一遍防护 ---
    // ⚠️ 关键：重定向复验**不能用**调用方的 allowPrivateNetwork。
    //    工具可能被显式允许访问内网（如内部 API），
    //    但「初始 URL 允许内网」不等于「重定向到任何内网都允许」——
    //    那会让一个合法的内部服务把我们 302 到 Redis / 元数据服务。
    //    所以重定向一律按最严格策略校验。
    try {
      const nextVetted = await vetRedirect(location, currentUrl, {
        ...options,
        allowPrivateNetwork: false,
      });

      /**
       * ⚠️ **跨源重定向必须剥离凭证与 body。**
       *
       * 原始实现把 `headers` 原样带到下一跳：
       *   - `Authorization` / `Cookie` / 自定义 API Key 头 → **泄露给第三方站点**
       *   - POST 的 body 继续发给重定向目标 → 内部数据外泄
       *
       * 这与浏览器行为不一致，也是 OWASP 明确列出的风险：
       * 攻击者只需让一个合法 URL 302 到自己的服务器，就能拿到调用方的全部凭据。
       *
       * 规则（按 Fetch 规范简化）：
       *   1. 跨源 → 删除所有凭证类头
       *   2. 301/302 且原方法为 POST → 降级为 GET（浏览器同款行为）
       *      303 → 一律 GET
       *      307/308 → 保持方法与 body
       */
      const prevOrigin = new URL(currentUrl).origin;
      const nextOrigin = nextVetted.url.origin;
      if (prevOrigin !== nextOrigin) {
        for (const key of Object.keys(headers)) {
          const lower = key.toLowerCase();
          if (
            lower === 'authorization' ||
            lower === 'cookie' ||
            lower === 'proxy-authorization' ||
            lower.startsWith('x-api-key') ||
            lower.includes('token') ||
            lower.includes('secret')
          ) {
            delete headers[key];
          }
        }
      }

      // 方法/body 转换（无 3xx 时不变）
      const status = hopResponse.status;
      const shouldDowngradeToGet =
        status === 303 || ((status === 301 || status === 302) && method.toUpperCase() === 'POST');
      if (shouldDowngradeToGet) {
        method = 'GET';
        body = undefined;
        // GET 不应再带 content-type（会让某些服务端困惑）
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === 'content-type') delete headers[key];
        }
      }

      currentUrl = nextVetted.url.toString();
      resolvedIps = [...resolvedIps, ...nextVetted.resolvedIps];
    } catch (error) {
      return {
        ok: false,
        status: hopResponse.status,
        body: null,
        finalUrl: currentUrl,
        resolvedIps,
        latencyMs: Date.now() - startedAt,
        error:
          error instanceof SsrfError
            ? `重定向目标被拒绝：${error.message}（${error.code}）`
            : `重定向目标非法：${String(error)}`,
      };
    } finally {
      /**
       * ⚠️ 必须关闭上一跳的响应体。
       *
       * `redirect: 'manual'` 下 3xx 响应也带 body（通常是错误页），
       * 不 cancel 会一直占着连接/socket —— 重定向链一长就可能耗尽连接池。
       */
      await hopResponse.body?.cancel().catch(() => undefined);
    }
  }

  if (!response) {
    return {
      ok: false,
      status: 0,
      body: null,
      finalUrl: currentUrl,
      resolvedIps,
      latencyMs: Date.now() - startedAt,
      error: '请求未得到响应',
    };
  }

  // --- 5) 读取响应体（有大小上限） ---
  let text: string;
  try {
    text = await readLimited(response, MAX_RESPONSE_BYTES);
  } catch (error) {
    return {
      ok: false,
      status: response.status,
      body: null,
      finalUrl: currentUrl,
      resolvedIps,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  // JSON 能解析就解析，否则保留文本（工具可能返回 HTML/CSV）
  let parsed: unknown = text;
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('json') || /^\s*[[{]/.test(text)) {
    try {
      parsed = JSON.parse(text);
    } catch {
      // 声明是 JSON 但解析失败：保留原文，让模型自己判断
      parsed = text;
    }
  }

  return {
    ok: response.ok,
    status: response.status,
    body: parsed,
    finalUrl: currentUrl,
    resolvedIps,
    latencyMs: Date.now() - startedAt,
    ...(response.ok ? {} : { error: `HTTP ${response.status}` }),
  };
}

/** 按上限读取响应体，超出则截断并注明（而不是 OOM） */
async function readLimited(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const nextTotal = total + value.byteLength;
      if (nextTotal > maxBytes) {
        // 关键：只追加**剩余额度内**的那部分字节，
        // 不能把整块都塞进去（那会让超出上限）。
        const remaining = Math.max(0, maxBytes - total);
        if (remaining > 0) {
          text += decoder.decode(value.subarray(0, remaining), { stream: false });
        }
        text += `\n…（响应超过 ${Math.round(maxBytes / 1024)}KB 上限，已截断）`;
        // 主动取消剩余流：不读完既省内存也省上游带宽
        await reader.cancel().catch(() => undefined);
        break;
      }

      total = nextTotal;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }

  return text;
}
