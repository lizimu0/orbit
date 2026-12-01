import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import {
  SsrfError,
  type UrlGuardOptions,
  type VettedUrl,
  vetRedirect,
  vetUrl,
} from './ssrf-guard.js';

/**
 * 把 HTTP 请求钉在**已经校验过的那批 IP** 上。
 *
 * ── 为什么必须这样做（第十四轮）──
 *
 *   `vetUrl()` 解析域名 → 发现解析结果是内网地址 → 拒绝。
 *   但随后 `fetch(url)` 会**再解析一次** —— 这两次解析之间，
 *   攻击者控制的 DNS 可以改答案（DNS rebinding，TTL 设 0 即可）。
 *
 *   时序：
 *     t0  vetUrl('evil.com')  → 1.2.3.4（公网，放行）
 *     t1  （DNS 改指向 169.254.169.254 / 内网）
 *     t2  fetch('evil.com')   → 169.254.169.254  ← **检查被绕过**
 *
 *   修法与 `webhook-deliver.ts` 完全一致：让 `vetUrl` 的解析结果
 *   成为**唯一的连接目标**，请求层不再自己解析。TLS SNI 与 Host 头
 *   仍用原域名（否则证书校验失败），只是把"连哪个 IP"钉死。
 *
 * ── 为什么不直接用 undici 的 Agent ──
 *
 *   `undici` 不是本仓库的直接依赖（Node 内置 fetch 用的是内部副本，
 *   无法注入自定义 dispatcher）。所以这里用 node:http/https 的
 *   `lookup` 选项 —— 那是 Node 官方支持的"自定义解析"入口。
 */
function pinnedLookup(resolvedIps: string[]): LookupFunction {
  const addresses = resolvedIps.map((address) => ({ address, family: isIP(address) }));
  return (_hostname, options, callback) => {
    const selected = addresses.filter(({ family }) => !options.family || options.family === family);
    if (options.all && selected.length) {
      callback(null, selected);
    } else if (selected[0]) {
      callback(null, selected[0].address, selected[0].family);
    } else {
      callback(new Error('没有匹配请求地址族的安全 IP'), '');
    }
  };
}

/**
 * 发一次请求，**连接目标由 vettedIps 决定**（不再自己解析域名）。
 *
 * 返回标准 `Response`，让上层逻辑（重定向处理、body.cancel）无需改动。
 */
async function requestPinned(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number },
  vettedIps: string[],
): Promise<Response> {
  const target = new URL(url);
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;

  return new Promise<Response>((resolve, reject) => {
    const req = send(
      target,
      {
        method: init.method,
        headers: init.headers,
        // TLS SNI / Host 仍用原域名；只有"连哪个 IP"被钉死
        agent: false,
        lookup: pinnedLookup(vettedIps),
        signal: AbortSignal.timeout(init.timeoutMs),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve(
            new Response(chunks.length > 0 ? Buffer.concat(chunks) : null, {
              status: res.statusCode ?? 0,
              statusText: res.statusMessage ?? '',
              headers: Object.entries(res.headers).flatMap(([key, value]) =>
                value === undefined
                  ? []
                  : Array.isArray(value)
                    ? value.map((v) => [key, v] as [string, string])
                    : [[key, value] as [string, string]],
              ),
            }),
          );
        });
        res.on('error', reject);
      },
    );
    req.once('error', reject);
    req.end(init.body);
  });
}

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

/** 跨跳共享的可变状态（重定向会改写 url/method/body/headers） */
interface RedirectState {
  currentUrl: string;
  /** 历史所有跳的 IP（用于日志审计与返回结果） */
  resolvedIps: string[];
  /** 当前这一跳的 IP —— 实际建立连接时用的就是它 */
  hopResolvedIps: string[];
  method: string;
  body?: string;
  headers: Record<string, string>;
}

const CREDENTIAL_HEADER_RE =
  /^(authorization|cookie|proxy-authorization|x-api-key.*|.*token.*|.*secret.*)$/i;

/**
 * 跨源重定向的副作用（在更新 currentUrl **之前**调用）：
 *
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
function applyRedirectRules(state: RedirectState, nextUrl: URL, status: number): void {
  const prevOrigin = new URL(state.currentUrl).origin;
  const nextOrigin = nextUrl.origin;
  if (prevOrigin !== nextOrigin) {
    for (const key of Object.keys(state.headers)) {
      if (CREDENTIAL_HEADER_RE.test(key.toLowerCase())) {
        delete state.headers[key];
      }
    }
  }

  const shouldDowngradeToGet =
    status === 303 || ((status === 301 || status === 302) && state.method.toUpperCase() === 'POST');
  if (shouldDowngradeToGet) {
    state.method = 'GET';
    state.body = undefined;
    // GET 不应再带 content-type（会让某些服务端困惑）
    for (const key of Object.keys(state.headers)) {
      if (key.toLowerCase() === 'content-type') delete state.headers[key];
    }
  }
}

/**
 * 校验并推进到重定向目标。
 *
 * 返回 `result` 表示这次跳转失败（调用方直接返回它）；
 * 返回 `null` 表示状态已推进到下一跳。
 */
async function followRedirect(
  state: RedirectState,
  hopResponse: Response,
  hop: number,
  options: HttpToolOptions,
  startedAt: number,
): Promise<ToolExecutionResult | null> {
  const fail = (status: number, error: string): ToolExecutionResult => ({
    ok: false,
    status,
    body: null,
    finalUrl: state.currentUrl,
    resolvedIps: state.resolvedIps,
    latencyMs: Date.now() - startedAt,
    error,
  });

  const location = hopResponse.headers.get('location');
  if (!location) {
    return fail(hopResponse.status, `收到重定向响应（${hopResponse.status}）但没有 Location 头`);
  }
  if (hop === MAX_REDIRECTS) {
    return fail(hopResponse.status, `重定向次数超过上限 ${MAX_REDIRECTS}`);
  }

  try {
    /**
     * ⚠️ 关键：重定向复验**不能用**调用方的 allowPrivateNetwork。
     *    工具可能被显式允许访问内网（如内部 API），
     *    但「初始 URL 允许内网」不等于「重定向到任何内网都允许」——
     *    那会让一个合法的内部服务把我们 302 到 Redis / 元数据服务。
     *    所以重定向一律按最严格策略校验。
     */
    const nextVetted = await vetRedirect(location, state.currentUrl, {
      ...options,
      allowPrivateNetwork: false,
    });

    applyRedirectRules(state, nextVetted.url, hopResponse.status);

    state.currentUrl = nextVetted.url.toString();
    state.resolvedIps = [...state.resolvedIps, ...nextVetted.resolvedIps];
    // 下一跳只钉自己的 IP（重定向目标已单独过 vetRedirect 校验）
    state.hopResolvedIps = nextVetted.resolvedIps;
    return null;
  } catch (error) {
    return fail(
      hopResponse.status,
      error instanceof SsrfError
        ? `重定向目标被拒绝：${error.message}（${error.code}）`
        : `重定向目标非法：${String(error)}`,
    );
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

/** 发一跳请求；传输层失败时返回归一化的错误结果 */
async function sendHop(
  state: RedirectState,
  injectedFetch: typeof fetch | undefined,
  timeoutMs: number,
  startedAt: number,
): Promise<{ response: Response } | { result: ToolExecutionResult }> {
  try {
    /**
     * ⚠️ **请求必须钉在已校验的 IP 上（第十四轮）。**
     *
     *   早期这里直接 `fetch(currentUrl)` —— 那是**第二次 DNS 解析**。
     *   `vetUrl` 与 `fetch` 之间若发生 DNS rebinding，检查就被绕过：
     *     t0  vetUrl('evil.com') → 1.2.3.4（公网，放行）
     *     t1  DNS 改指向 169.254.169.254
     *     t2  fetch('evil.com')  → 元数据服务  ← 检查失效
     *
     *   现在把 `vetUrl` 的结果作为唯一连接目标（`pinnedLookup`）。
     *
     *   测试注入 `fetchImpl` 时仍走旧路径：单测不涉及真实 DNS，
     *   保留注入点是为了让重定向/凭据剥离等逻辑可测。
     */
    const response = injectedFetch
      ? await injectedFetch(state.currentUrl, {
          method: state.method,
          headers: state.headers,
          ...(state.body !== undefined ? { body: state.body } : {}),
          // **关键**：绝不自动跟随。跟随就等于把 SSRF 防护作废。
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        })
      : await requestPinned(
          state.currentUrl,
          {
            method: state.method,
            headers: state.headers,
            ...(state.body !== undefined ? { body: state.body } : {}),
            timeoutMs,
          },
          state.hopResolvedIps,
        );
    return { response };
  } catch (error) {
    return {
      result: {
        ok: false,
        status: 0,
        body: null,
        finalUrl: state.currentUrl,
        resolvedIps: state.resolvedIps,
        latencyMs: Date.now() - startedAt,
        error: `请求失败：${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
}

/** 读取响应体并归一化为最终结果 */
async function finishWithResponse(
  response: Response,
  state: RedirectState,
  startedAt: number,
): Promise<ToolExecutionResult> {
  const { currentUrl, resolvedIps } = state;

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
  /**
   * ⚠️ **必须保留"是否显式注入"这个信息（第十四轮）。**
   *
   *   早期写 `options.fetchImpl ?? fetch` —— 生产环境也总是有值（默认全局 fetch），
   *   于是"有没有注入"无从区分。下面的 SSRF 修复要靠这个判断：
   *     · 显式注入（测试）→ 走注入实现，不涉及真实 DNS
   *     · 未注入（生产）  → 必须走 pinned lookup，否则 DNS rebinding 可绕过检查
   *
   *   直接判 `options.fetchImpl !== undefined` 而不是判变量是否有值。
   */
  const injectedFetch = options.fetchImpl;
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
  const method = config.method ?? 'GET';
  let body: string | undefined;
  if (method !== 'GET' && config.bodyTemplate) {
    body = renderTemplate(config.bodyTemplate, scope);
    if (!headers['content-type']) {
      headers['content-type'] = 'application/json';
    }
  }

  const state: RedirectState = {
    currentUrl: vetted.url.toString(),
    resolvedIps: vetted.resolvedIps,
    hopResolvedIps: vetted.resolvedIps,
    method,
    body,
    headers,
  };

  // --- 3) 发请求（手动处理重定向） ---
  let response: Response | null = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const sent = await sendHop(state, injectedFetch, timeoutMs, startedAt);
    if ('result' in sent) return sent.result;
    const hopResponse = sent.response;

    // 304 之类非 3xx 重定向：直接当作结果
    if (hopResponse.status < 300 || hopResponse.status >= 400) {
      response = hopResponse;
      break;
    }

    const redirectResult = await followRedirect(state, hopResponse, hop, options, startedAt);
    if (redirectResult) return redirectResult;
  }

  if (!response) {
    return {
      ok: false,
      status: 0,
      body: null,
      finalUrl: state.currentUrl,
      resolvedIps: state.resolvedIps,
      latencyMs: Date.now() - startedAt,
      error: '请求未得到响应',
    };
  }

  return finishWithResponse(response, state, startedAt);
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
