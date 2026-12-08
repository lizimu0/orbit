import { HttpClient, OrbitApiError, type OrbitClientOptions } from './http.js';
import { readSseEvents } from './sse.js';
import type {
  ChatCitation,
  ChatCommandResult,
  ChatStreamHandle,
  CreateKnowledgeBaseInput,
  DocumentDto,
  KnowledgeBase,
  ListPage,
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
  conversationId?: string;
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
      state.conversationId = event.conversationId;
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
  /** 继续已有会话；仍需提供本轮要交给模型的消息上下文 */
  conversationId?: string;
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
    if (options.conversationId) body.conversationId = options.conversationId;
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
 * 每次迭代只消费一个事件，使 `text` 等字段可以边迭代边读取。
 */
function createStreamHandle(response: Response, signal?: AbortSignal): ChatStreamHandle {
  let consumed = false;

  const state: StreamState = {
    text: '',
    citations: [],
    usage: null,
    runId: '',
    finished: false,
    error: null,
  };

  async function* events(): AsyncGenerator<SseEvent> {
    if (consumed) {
      throw new Error('该 SSE 流已被消费，不能重复迭代。请重新调用 chat.stream()。');
    }
    consumed = true;

    try {
      for await (const event of readSseEvents(response, signal)) {
        applyToState(state, event);
        if (event.type === 'done') state.finished = true;
        yield event;
        if (event.type === 'done') return;
      }
      // EOF 没有完成事件且未主动中止时，调用方需要知道返回的是部分回答。
      if (!signal?.aborted) {
        state.error ??= '连接被中断，回答可能不完整';
      }
    } catch (error) {
      if (!signal?.aborted) {
        state.error ??= error instanceof Error ? error.message : String(error);
      }
    } finally {
      state.finished = true;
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
    get conversationId() {
      return state.conversationId;
    },
    get finished() {
      return state.finished;
    },
    get error() {
      return state.error;
    },
  };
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
  }): Promise<ListPage<DocumentDto>> {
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

  async list(params?: {
    projectId?: string;
    limit?: number;
    cursor?: string;
  }): Promise<ListPage<KnowledgeBase>> {
    return this.http.request({
      method: 'GET',
      path: '/knowledge-bases',
      query: {
        ...(params?.projectId ? { projectId: params.projectId } : {}),
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        ...(params?.cursor ? { cursor: params.cursor } : {}),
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

  async list(params?: {
    limit?: number;
    cursor?: string;
    status?: 'ACTIVE' | 'ARCHIVED';
    q?: string;
  }): Promise<ListPage<Project>> {
    return this.http.request({
      method: 'GET',
      path: '/projects',
      query: {
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        ...(params?.cursor ? { cursor: params.cursor } : {}),
        ...(params?.status ? { status: params.status } : {}),
        ...(params?.q ? { q: params.q } : {}),
      },
    });
  }

  async create(input: { name: string; description?: string }): Promise<Project> {
    return this.http.request({ method: 'POST', path: '/projects', body: input });
  }
}
