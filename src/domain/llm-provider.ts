/**
 * LLM 厂商与模型的领域模型及持久化端口。
 *
 * 背景（D-021）：原来模型配置写死在 `pi-agent/models.json`，只有 llmgw 一个厂商。
 * 现在改为数据库管理：页面可增删改多个厂商（chatgpt / deepseek / 自建网关等），
 * 每个厂商带自己的 baseUrl、apiKey、api 协议与模型清单。
 *
 * 落盘策略：保存后由 infrastructure 生成 `pi-agent/models.json`，pi SDK 启动/刷新时
 * 读该文件生效。选文件而不是纯内存注入，是因为 SDK 的 provider 组合链路
 * （ModelRuntime → models.json → 内置 catalog）以文件为首要来源，写文件能同时
 * 让 `pi` CLI 与评审服务看到同一份配置。
 */

/** 厂商协议类型：决定 SDK 用哪种 API 适配器发起请求。 */
export type LlmApiKind = "openai-responses" | "openai-completions" | "anthropic-messages";

/** 厂商下单个模型的上下文能力与评审单轮预算，均以 token 计。 */
export interface LlmModelLimits {
  contextWindow: number;
  reviewMaxTokens: number;
  /** 管理员确认的模型输出能力，校验初始预算并约束自动升额。 */
  maxOutputTokens?: number;
  /** 默认开启。关闭时沿用固定预算，不为截断而升额或拆批。 */
  autoAdjust?: boolean;
  /** 管理员允许单轮重试使用的最高额度，还受模型能力和剩余上下文约束。 */
  autoMaxTokens?: number;
}

/** 在同一厂商内按模型 ID 索引；不同厂商的同名模型互不影响。 */
export type LlmModelLimitsById = Record<string, LlmModelLimits>;

/** 模型额度缺失或不符合约束；HTTP 写配置时返回可纠正的参数错误。 */
export class LlmModelLimitsError extends Error {
  override readonly name = "LlmModelLimitsError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** 校验完整模型清单的额度；旧客户端省略新字段时只保留仍在清单内的历史配置。 */
export function resolveLlmModelLimits(
  models: readonly string[], raw: unknown, api: LlmApiKind, saved?: LlmModelLimitsById,
): LlmModelLimitsById {
  const limits = raw === undefined ? saved ?? {} : raw;
  if (!isRecord(limits)) throw new LlmModelLimitsError("模型额度必须按模型 ID 配置");
  if (raw !== undefined) {
    const unknownModel = Object.keys(limits).find((id) => !models.includes(id));
    if (unknownModel !== undefined) throw new LlmModelLimitsError(`额度配置中的模型 ${unknownModel} 不在模型清单中`);
  }
  return Object.fromEntries(models.map((model) => {
    const value = Object.hasOwn(limits, model) ? limits[model] : undefined;
    if (!isRecord(value)) throw new LlmModelLimitsError(`模型 ${model} 缺少额度配置`);
    const { contextWindow, reviewMaxTokens, maxOutputTokens, autoAdjust, autoMaxTokens } = value;
    if (autoAdjust !== undefined && typeof autoAdjust !== "boolean") {
      throw new LlmModelLimitsError(`模型 ${model} 的自动调整开关必须是布尔值`);
    }
    if (!isTokenCount(contextWindow) || !isTokenCount(reviewMaxTokens)) {
      throw new LlmModelLimitsError(`模型 ${model} 的上下文窗口和评审输出预算必须是正整数`);
    }
    if (maxOutputTokens !== undefined && !isTokenCount(maxOutputTokens)) {
      throw new LlmModelLimitsError(`模型 ${model} 的能力输出上限必须是正整数`);
    }
    // Pi 的 Responses 适配器会将请求额度下限抬到 16，拒绝无法如实执行的更小预算。
    if (api === "openai-responses" && reviewMaxTokens < 16) {
      throw new LlmModelLimitsError(`模型 ${model} 的 Responses 评审输出预算至少为 16 tokens`);
    }
    if (reviewMaxTokens > contextWindow || (maxOutputTokens !== undefined && reviewMaxTokens > maxOutputTokens)) {
      throw new LlmModelLimitsError(`模型 ${model} 的评审输出预算不能超过上下文窗口或模型输出上限`);
    }
    if (autoMaxTokens !== undefined && (!isTokenCount(autoMaxTokens) || autoMaxTokens < reviewMaxTokens ||
      autoMaxTokens > Math.min(contextWindow, maxOutputTokens ?? Infinity))) {
      throw new LlmModelLimitsError(`模型 ${model} 的重试上限必须是正整数，且不低于初始预算、不超过上下文窗口或模型输出上限`);
    }
    const profile: LlmModelLimits = { contextWindow, reviewMaxTokens };
    if (maxOutputTokens !== undefined) profile.maxOutputTokens = maxOutputTokens;
    if (autoAdjust !== undefined) profile.autoAdjust = autoAdjust;
    if (autoMaxTokens !== undefined) profile.autoMaxTokens = autoMaxTokens;
    return [model, profile];
  }));
}

/** 支持的内置厂商模板：新建时据此预填 baseUrl 与 api。 */
export interface LlmProviderTemplate {
  /** 稳定标识，落库为 `llm_providers.kind`。 */
  kind: string;
  /** 页面展示名。 */
  label: string;
  baseUrl: string;
  api: LlmApiKind;
  /** 该厂商的常见模型，供新建时预填（用户仍可增删）。 */
  models: string[];
}

/** 一个 LLM 厂商配置。 */
export interface LlmProvider {
  id: number;
  /** 唯一标识，同时作为 models.json 里的 provider key。 */
  name: string;
  /** 页面展示名。 */
  label: string;
  /** 厂商类型，对应 `LlmProviderTemplate.kind`。 */
  kind: string;
  /** API 基地址，例如 `https://api.deepseek.com/v1`。 */
  baseUrl: string;
  /** API 密钥；读取接口掩码回显。 */
  apiKey?: string;
  /** 协议类型。 */
  api: LlmApiKind;
  /** 该厂商可用的模型 id 列表。 */
  models: string[];
  modelLimits: LlmModelLimitsById;
  /** 该厂商的默认模型；为空时取 models[0]。 */
  defaultModel?: string;
  /** 是否为全局默认厂商；全局至多一个。 */
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 厂商列表摘要：不含 apiKey。 */
export interface LlmProviderSummary {
  id: number;
  name: string;
  label: string;
  kind: string;
  baseUrl: string;
  /** 是否已配置 apiKey（不回传明文）。 */
  hasApiKey: boolean;
  /** apiKey 的掩码形式，供页面回显。 */
  apiKeyMasked?: string;
  api: LlmApiKind;
  models: string[];
  modelLimits: LlmModelLimitsById;
  defaultModel?: string;
  isDefault: boolean;
  updatedAt: number;
}

/** 项目级厂商绑定：让某个 GitLab 项目用指定厂商/模型评审（D-022）。 */
export interface LlmProjectBinding {
  project: string;
  providerId: number;
  model?: string;
}

/** 创建/更新厂商的入参。 */
export interface LlmProviderInput {
  name: string;
  label: string;
  kind: string;
  baseUrl: string;
  apiKey?: string;
  api: LlmApiKind;
  models: string[];
  /** 新建和新增模型时必填；旧客户端更新现有模型时可以省略。 */
  modelLimits?: unknown;
  defaultModel?: string;
  isDefault: boolean;
}

/** 一次评审实际使用的模型选择结果。 */
export interface ResolvedLlmTarget {
  provider: LlmProvider;
  model: string;
}

/** LLM 厂商仓储端口。实现方为 infrastructure/sqlite。 */
export interface LlmProviderRepository {
  list(): LlmProviderSummary[];
  get(id: number): LlmProvider | undefined;
  findByName(name: string): LlmProvider | undefined;
  /** 创建；name 重复时抛错，错误消息含「已存在」供路由转 409。 */
  create(input: LlmProviderInput): LlmProvider;
  update(id: number, input: LlmProviderInput): LlmProvider;
  remove(id: number): void;
  /** 取全局默认厂商；没有显式标记时回退第一条。 */
  getDefault(): LlmProvider | undefined;
  /** 把某厂商设为唯一默认（其余取消标记）。 */
  setDefault(id: number): void;
  /** 项目级绑定：设置/覆盖某项目的厂商选择。 */
  bindProject(project: string, providerId: number, model?: string): void;
  unbindProject(project: string): void;
  listProjectBindings(): LlmProjectBinding[];
  /**
   * 只解析指定项目的显式绑定，不回落全局默认。
   *
   * 该窄接缝让 application 能在项目绑定与全局默认之间插入 Prompt 选择，落实
   * 「项目绑定 > Prompt > 全局默认」的优先级。可选是为了兼容尚未实现新接缝的旧替身；
   * 生产 SQLite 仓储必须实现。
   */
  resolveProjectTarget?(project: string): ResolvedLlmTarget | undefined;
  /**
   * 解析一次评审应使用的厂商与模型。
   *
   * 传项目时保持既有「项目绑定 > 全局默认」行为；不传项目时只解析全局默认。
   * 都未配置时返回 undefined，由调用方回落 models.json 的既有配置。
   */
  resolveTarget(project?: string): ResolvedLlmTarget | undefined;
}
