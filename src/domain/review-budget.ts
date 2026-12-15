import { estimateTokens } from "./change.ts";
import type { ResolvedLlmTarget } from "./llm-provider.ts";
import type { TokenUsage } from "./review-record.ts";

/** 只在真实厂商、模型、协议和端点均得到确认时采用的规格。 */
export interface ModelCapabilities {
  contextWindow: number;
  maxOutputTokens: number;
}

/** 同一评审任务的额度快照。每次重试生成副本，避免修改共享配置或影响并发评审。 */
export interface ReviewBudget {
  baseUrl: string;
  api: string;
  contextWindow: number;
  initialTokens: number;
  maxTokens: number;
  maxOutputTokens?: number;
  ceiling: number;
  autoAdjust: boolean;
}

/** 管理员可进一步收紧目录规格。未知网关没有可信上限时只允许拆批，不猜测输出能力。 */
export function reviewBudget(target: ResolvedLlmTarget, catalog?: ModelCapabilities): ReviewBudget {
  const { provider, model } = target;
  const saved = provider.modelLimits[model];
  const contextWindow = Math.min(saved.contextWindow, catalog?.contextWindow ?? Infinity);
  const knownLimit = Math.min(saved.maxOutputTokens ?? Infinity, catalog?.maxOutputTokens ?? Infinity);
  const maxOutputTokens = Number.isFinite(knownLimit) ? knownLimit : undefined;
  const autoAdjust = saved.autoAdjust !== false;
  const ceiling = Math.min(contextWindow, maxOutputTokens ?? saved.reviewMaxTokens,
    autoAdjust ? saved.autoMaxTokens ?? Infinity : saved.reviewMaxTokens);
  const initialTokens = Math.min(saved.reviewMaxTokens, ceiling);
  return { baseUrl: provider.baseUrl, api: provider.api, contextWindow, maxOutputTokens, ceiling,
    maxTokens: initialTokens, initialTokens, autoAdjust };
}

// Pi 1.0.4 留出的上下文安全余量。它不影响厂商声明的输出能力。
const CONTEXT_SAFETY_TOKENS = 4096;

function contextAfterInput(budget: ReviewBudget, systemPrompt: string, code: string): number {
  return budget.contextWindow - estimateTokens(systemPrompt) - estimateTokens(code);
}

/** 首次装箱为系统提示、用户模板与初始输出预留空间。重复插入的 diff 平分余量。 */
export function reviewDiffAllowance(budget: ReviewBudget | undefined, systemPrompt: string, userTemplate: string, diffCopies: number): number | undefined {
  if (!budget?.autoAdjust || diffCopies < 1) return undefined;
  const available = contextAfterInput(budget, systemPrompt, userTemplate) - CONTEXT_SAFETY_TOKENS - budget.initialTokens;
  const allowance = Math.floor(available / diffCopies);
  return allowance > 0 ? allowance : undefined;
}

/** 限制输出预算，在实际窗口仍有空间时保留 SDK 允许的最小请求。 */
export function fitReviewBudget(budget: ReviewBudget | undefined, systemPrompt: string, code: string): ReviewBudget | undefined {
  if (!budget?.autoAdjust) return budget;
  const available = contextAfterInput(budget, systemPrompt, code);
  const minimum = budget.api === "openai-responses" ? 16 : 1;
  const remaining = Math.min(available, Math.max(available - CONTEXT_SAFETY_TOKENS, minimum));
  const ceiling = Math.min(remaining, budget.ceiling);
  return { ...budget, ceiling, maxTokens: Math.min(ceiling, budget.maxTokens) };
}

/** 仅带安全的分类与用量；只有已确认的请求全额用于推理时，才允许累计降级证据。 */
export class IncompleteReviewError extends Error {
  override readonly name: string = "IncompleteReviewError";
  readonly reason?: "output_truncated" | "context_limit" | "invalid_output";
  /** null 表示未发送上限字段或模型不匹配；undefined 表示不可观测。 */
  readonly requestMaxTokens?: number | null;
  readonly usage?: TokenUsage;
  readonly reasoningExhausted: boolean;

  constructor(message: string, reason?: IncompleteReviewError["reason"], requestMaxTokens?: number | null, usage?: TokenUsage, reasoningExhausted = false) {
    super(message);
    this.reason = reason;
    this.requestMaxTokens = requestMaxTokens;
    this.usage = usage;
    this.reasoningExhausted = reasoningExhausted;
  }
}

/** 只有确认输出被截断且实际请求还有增长空间，才尝试更大的单轮预算。 */
export function raiseReviewBudget(budget: ReviewBudget, failure: IncompleteReviewError): ReviewBudget | undefined {
  if (!budget.autoAdjust || failure.reason !== "output_truncated") return undefined;
  const sent = failure.requestMaxTokens;
  if (sent !== undefined && sent !== budget.maxTokens) return undefined;
  const maxTokens = Math.min(budget.maxTokens * 2, budget.ceiling);
  return maxTokens > budget.maxTokens ? { ...budget, maxTokens } : undefined;
}
