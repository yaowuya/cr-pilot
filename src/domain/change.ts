/**
 * 变更分批纯逻辑：token 估算与按预算拆分。
 *
 * 全部为纯函数、零 IO，领域层可独立测试。算法依据设计决策 D-005：
 * 按字符数/4 估算 token（有意偏保守），单批预算取配置值的 85% 作安全阈值。
 */
import type { Change } from "./review-task.ts";

/**
 * 估算文本 token 数：按字符数/4 向上取整。
 *
 * 有意偏保守：代码约 3-4 字符/token，按 4 估算会让批次偏小而不是偏大，
 * 保证任何单批都不会超过模型上下文。内网模型词表未知，精确 tokenizer 收益
 * 有限，见设计决策 D-005。
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** 单批 token 预算的安全系数：只使用预算的 85%，为估算误差与 prompt 开销留余量。 */
const BATCH_THRESHOLD_RATIO = 0.85;

/** 评审请求中单个变更的文本，包含用于估算输入预算的文件头。 */
export function renderReviewDiff(change: Change): string {
  return `diff --git a/${change.oldPath} b/${change.newPath}\n${change.diff}`;
}

/**
 * 把变更列表按 token 预算拆成多批。
 *
 * 全局输入预算决定何时切文件或长行。模型窗口预算只约束装箱，不会产生额外字符切片。
 */
export function splitChangesIntoBatches(
  changes: Change[],
  maxTokens: number,
  promptOverheadTokens: number,
  diffAllowance?: number,
): Change[][] {
  const threshold = Math.floor(maxTokens * BATCH_THRESHOLD_RATIO) - promptOverheadTokens;
  if (threshold <= 0) {
    // 预算连 prompt 都装不下：每个文件单列一批，由调用方在评审时暴露问题。
    return changes.map((change) => [change]);
  }

  const units: Change[] = [];
  for (const change of changes) {
    if (estimateTokens(change.diff) <= threshold) {
      units.push(change);
      continue;
    }
    for (const part of splitByDiffLines(change, threshold)) {
      units.push(part);
    }
  }

  const batches: Change[][] = [];
  let current: Change[] = [];
  let currentTokens = 0;
  let currentDiffTokens = 0;
  for (const unit of units) {
    const unitTokens = estimateTokens(unit.diff);
    const renderedTokens = diffAllowance === undefined ? 0 : estimateTokens(`${renderReviewDiff(unit)}\n\n`);
    const fitsContext = diffAllowance === undefined || currentDiffTokens + renderedTokens <= diffAllowance;
    if (current.length > 0 && (!fitsContext || currentTokens + unitTokens > threshold)) {
      batches.push(current);
      current = [];
      currentTokens = 0;
      currentDiffTokens = 0;
    }
    current.push(unit);
    currentTokens += unitTokens;
    currentDiffTokens += renderedTokens;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

/**
 * 只将失败批一分为二。优先保留整文件，同一文件只在完整 unified diff 块之间切分，
 * 避免把没有行号的残片当作可定位的评审证据。单个块无法安全再拆时交给调用方报告。
 */
export function bisectReviewBatch(batch: Change[]): [Change[], Change[]] | undefined {
  if (batch.length > 1) {
    const middle = Math.ceil(batch.length / 2);
    return [batch.slice(0, middle), batch.slice(middle)];
  }
  const change = batch[0];
  if (!change) return undefined;
  const hunks = [...change.diff.matchAll(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm)];
  if (hunks.length < 2) return undefined;
  const offset = hunks[Math.floor(hunks.length / 2)].index;
  return [[{ ...change, diff: change.diff.slice(0, offset) }], [{ ...change, diff: change.diff.slice(offset) }]];
}

/** 把单个超预算文件按 diff 行拆成多个保留元信息的 Change。 */
function splitByDiffLines(change: Change, threshold: number): Change[] {
  const lines = change.diff.split("\n");
  const parts: Change[] = [];
  let current: string[] = [];
  let currentTokens = 0;
  const flush = (): void => {
    if (current.length === 0) return;
    parts.push({ ...change, diff: current.join("\n") });
    current = [];
    currentTokens = 0;
  };
  for (const line of lines) {
    const lineTokens = estimateTokens(line);
    if (lineTokens > threshold) {
      flush();
      for (const chunk of splitByCharacters(line, threshold)) {
        parts.push({ ...change, diff: chunk });
      }
      continue;
    }
    if (currentTokens + lineTokens > threshold) {
      flush();
    }
    current.push(line);
    currentTokens += lineTokens;
  }
  flush();
  return parts.length > 0 ? parts : [{ ...change }];
}

/** 把单行超预算的文本按字符切块，每块不超过阈值。 */
function splitByCharacters(line: string, threshold: number): string[] {
  const chunks: string[] = [];
  let remaining = line;
  while (remaining.length > 0) {
    const take = Math.max(threshold * 4, 1);
    chunks.push(remaining.slice(0, take));
    remaining = remaining.slice(take);
  }
  return chunks;
}
