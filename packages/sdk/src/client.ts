import { HttpClient, OrbitApiError, type OrbitClientOptions } from './http.js';
import { findBoundary, parseFrame } from './sse.js';
import type {
  ChatCitation,
  ChatCommandResult,
  ChatStreamHandle,
  CreateKnowledgeBaseInput,
  DocumentDto,
  KnowledgeBase,
  Project,
  SseEvent,
  UploadResult,
} from './types.js';

/** 流式聚合状态（句柄上通过 getter 暴露） */
interface StreamState {
  text: string;
  citations: ChatCitation[];
  usage: { inputTokens: number; outputTokens: number } | null;
  runId: string;
  finished: boolean;
  error: string | null;
}

/**
 * 把单个事件应用到聚合状态。
 *
 * 抽成独立函数的原因：它必须与「yield 事件」保持严格顺序——
 * 先更新状态再 yield，调用方在循环体里读 stream.text 才能拿到含当前事件的值。
 * 内联在生成器里容易在后续改动中被不小心调换顺序。
 */
function applyToState(state: StreamState, event: SseEvent): void {
  switch (event.type) {
    case 'start':
      state.runId = event.runId;
      break;
    case 'citations':
      state.citations = event.citations as ChatCitation[];
      break;
    case 'token':
      state.text += event.delta;
      break;
    case 'usage':
      state.usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
      break;
    case 'error':
      // RETRIEVAL_DEGRADED 是降级提示，不算失败
      if (event.code !== 'RETRIEVAL_DEGRADED') state.error = event.message;
      break;
    default:
      break;
  }
}

/**
 * Orbit SDK 客户端。
 *
 * 类型全部来自 @orbit/contracts —— 与后端共用同一份 Zod schema，
 * 所以「后端改了字段、SDK 没同步」这类问题在编译期就能发现。
 * 这是 SDK 相比手写 fetch 的核心价值。
 *
 * 用法：
 * ```ts
 * const orbit = new OrbitClient({ baseUrl: 'https://api.orbit.dev', apiKey: process.env.ORBIT_KEY! });
 *
 * const stream = await orbit.chat.stream({ messages: [{ role: 'user', content: '退款多久' }] });
 * for await (const event of stream) {
 *   if (event.type === 'token') process.stdout.write(event.delta);
 * }
 * console.log(stream.text);      // 流结束后可读
 * ```
 */
export class OrbitClient {
  private readonly http: HttpClient;

  readonly chat: ChatResource;
  readonly documents: DocumentResource;
  readonly knowledgeBases: KnowledgeBaseResource;
  readonly projects: ProjectResource;

  constructor(options: OrbitClientOptions) {
    if (!options.baseUrl) {
      throw new Error('OrbitClient 需要 baseUrl（如 https://api.orbit.dev）');
    }
    this.http = new HttpClient(options);

    this.chat = new ChatResource(this.http);
    this.documents = new DocumentResource(this.http, options);
    this.knowledgeBases = new KnowledgeBaseResource(this.http);
    this.projects = new ProjectResource(this.http);
  }
}

// ---------------------------------------------------------------------------
// 对话
// ---------------------------------------------------------------------------

export interface ChatStreamOptions {
  messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
  knowledgeBaseIds?: string[];
  route?: string;
  projectId?: string;
  temperature?: number;
  maxTokens?: number;
  /** 中止生成（用户点「停止」） */
  signal?: AbortSignal;
}

class ChatResource {
  constructor(private readonly http: HttpClient) {}

  private buildBody(
    options: Omit<ChatStreamOptions, 'signal'>,
    stream: boolean,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      messages: options.messages,
      stream,
      route: options.route ?? 'smart',
      knowledgeBaseIds: options.knowledgeBaseIds ?? [],
    };
    if (options.projectId) body.projectId = options.projectId;
    if (options.temperature !== undefined) body.temperature = options.temperature;
    if (options.maxTokens !== undefined) body.maxTokens = options.maxTokens;
    return body;
  }

  /**
   * 流式问答。返回可迭代句柄，同时暴露聚合结果。
   */
  async stream(options: ChatStreamOptions): Promise<ChatStreamHandle> {
    const response = await this.http.streamRequest({
      method: 'POST',
      path: '/chat',
      body: this.buildBody(options, true),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    return createStreamHandle(response, options.signal);
  }

  /** 非流式问答：一次性拿到完整回答 */
  async complete(options: Omit<ChatStreamOptions, 'signal'>): Promise<ChatCommandResult> {
    return this.http.request<ChatCommandResult>({
      method: 'POST',
      path: '/chat',
      body: this.buildBody(options, false),
    });
  }
}

/**
 * 把 Response 包装成「可迭代 + 带聚合字段」的句柄。
 *
 * 实现要点：
 *   1. 用**异步队列**把「回调式解析」桥接成 async iteration；
 *   2. 只允许迭代一次（SSE 流不可重放），重复迭代给出明确错误；
 *   3. 聚合字段（text/citations/usage）在迭代过程中实时更新，
 *      所以调用方可以「边迭代边读 text」，也可以在结束后读。
 *
 * 为什么不用纯 AsyncGenerator：
 *   生成器只能被消费一次，且无法同时暴露「当前已累积的文本」。
 *   调用方常常需要两者（打字机效果 + 结束后拿全文）。
 */
function createStreamHandle(response: Response, signal?: AbortSignal): ChatStreamHandle {
  let consumed = false;

  const state: StreamState = {
    text: '',
    citations: [] as ChatStreamHandle['citations'],
    usage: null as ChatStreamHandle['usage'],
    runId: '',
    finished: false,
    error: null as string | null,
  };

  /**
   * 逐事件产出。
   *
   * 关键约束：**生成器每次 yield 前只消费一个事件**。
   *   如果让 start() 在后台跑完整个流，调用方在迭代过程中读 stream.text
   *   会拿到「最终值」而不是「当前值」——打字机效果就失效了。
   *   所以这里用「拉模式」：迭代器取一个，才处理下一个。
   */
  async function* events(): AsyncGenerator<SseEvent> {
    if (consumed) {
      throw new Error('该 SSE 流已被消费，不能重复迭代。请重新调用 chat.stream()。');
    }
    consumed = true;

    const reader = response.body?.getReader();
    if (!reader) {
      state.error = '响应没有 body，无法读取 SSE 流';
      state.finished = true;
      return;
    }

    yield* pump(reader);
  }

  /** 实际读取循环：逐帧解析并更新聚合状态 */
  async function* pump(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<SseEvent> {
    const decoder = new TextDecoder();
    let buffer = '';
    const combinedSignal = signal ?? undefined;

    /**
     * 把 buffer 里所有完整帧解析出来并清空对应片段。
     * 一次 read 可能携带多帧，统一在这里收集，主循环只负责 yield。
     */
    const drainFrames = (): SseEvent[] => {
      const events: SseEvent[] = [];
      let boundary = findBoundary(buffer);
      while (boundary !== -1) {
        const raw = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary.length);
        boundary = findBoundary(buffer);

        const event = parseFrame(raw);
        if (event) events.push(event);
      }
      return events;
    };

    try {
      while (true) {
        if (combinedSignal?.aborted) break;

        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        for (const event of drainFrames()) {
          // 先更新聚合状态，再 yield —— 保证调用方读到的是「含当前事件」的值
          applyToState(state, event);
          yield event;

          if (event.type === 'done') {
            state.finished = true;
            return;
          }
        }
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        state.error = error instanceof Error ? error.message : String(error);
      }
    } finally {
      state.finished = true;
      reader.releaseLock();
    }
  }

  return {
    [Symbol.asyncIterator]: () => events(),
    get text() {
      return state.text;
    },
    get citations() {
      return state.citations;
    },
    get usage() {
      return state.usage;
    },
    get runId() {
      return state.runId;
    },
    get finished() {
      return state.finished;
    },
    get error() {
      return state.error;
    },
  } as ChatStreamHandle;
}

// ---------------------------------------------------------------------------
// 文档
// ---------------------------------------------------------------------------

class DocumentResource {
  constructor(
    private readonly http: HttpClient,
    private readonly options: OrbitClientOptions,
  ) {}

  /**
   * 上传文档。
   *
   * 用原生 fetch 而非 HttpClient.request：上传必须让运行时自己生成
   * multipart boundary（手写 boundary 极易出错）。
   */
  async upload(params: {
    knowledgeBaseId: string;
    file: Blob;
    fileName: string;
  }): Promise<UploadResult> {
    const form = new FormData();
    form.append('file', params.file, params.fileName);

    const base = this.options.baseUrl.replace(/\/+$/, '');
    const url = `${base}/v1/knowledge-bases/${encodeURIComponent(params.knowledgeBaseId)}/documents`;

    const headers: Record<string, string> = { 'user-agent': 'orbit-sdk/0.1.0' };
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;

    const response = await (this.options.fetch ?? fetch)(url, {
      method: 'POST',
      body: form,
      headers,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let code = `HTTP_${response.status}`;
      let message = `上传失败（HTTP ${response.status}）`;
      try {
        const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
        if (parsed.error?.code) code = parsed.error.code;
        if (parsed.error?.message) message = parsed.error.message;
      } catch {
        if (text) message = text.slice(0, 200);
      }
      throw new OrbitApiError({ code, message, status: response.status });
    }

    return response.json() as Promise<UploadResult>;
  }

  async list(params: {
    knowledgeBaseId: string;
    limit?: number;
    cursor?: string;
    status?: 'PENDING' | 'PROCESSING' | 'READY' | 'FAILED';
  }): Promise<{ items: DocumentDto[]; nextCursor: string | null; total: number }> {
    return this.http.request({
      method: 'GET',
      path: `/knowledge-bases/${encodeURIComponent(params.knowledgeBaseId)}/documents`,
      query: {
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
        ...(params.cursor ? { cursor: params.cursor } : {}),
        ...(params.status ? { status: params.status } : {}),
      },
    });
  }

  async delete(documentId: string): Promise<void> {
    await this.http.request<void>({
      method: 'DELETE',
      path: `/documents/${encodeURIComponent(documentId)}`,
    });
  }
}

// ---------------------------------------------------------------------------
// 知识库
// ---------------------------------------------------------------------------

class KnowledgeBaseResource {
  constructor(private readonly http: HttpClient) {}

  async list(params?: { projectId?: string; limit?: number }): Promise<{
    items: KnowledgeBase[];
    total: number;
  }> {
    return this.http.request({
      method: 'GET',
      path: '/knowledge-bases',
      query: {
        ...(params?.projectId ? { projectId: params.projectId } : {}),
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
      },
    });
  }

  async create(input: CreateKnowledgeBaseInput): Promise<KnowledgeBase> {
    return this.http.request({ method: 'POST', path: '/knowledge-bases', body: input });
  }

  async get(id: string): Promise<KnowledgeBase> {
    return this.http.request({ method: 'GET', path: `/knowledge-bases/${encodeURIComponent(id)}` });
  }

  async delete(id: string): Promise<void> {
    await this.http.request<void>({
      method: 'DELETE',
      path: `/knowledge-bases/${encodeURIComponent(id)}`,
    });
  }
}

// ---------------------------------------------------------------------------
// 项目
// ---------------------------------------------------------------------------

class ProjectResource {
  constructor(private readonly http: HttpClient) {}

  async list(params?: { limit?: number; status?: 'ACTIVE' | 'ARCHIVED' }): Promise<{
    items: Project[];
    total: number;
  }> {
    return this.http.request({
      method: 'GET',
      path: '/projects',
      query: {
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        ...(params?.status ? { status: params.status } : {}),
      },
    });
  }

  async create(input: { name: string; description?: string }): Promise<Project> {
    return this.http.request({ method: 'POST', path: '/projects', body: input });
  }
}
