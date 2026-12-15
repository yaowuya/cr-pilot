import { fitReviewBudget, IncompleteReviewError, raiseReviewBudget, type ReviewBudget } from "../domain/review-budget.ts";
import { isUsableReviewOutput } from "../domain/review-output.ts";
import { stripMarkdownFences } from "../domain/review-rules.ts";
import type { ReviewInput, Reviewer, ReviewResult } from "../domain/review-task.ts";
import type { TokenUsage } from "../domain/review-record.ts";
import type { RepositoryToolCallEvent } from "../domain/repository-context.ts";
import type { Logger } from "../shared/logger.ts";

/** 包括第一次请求。所有恢复共用次数，汇总不重试普通错误。 */
const MAX_ATTEMPTS = 3;
const OUTPUT_CORRECTION = "\n\n上一轮没有形成可用评审。请根据本轮输入重新生成完整评审，并遵循上述输出格式。";

/** 每个 MR 最多额外执行一棵完整的恢复树（父批重试两次，两个子批各三次）。
 * 只为额外调用扣费，后续原批和最终汇总的首次尝试不受前面批次影响。
 */
export function createRecoveryAllowance(): (cost: number) => boolean {
  let remaining = MAX_ATTEMPTS * 3 - 1;
  return (cost) => {
    if (remaining < cost) return false;
    remaining -= cost;
    return true;
  };
}

/** 一次 MR 的重试参数，每个批次/汇总独立从快照中的初始额度开始。 */
interface ReviewExecution {
  reviewer: Reviewer;
  logger: Logger;
  timeoutMs: number;
  retryDelayMs: number;
  projectId: number;
  iid: number;
  provider?: string;
  model?: string;
  budget?: ReviewBudget;
  onAttemptFailed(usage?: TokenUsage): void;
  reserveExtra(cost: number): boolean;
}

type AttemptInput = Pick<ReviewInput, "systemPrompt" | "code" | "repositoryContext"> & { batch?: string };

/** 保留原有的普通错误重试规则，鉴权和参数错误无需重放。 */
function isRetryableBatchError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  if (/EmptyReviewError|空评审文本|timeout|timed out|超时|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed/i.test(message)) {
    return true;
  }
  return !/401|403|Unauthorized|Forbidden|invalid.?api.?key|400 Bad Request/i.test(message);
}

/** 每次尝试的工具计数相互隔离，仓库读权限仍绑定同一个任务快照。 */
function observeTools(logger: Logger, fields: Record<string, unknown>) {
  const calls = { repo_list: 0, repo_read: 0, repo_search: 0 };
  let successes = 0;
  let failures = 0;
  let characters = 0;
  let truncations = 0;
  return {
    record(event: RepositoryToolCallEvent) {
      calls[event.tool] += 1;
      if (event.outcome === "success") successes += 1;
      else failures += 1;
      characters += event.outputCharacters;
      if (event.truncated) truncations += 1;
      logger.debug("仓库工具调用完成", { ...fields, 工具: event.tool, 结果: event.outcome,
        耗时毫秒: event.durationMs, 返回字符数: event.outputCharacters, 已截断: event.truncated });
    },
    finish() {
      logger.info("仓库工具调用统计", { ...fields, 总调用次数: successes + failures, 成功次数: successes,
        失败次数: failures, ...calls, 返回字符数: characters, 截断次数: truncations });
    },
  };
}

/** 先校验结果，再在同一预算快照内决定是否重试。连续两次确认推理用满输出才降级。 */
export async function reviewWithAttempts(execution: ReviewExecution, input: AttemptInput): Promise<ReviewResult & {
  attempts: number;
  thinkingFallback: boolean;
}> {
  const { projectId, iid, reviewer, provider, model, logger, timeoutMs } = execution;
  const { batch, repositoryContext, systemPrompt, code } = input;
  const fields = { 项目ID: projectId, MR编号: iid, 批次: batch ?? "汇总" };
  const minTokens = execution.budget?.api === "openai-responses" ? 16 : 1;
  let budget = execution.budget;
  let prompt = systemPrompt;
  let correctedOutput = false;
  let exhaustionCount = 0;
  let thinkingFallback = false;
  if (budget && budget.maxTokens < minTokens) {
    throw new IncompleteReviewError("模型上下文不足", "context_limit");
  }
  for (let attempt = 1; ; attempt++) {
    const tools = repositoryContext && observeTools(logger, { ...fields, 提交SHA: repositoryContext.headSha, 尝试次数: attempt });
    try {
      const result = await reviewer.review({
        systemPrompt: prompt, code, provider, model, budget, thinkingFallback, repositoryContext, onRepositoryToolCall: tools?.record,
        signal: AbortSignal.timeout(timeoutMs), diagnosticContext: { projectId, iid, batch, attempt },
      });
      const text = batch ? result.text : stripMarkdownFences(result.text);
      if (!isUsableReviewOutput(result.text) || (text !== result.text && !isUsableReviewOutput(text))) {
        throw new IncompleteReviewError("未返回可用评审正文", "invalid_output", undefined, result.usage);
      }
      return { ...result, text, attempts: attempt, thinkingFallback };
    } catch (error) {
      // 即使截断也可能已计费，仅接受完整会话用量。其他错误保持未知。
      const incomplete = error instanceof IncompleteReviewError ? error : undefined;
      execution.onAttemptFailed(incomplete?.usage);
      if (attempt >= MAX_ATTEMPTS) throw error;
      exhaustionCount = incomplete?.reasoningExhausted ? exhaustionCount + 1 : 0;
      if (incomplete?.reason === "invalid_output") {
        if (correctedOutput) throw error;
        const nextPrompt = systemPrompt + OUTPUT_CORRECTION;
        const nextBudget = fitReviewBudget(budget, nextPrompt, code);
        if ((nextBudget && nextBudget.maxTokens < minTokens) || !execution.reserveExtra(1)) throw error;
        // 校正复用原始输入和当前额度，无效正文不会进入下一次请求。
        correctedOutput = true;
        prompt = nextPrompt;
        budget = nextBudget;
        logger.warn("本次输出无效，重新生成评审", { ...fields, 尝试次数: attempt, 模型: model, 下次预算: budget?.maxTokens });
      } else if (budget?.autoAdjust && incomplete && (incomplete.reason === "output_truncated" || incomplete.reason === "context_limit")) {
        if (exhaustionCount >= 2) {
          if (!execution.reserveExtra(1)) throw error;
          thinkingFallback = true;
          logger.warn("连续两轮推理耗尽输出额度，下一次尝试推理降级", { ...fields, 尝试次数: attempt,
            模型: model, 下次推理模式: "disabled", 下次预算: budget.maxTokens });
          continue;
        }
        const next = raiseReviewBudget(budget, incomplete);
        if (!next || !execution.reserveExtra(1)) throw error;
        logger.warn("评审输出截断，提高本次重试预算", { ...fields, 尝试次数: attempt, 模型: model,
          本次预算: budget.maxTokens, 下次预算: next.maxTokens, 允许上限: next.ceiling });
        budget = next;
      } else {
        if (!batch || !isRetryableBatchError(error)) throw error;
        if (budget?.autoAdjust && !execution.reserveExtra(1)) throw error;
        logger.warn("单批评审失败，准备重试", { ...fields, 尝试: `${attempt}/${MAX_ATTEMPTS}`,
          错误: error instanceof Error ? error.message : String(error) });
        await new Promise((resolve) => setTimeout(resolve, execution.retryDelayMs * attempt));
      }
    } finally {
      tools?.finish();
    }
  }
}
