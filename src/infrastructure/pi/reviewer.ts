import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model, Usage } from "@earendil-works/pi-ai/compat";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { LLM_PROVIDER_TEMPLATES } from "../../domain/llm-provider-templates.ts";
import { IncompleteReviewError, type ReviewBudget } from "../../domain/review-budget.ts";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createExtensionRuntime,
  type AgentSession,
  type CreateAgentSessionOptions,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import { createSilentLogger, type Logger } from "../../shared/logger.ts";
import type { ReviewInput, ReviewResult, Reviewer } from "../../domain/review-task.ts";
import type { TokenUsage } from "../../domain/review-record.ts";
import type { RepositoryReadAccess, RepositoryToolCallEvent } from "../../domain/repository-context.ts";
import { createRepositoryTools } from "./repository-tools.ts";

// 领域端口类型由 domain 持有，这里重导出保持既有导入路径兼容。
export type { ReviewInput, ReviewResult, Reviewer };

/**
 * 资源加载选项类型。
 *
 * SDK 根入口只导出 `DefaultResourceLoader` 类而不导出其选项类型，因此从构造函数
 * 签名派生，避免维护一份会随 SDK 升级失配的本地副本。
 */
type LoaderOptions = ConstructorParameters<typeof DefaultResourceLoader>[0];

interface PiTerminalDiagnostic {
  stopReason: "stop" | "length" | "toolUse" | "error" | "aborted" | "unknown";
  errorKind: "empty_response" | "output_truncated" | "tool_only" | "aborted" | "context_limit"
    | "reasoning_content_required" | "sdk_or_provider_error" | "unknown_stop_reason" | "assistant_missing";
  errorCodeHint?: number;
  /** 末次响应对应的请求参数，不能把它与会话累计用量混淆。 */
  requestMaxTokens?: number | null;
  /** 来自实际请求体；未发送该字段时保持未知，不用设置项推定。 */
  requestThinking?: "enabled" | "disabled";
  /** 末轮的会话身份和请求体 model 都与受管直连 Flash 一致。 */
  requestIsManagedFlash?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

/** pi 会话的最小可替换面。只声明本服务用到的成员，测试可注入假实现。 */
export interface PiSessionLike {
  /** 送入一轮用户消息，resolve 表示该轮结束。 */
  prompt(text: string): Promise<void>;
  /** 取最近一条助手消息的文本；没有助手消息时返回 undefined。 */
  getLastAssistantText(): string | undefined;
  /** 仅返回可供重试决策和日志使用的分类与数值，不返回 SDK 原始错误。 */
  getTerminalDiagnostic?(): PiTerminalDiagnostic;
  /** 当前生效模型身份都来自实际会话，尚未选出模型时为 undefined。 */
  readonly model: { provider?: string; id: string; baseUrl?: string; api?: string } | undefined;
  /**
   * 本会话**全部**模型请求的 token 用量合计。
   *
   * 一次 `review` 对应一个新会话，因此这里等价于「本次评审的用量」；带仓库
   * 工具时一次调用会有多轮计费请求，自动压缩也可能单独计费。已知在发送前
   * 取消的请求计零，有任何可能计费的请求缺失用量则返回 undefined。
   * 测试替身可省略此方法；真实实现通过 SDK 完成事件采集，不从剩余历史估算。
   */
  getUsage?(): TokenUsage | undefined;
  /** 请求中断并等当前模型/工具 idle；旧测试替身可省略，由 dispose 兜底。 */
  abort?(): Promise<void>;
  /** 释放会话。重复调用由实现方保证安全，本服务仍只调用一次。 */
  dispose(): void;
}

/** 创建一次评审所用的 pi 会话。默认实现接真实 SDK，测试注入假实现。 */
export type PiSessionFactory = (options: {
  systemPrompt: string;
  cwd: string;
  /** 已授权的只读能力与当前会话取消信号；仅新模式使用。 */
  repositoryContext?: RepositoryReadAccess;
  /** 仅透传给仓库工具包装，不作为模型消息或 SDK 配置传播。 */
  onRepositoryToolCall?: (event: RepositoryToolCallEvent) => void;
  signal: AbortSignal;
  /** 目标模型；缺省时用 models.json 的默认配置。 */
  model?: string;
  /** 目标厂商的 provider key。 */
  provider?: string;
  /** 当前尝试的独立预算，不能覆盖 SDK 兜底选出的其他模型。 */
  budget?: ReviewBudget;
  /** 仅对本次命中的直连模型关闭推理；解析目标变化时拒绝执行该次降级。 */
  thinkingFallback?: boolean;
}) => Promise<PiSessionLike>;

/**
 * 创建一个空的隔离工作目录。
 *
 * pi 会按 `cwd` 发现项目设置、扩展与项目信任配置。本服务的评审对象来自请求体而不是
 * 本地仓库，因此把 `cwd` 指向空目录，一次性排除全部项目级发现；凭证仍由 `agentDir`
 * 指向的全局目录提供。目录在进程内复用，退出后由操作系统回收。
 */
export function createIsolatedWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "cr-pilot-review-"));
}

/**
 * 构造 pi 的资源加载选项。
 *
 * 旧无上下文模式关闭上下文文件、skills 和 prompt 模板，并把 systemPrompt
 * 设为配置全文；不承诺关闭全局扩展/packages，仓库模式必须改用静态 loader。
 * `appendSystemPromptOverride` 返回空数组是必需的，否则 pi 会自动附加
 * `~/.pi/agent` 或 `<cwd>/.pi` 下的 `APPEND_SYSTEM.md`。
 */
export function buildLoaderOptions(input: {
  prompt: string;
  cwd: string;
  agentDir: string;
}): LoaderOptions {
  return {
    cwd: input.cwd,
    agentDir: input.agentDir,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    systemPromptOverride: () => input.prompt,
    appendSystemPromptOverride: () => [],
  };
}

/**
 * 构造无资源发现的仓库模式选项。DefaultResourceLoader 即使 noExtensions 也可能
 * resolve/install packages，所以这里不调用它；只保留受信配置的模型选择字段。
 */
export function buildRepositorySessionOptions(input: {
  systemPrompt: string; cwd: string; agentDir: string;
  repositoryContext: RepositoryReadAccess; signal: AbortSignal;
  onRepositoryToolCall?: (event: RepositoryToolCallEvent) => void;
  settings?: Record<string, unknown>;
}): CreateAgentSessionOptions {
  const runtime = createExtensionRuntime();
  const loader: ResourceLoader = {
    getExtensions: () => ({extensions:[],errors:[],runtime}),
    getSkills: () => ({skills:[],diagnostics:[]}),
    getPrompts: () => ({prompts:[],diagnostics:[]}),
    getThemes: () => ({themes:[],diagnostics:[]}),
    getAgentsFiles: () => ({agentsFiles:[]}),
    getSystemPrompt: () => input.systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
  const settings = input.settings ?? {};
  const thinking = settings.defaultThinkingLevel;
  const validThinking = ["off","minimal","low","medium","high","xhigh"] as const;
  const defaultThinkingLevel = validThinking.find(value => value === thinking);
  const modelThinkingLevels: Record<string, typeof validThinking[number]> = {};
  if (typeof settings.modelThinkingLevels === "object" && settings.modelThinkingLevels !== null) {
    for (const [key,value] of Object.entries(settings.modelThinkingLevels)) {
      const level = validThinking.find(item => item === value);
      if (level) modelThinkingLevels[key] = level;
    }
  }
  return {
    cwd: input.cwd,
    agentDir: input.agentDir,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(input.cwd),
    settingsManager: SettingsManager.inMemory({
      defaultProvider: typeof settings.defaultProvider === "string" ? settings.defaultProvider : undefined,
      defaultModel: typeof settings.defaultModel === "string" ? settings.defaultModel : undefined,
      defaultThinkingLevel, modelThinkingLevels,
      cacheWarming: "off",
    }),
    tools: ["repo_list","repo_read","repo_search"],
    excludeTools: ["mcp__*"],
    customTools: createRepositoryTools(input.repositoryContext, input.signal, input.onRepositoryToolCall),
  };
}

/** 只读取服务端 agentDir 的模型默认值；仓库路径从不参与 settings 发现。 */
function readTrustedSettings(agentDir: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(join(agentDir,"settings.json"),"utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string,unknown> : {};
  } catch { return {}; }
}

/** 保留原空文本错误的名称和消息，同时把可恢复的终态分类带回管线。 */
export class EmptyReviewError extends IncompleteReviewError {
  override readonly name = "EmptyReviewError";
}

/** 仅信任精确的 HTTPS 接口。自定义路径、参数及凭据都可能改变实际网关和模型。 */
function catalogEndpoint(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined;
    return url.href.replace(/\/$/, "");
  } catch { return undefined; }
}

/** 用已验证的端点、协议与模型查询 SDK 目录，不使用可编辑的厂商名或 models.json 中的预算。 */
const getModelCapabilities: NonNullable<Reviewer["getModelCapabilities"]> = (target) => {
  const endpoint = catalogEndpoint(target.baseUrl);
  if (!endpoint) return undefined;
  // 仅保留现有官方模板声明的 /v1 别名，不按主机名或模型名匹配其他路径。
  const aliasProvider = LLM_PROVIDER_TEMPLATES.find((item) => item.api === target.api && item.baseUrl === endpoint)?.kind;
  for (const provider of getBuiltinProviders()) {
    const model = getBuiltinModels(provider).find((item) => item.id === target.model && item.api === target.api);
    if (!model) continue;
    const official = catalogEndpoint(model.baseUrl);
    if (endpoint === official || (official && provider === aliasProvider && endpoint === `${official}/v1`)) {
      return { contextWindow: model.contextWindow, maxOutputTokens: model.maxTokens };
    }
  }
  return undefined;
};

/** SDK 错误正文可能回显凭据或请求内容；只产生固定分类与数字线索。 */
function describeProviderError(detail: string): Pick<PiTerminalDiagnostic, "errorKind" | "errorCodeHint"> {
  // HTTP 错误和流内错误都可能以三位数字开头，SDK 没有独立传回 HTTP 状态。
  const prefix = /^\s*(?:HTTP\s+)?([45]\d{2})(?=[\s:]|$)/i.exec(detail)?.[1];
  const errorCodeHint = prefix === undefined ? undefined : Number(prefix);
  if (/\bcontext_length_exceeded\b|maximum context length|prompt is too long|input (?:length and max_tokens exceed context limit|exceeds the context window)/i.test(detail)) {
    return { errorKind: "context_limit", errorCodeHint };
  }
  if (/\breasoning_content\b/i.test(detail) && /\b(?:required|missing|must be passed)\b/i.test(detail)) {
    return { errorKind: "reasoning_content_required", errorCodeHint };
  }
  return { errorKind: "sdk_or_provider_error", errorCodeHint };
}

function describeTerminal(last: { stopReason?: unknown; errorMessage?: unknown } | undefined): PiTerminalDiagnostic {
  switch (last?.stopReason) {
    case "stop": return { stopReason: "stop", errorKind: "empty_response" };
    case "length": return { stopReason: "length", errorKind: "output_truncated" };
    case "toolUse": return { stopReason: "toolUse", errorKind: "tool_only" };
    case "aborted": return { stopReason: "aborted", errorKind: "aborted" };
    case "error": return { stopReason: "error", ...describeProviderError(typeof last.errorMessage === "string" ? last.errorMessage : "") };
    default: return { stopReason: "unknown", errorKind: last ? "unknown_stop_reason" : "assistant_missing" };
  }
}

/** 组装用户消息。不使用代码围栏，避免 diff 里出现反引号时截断内容。 */
export function buildUserMessage(code: string, context?: string): string {
  const parts: string[] = [];
  const trimmedContext = context?.trim();
  if (trimmedContext) parts.push(`背景信息：\n${trimmedContext}`);
  parts.push(`待评审的代码变更：\n${code}`);
  return parts.join("\n\n");
}

/**
 * 创建基于 pi SDK 的评审执行者。
 *
 * 隔离工作目录在构造时创建一次并在进程内复用，避免每个请求产生临时目录。
 * 会话释放在 `finally` 中用标志位保证只执行一次：超时信号与正常结束可能同时到达，
 * 重复释放会打断 pi 自身的清理流程。信号在评审开始前就已中断时直接失败，
 * 不创建会话，避免为注定失败的请求分配资源。
 *
 * 终态异常只记录标识、分类和数值信息，绝不记录请求正文、推理文本或 SDK 原始错误。
 * 输出不完整时抛出带原因的错误，让上层决定升额、拆批或终止。
 */
export function createPiReviewer(options: { sessionFactory?: PiSessionFactory; logger?: Logger } = {}): Reviewer {
  const workspace = createIsolatedWorkspace();
  const sessionFactory = options.sessionFactory ?? createRealSession;
  const logger = options.logger ?? createSilentLogger();
  logger.debug("已创建隔离工作目录", { cwd: workspace });
  return {
    getModelCapabilities,
    async review({ systemPrompt, code, context, signal, provider, model, budget, thinkingFallback, repositoryContext, onRepositoryToolCall, diagnosticContext }) {
      if (signal.aborted) {
        logger.debug("评审在开始前已中断，不创建会话");
        throw signal.reason ?? new Error("评审在开始前已被中断");
      }
      const userMessage = buildUserMessage(code, context);
      logger.debug("创建 pi 会话", {
        工作目录: workspace,
        系统提示字数: systemPrompt.length,
        用户消息字数: userMessage.length,
        厂商: provider ?? "默认",
        模型: model ?? "默认",
      });
      const session = await sessionFactory({ systemPrompt, cwd: workspace, provider, model, budget, thinkingFallback, repositoryContext, onRepositoryToolCall, signal });
      let disposed = false;
      const disposeOnce = (): void => {
        if (disposed) return;
        disposed = true;
        session.dispose();
        logger.debug("pi 会话已释放");
      };
      let stopping: Promise<void> | undefined;
      const stopOnce = (): Promise<void> => {
        stopping ??= (async () => {
          if (session.abort) await session.abort();
          else disposeOnce();
        })().catch(() => { logger.warn("pi 会话中断等待失败，将释放会话"); });
        return stopping;
      };
      const onAbort = (): void => {
        logger.warn("评审被中断，等待 pi 会话停止");
        void stopOnce();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        // 工厂初始化可能经历异步 IO；必须复核期间发生的取消，不能漏过后继续 prompt。
        if (signal.aborted) throw new Error("评审已中断");
        logger.debug("送入 pi 评审", { 用户消息字数: userMessage.length });
        await session.prompt(userMessage);
        if (signal.aborted) {
          throw signal.reason ?? new Error("评审已中断");
        }
        const text = session.getLastAssistantText()?.trim() ?? "";
        const terminal = session.getTerminalDiagnostic?.();
        const invalidTerminal = terminal?.stopReason === "toolUse" || (!text && terminal?.stopReason === "stop");
        const limitReason = terminal?.errorKind === "output_truncated" || terminal?.errorKind === "context_limit" ? terminal.errorKind : undefined;
        const reason = invalidTerminal ? "invalid_output" : limitReason;
        // length 与停在工具调用阶段的响应都不完整，即使其中包含可见文本。
        const usage = session.getUsage?.();
        const interrupted = terminal?.stopReason === "error" || terminal?.stopReason === "aborted";
        const fields = { 项目ID: diagnosticContext?.projectId, MR编号: diagnosticContext?.iid,
          批次: diagnosticContext?.batch, 尝试次数: diagnosticContext?.attempt };
        if (!text || reason || interrupted) {
          const matched = matchesBudgetTarget(session.model, { provider, model, budget });
          const sent = matched ? terminal?.requestMaxTokens : null;
          const exhausted = !text && reason === "output_truncated" && !thinkingFallback && terminal?.requestIsManagedFlash === true &&
            typeof sent === "number" && sent === budget?.maxTokens && terminal.requestThinking === "enabled" &&
            terminal.outputTokens === sent && terminal.reasoningTokens === sent;
          logger.warn(text ? "pi 评审未完成" : "pi 空评审终态", {
            ...fields,
            停止原因: terminal?.stopReason ?? "unknown",
            错误类别: terminal?.errorKind ?? "terminal_unavailable",
            SDK错误码线索: terminal?.errorCodeHint,
            厂商: session.model?.provider, 模型: session.model?.id,
            模型输出上限: budget?.maxOutputTokens, 初始预算: budget?.initialTokens, 本次预算: budget?.maxTokens,
            ...terminalRequestFields(terminal),
          });
          if (!text) throw new EmptyReviewError("pi 返回了空评审文本", reason, sent, usage, exhausted);
          const message = reason === "output_truncated" ? "评审输出截断" : reason === "context_limit" ? "模型上下文不足" : "模型评审未完成";
          throw new IncompleteReviewError(message, reason, sent, usage);
        }
        if (thinkingFallback) {
          logger.info("pi 推理降级请求已返回文本", { ...fields, ...terminalRequestFields(terminal), 评审字数: text.length });
        }
        logger.debug("pi 已返回", {
          评审字数: text.length,
          厂商: session.model?.provider ?? "unknown",
          模型: session.model?.id ?? "unknown",
          协议: session.model?.api ?? "unknown",
          ...(usage ? { 输入token: usage.input, 输出token: usage.output, 总token: usage.totalTokens } : { token用量: "未提供" }),
        });
        return {
          text,
          provider: session.model?.provider,
          model: session.model?.id ?? "unknown",
          baseUrl: session.model?.baseUrl,
          api: session.model?.api,
          ...(usage ? { usage } : {}),
        };
      } finally {
        signal.removeEventListener("abort", onAbort);
        await stopOnce();
        disposeOnce();
      }
    },
  };
}

/** 失败和降级诊断只记录请求模式与末轮用量，缺少推理明细时不猜正文消耗。 */
function terminalRequestFields(terminal: PiTerminalDiagnostic | undefined) {
  const output = terminal?.outputTokens;
  const reasoning = terminal?.reasoningTokens;
  return {
    实际请求预算: terminal?.requestMaxTokens ?? "未知", 实际推理模式: terminal?.requestThinking ?? "未声明",
    输入token: terminal?.inputTokens, 输出token: output, 推理token: reasoning,
    非推理输出token: reasoning !== undefined && output !== undefined && reasoning <= output ? output - reasoning : undefined,
  };
}

/** 仅识别已验证的官方 DeepSeek Flash；不能按模型名推定代理也支持相同协议。 */
function isNativeDeepSeekFlash(model: PiSessionLike["model"]): boolean {
  if (model?.api !== "openai-completions" || model.id !== "deepseek-flash" || !model.baseUrl) return false;
  const endpoint = catalogEndpoint(model.baseUrl);
  return endpoint === "https://api.deepseek.com" || endpoint === "https://api.deepseek.com/v1";
}

/** 会话预算和推理开关都必须绑定同一个厂商、模型、地址和协议。 */
function matchesBudgetTarget(model: PiSessionLike["model"], options: Pick<PiSessionFactoryInput, "provider" | "model" | "budget">): boolean {
  return !!(model && options.budget && model.provider === options.provider && model.id === options.model &&
    model.baseUrl === options.budget.baseUrl && model.api === options.budget.api);
}

type PiSessionFactoryInput = Parameters<PiSessionFactory>[0];

const ZERO_USAGE: Readonly<TokenUsage> = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };

/** 仅在快照目标一致时覆盖额度；原键改用其他地址或协议时必须在创建会话前停止。 */
function applySessionBudget(model: Model<any> | undefined, options: PiSessionFactoryInput): Model<any> | undefined {
  const { budget } = options;
  if (!model || !budget) return model;
  if (matchesBudgetTarget(model, options)) {
    return { ...model, maxTokens: budget.maxTokens, contextWindow: budget.contextWindow };
  }
  if (model.provider === options.provider && model.id === options.model) {
    // 不能让同一配置键悄悄绕过已用于分批的预算；未发送任何模型请求。
    throw new IncompleteReviewError("配置模型的地址或协议已变更，取消本次评审", undefined, null, { ...ZERO_USAGE });
  }
  return model;
}

/** SDK 需要声明能力才会发送 thinking 字段；不写回目录或全局配置。 */
function deepSeekThinkingModel(model: Model<any>, fallback: boolean | undefined): Model<any> {
  return { ...model, reasoning: true, ...(fallback ? { thinkingLevelMap: { ...model.thinkingLevelMap, off: "off" } } : {}) };
}

/** 默认会话工厂：按已核实的 SDK 签名装配一次隔离的 pi 会话。 */
async function createRealSession(options: PiSessionFactoryInput): Promise<PiSessionLike> {
  const agentDir = getAgentDir();
  const { repositoryContext, thinkingFallback } = options;
  const configuredModel = applySessionBudget(await resolveModel(agentDir, options.provider, options.model), options);
  const managedFlash = matchesBudgetTarget(configuredModel, options) && isNativeDeepSeekFlash(configuredModel);
  if (thinkingFallback && !managedFlash) throw new IncompleteReviewError("已选模型变更，无法确认推理降级目标");
  const thinkingLevel = thinkingFallback ? "off" : undefined;
  if (repositoryContext) {
    const settings = readTrustedSettings(agentDir);
    const openRepositorySession = (model: Model<any> | undefined) => {
      const nativeDeepSeekFlash = model !== undefined && isNativeDeepSeekFlash(model);
      return createAgentSession({
        ...buildRepositorySessionOptions({
          ...options, agentDir, repositoryContext,
          // 高是 DeepSeek 默认思考级别；已有显式配置（含 off）仍优先。
          settings: nativeDeepSeekFlash ? { defaultThinkingLevel: "high", ...settings } : settings,
        }),
        // 仅在当前仓库会话声明能力，让 SDK 显式发送 thinking 并按原样回传 reasoning_content。
        model: nativeDeepSeekFlash && model ? deepSeekThinkingModel(model, thinkingFallback) : model,
        thinkingLevel,
      });
    };
    let { session } = await openRepositorySession(configuredModel);
    const selectedModel = session.model;
    if (!configuredModel && selectedModel && isNativeDeepSeekFlash(selectedModel)) {
      // 由 SDK 决定默认模型，不重写其选模顺序。只在发出首条消息前为该模型重建会话。
      session.dispose();
      ({ session } = await openRepositorySession(selectedModel));
    }
    return withUsage(session, options);
  }
  // 受管直连会话沿用显式模型/全局偏好，默认开启；降级仅通过本次 SDK 参数覆盖。
  const settingsManager = managedFlash ? SettingsManager.inMemory({
    defaultThinkingLevel: "high", ...SettingsManager.create(options.cwd, agentDir).getSettings(),
  }) : undefined;
  const loader = new DefaultResourceLoader({
    ...buildLoaderOptions({ prompt: options.systemPrompt, cwd: options.cwd, agentDir }),
    settingsManager,
  });
  await loader.reload();
  // agentDir 必须显式传给 createAgentSession：SDK 只有拿到 agentDir 才会读取该
  // 目录的 models.json / auth.json（否则走内置 catalog，容器的 $LLMGW_API_KEY
  // 插值配置不生效，评审报 No API key found）。
  const { session } = await createAgentSession({
    cwd: options.cwd,
    agentDir,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
    // 按项目/全局配置选定模型（D-022）。解析失败时不传 model，退回 SDK 的
    // 默认选择（models.json 的 defaultModel），避免因为一条配置错误让评审直接失败。
    model: managedFlash && configuredModel ? deepSeekThinkingModel(configuredModel, thinkingFallback) : configuredModel,
    thinkingLevel,
    settingsManager,
    // "all" 关闭内置、扩展与自定义工具；字符串枚举而非布尔值是 SDK 的实际签名。
    noTools: "all",
  });
  return withUsage(session, options);
}

/** 只提取适配器实际写入的推理开关，不存储整个负载。 */
function requestedThinking(payload: unknown): PiTerminalDiagnostic["requestThinking"] {
  if (!payload || typeof payload !== "object" || !("thinking" in payload)) return undefined;
  const field = payload.thinking;
  if (!field || typeof field !== "object" || !("type" in field)) return undefined;
  return field.type === "enabled" || field.type === "disabled" ? field.type : undefined;
}

/** 只提取适配器真正设置的输出上限，不保留请求正文。某些凭据类型会省略上限。 */
function requestedTokens(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const body = payload as Record<string, unknown>;
  const value = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** SDK 用全零表示未收到 usage，只有本地确认未发送才记已知零。 */
function knownSdkUsage(usage: Usage | undefined): Usage | undefined {
  return usage && usage.totalTokens > 0 ? usage : undefined;
}

/**
 * 通过 SDK 完成事件记录用量和终态。自动压缩生成摘要的请求只出现在压缩事件中，
 * 和普通助手轮次各计一次，不再遍历可能被裁剪的历史消息。
 */
function withUsage(session: AgentSession, target: Pick<PiSessionFactoryInput, "provider" | "model" | "budget" | "thinkingFallback">): PiSessionLike {
  let terminal: PiTerminalDiagnostic | undefined;
  let sum: TokenUsage | undefined;
  let missingUsage = false;
  const addUsage = (usage: TokenUsage | undefined) => {
    if (!usage) {
      missingUsage = true;
      return;
    }
    // 推理已包含在输出中，不重复累加。
    sum ??= { ...ZERO_USAGE };
    sum.input += usage.input;
    sum.output += usage.output;
    sum.cacheRead += usage.cacheRead;
    sum.cacheWrite += usage.cacheWrite;
    sum.totalTokens += usage.totalTokens;
  };
  return {
    async prompt(text) {
      terminal = undefined;
      // 每次工具续轮都可能因上下文缩小而收紧配额。仅观察这个会话，保留原有回调的返回值。
      let requestMaxTokens: number | null = null;
      let requestThinking: PiTerminalDiagnostic["requestThinking"];
      let requestIsManagedFlash = false;
      let rejectedBeforeSend = false;
      const original = session.agent.onPayload;
      session.agent.onPayload = async (payload, model) => {
        const replacement = await original?.(payload, model);
        const actual = replacement === undefined ? payload : replacement;
        requestMaxTokens = requestedTokens(actual);
        requestThinking = requestedThinking(actual);
        // 扩展可以改写请求体 model。仅使用匹配到同一个受管模型的真实请求为降级提供证据。
        requestIsManagedFlash = isNativeDeepSeekFlash(model) && matchesBudgetTarget(model, target) &&
          typeof actual === "object" && actual !== null && "model" in actual && actual.model === model.id;
        if (target.thinkingFallback && (!requestIsManagedFlash || requestThinking !== "disabled")) {
          rejectedBeforeSend = true;
          throw new Error("无法确认推理降级请求的模型或模式，取消请求");
        }
        return replacement;
      };
      let compactionStarted = false;
      const unsubscribe = session.subscribe((event) => {
        if (event.type === "compaction_start") compactionStarted = true;
        if (event.type === "compaction_end") {
          // SDK 也会用无结果的 end 报告未启动的溢出恢复；这不代表又发起了一次压缩。
          if (event.result || compactionStarted) addUsage(knownSdkUsage(event.result?.usage));
          compactionStarted = false;
        }
        if (event.type !== "message_end" || event.message.role !== "assistant") return;
        if (rejectedBeforeSend) {
          // SDK 为钩子拒绝生成错误消息；这一轮已知为零，但此前真实请求仍照常累计。
          rejectedBeforeSend = false;
          terminal = describeTerminal(event.message);
          addUsage(ZERO_USAGE);
          return;
        }
        terminal = { ...describeTerminal(event.message), requestMaxTokens, requestThinking, requestIsManagedFlash };
        const usage = knownSdkUsage(event.message.usage);
        addUsage(usage);
        if (usage) {
          terminal.inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
          terminal.outputTokens = usage.output;
          terminal.reasoningTokens = usage.reasoning || undefined;
        }
      });
      try {
        await session.prompt(text);
      } finally {
        unsubscribe();
        session.agent.onPayload = original;
      }
    },
    getLastAssistantText: () => session.getLastAssistantText(),
    getTerminalDiagnostic: () => terminal ?? describeTerminal(undefined),
    model: session.model,
    abort: () => session.abort(),
    dispose: () => session.dispose(),
    getUsage: () => !missingUsage && sum ? { ...sum } : undefined,
  };
}

/**
 * 从 models.json 解析出具体的 Model 对象。
 *
 * SDK 的 `model` 选项要的是 Model 实例而不是字符串，因此需要先建 ModelRuntime
 * 读一遍 models.json，再用 `getModel(provider, modelId)` 取出。
 *
 * 只指定 model 不指定 provider 时，遍历所有 provider 找第一个匹配的模型：
 * 页面允许只填模型名（用户不关心 provider key），这种宽松匹配更符合直觉。
 */
async function resolveModel(
  agentDir: string,
  provider?: string,
  modelId?: string,
): Promise<Model<any> | undefined> {
  if (!modelId) return undefined;
  try {
    const runtime = await ModelRuntime.create({ modelsPath: join(agentDir, "models.json") });
    if (provider) {
      return runtime.getModel(provider, modelId) ?? undefined;
    }
    for (const item of runtime.getProviders()) {
      const found = runtime.getModel(item.id, modelId);
      if (found) return found;
    }
    return undefined;
  } catch {
    // models.json 缺失或格式异常：交给 SDK 的默认模型选择，不阻断评审。
    return undefined;
  }
}
