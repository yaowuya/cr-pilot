const CONTROL_TAG = /<\s*\/?\s*(?:\|{1,2}\s*dsml\s*\|{1,2}|(?:tool_calls?|function_calls?|think)(?=[\s/>]|$))/i;
const QUOTED_TAG = /(`+|["'])(<[^<>\r\n]+>)\1/g;
const FENCE_LINE = /^[ \t]*(?:`{3,}|~{3,})[^\r\n]*\r?$/gm;
const FENCED_BLOCK = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)\r?\n([\s\S]*?)^[ \t]*\1[ \t]*\r?$/gm;
const XML_PLACEHOLDER = /^<(?:tool_calls?|function_calls?|think)\s*\/>$/i;
const CODE_STRING = /(["'`])(?:\\[^\r\n]|(?!\1)[^\\\r\n])*\1/g;
// 工具 JSON 可能跟在普通 Markdown 行后面，开头的字段也可能跨行。
const TOOL_ENVELOPE_START = /^[ \t]*(?:\[\s*)?\{[^{}]*?"(?:tool_calls|function_call)"\s*:\s*[\[{]/m;

function quotedCodeForValidation(block: string, fence: string, language: string, code: string): string {
  if (/^(?:xml|html)$/i.test(language.trim()) && XML_PLACEHOLDER.test(code.trim())) return "";
  if (!/^(?:[jt]sx?|javascript|typescript)$/i.test(language.trim())) return block;
  // 只忽略实际代码中的字符串。没有代码上下文的整段协议文本仍须拦截。
  const visibleCode = code.replace(CODE_STRING, (literal) => CONTROL_TAG.test(literal) ? '""' : literal);
  return /[\p{L}\p{N}]/u.test(visibleCode) ? `${fence}${language}\n${visibleCode}${fence}` : block;
}

function isUsableText(text: string): boolean {
  // 仅在校验副本中忽略代码字面量与带语言标记的单个 XML 占位示例。
  const normalized = text.normalize("NFKC");
  const unquoted = normalized
    .replace(FENCED_BLOCK, quotedCodeForValidation)
    .replace(QUOTED_TAG, (literal, _quote, tag: string) => CONTROL_TAG.test(tag) ? "" : literal);
  if (CONTROL_TAG.test(unquoted) || TOOL_ENVELOPE_START.test(unquoted)) return false;
  const visible = unquoted.replace(/<!--[\s\S]*?-->/g, "").replace(FENCE_LINE, "");
  return /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(visible);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** 定位字段不合法也可能走 Markdown 兜底，须独立检查已解码的评审正文。 */
function hasInvalidReviewFields(review: Record<string, unknown>, standalone: boolean): boolean {
  const summaryBody = asObject(review.summary)?.body;
  if (typeof summaryBody === "string" && !isUsableText(summaryBody)) return true;
  const findings: unknown[] = Array.isArray(review.findings) ? review.findings : [];
  let hasFindingBody = false;
  for (const item of findings) {
    const finding = asObject(item);
    if (typeof finding?.path === "string" && CONTROL_TAG.test(finding.path.normalize("NFKC"))) return true;
    if (typeof finding?.body === "string") {
      if (!isUsableText(finding.body)) return true;
      hasFindingBody = true;
    }
  }
  // 裸 JSON 或独立 JSON 围栏须有实际评审正文，外层 Markdown 可以承载有效结论。
  return standalone && typeof summaryBody !== "string" && !hasFindingBody;
}

function hasInvalidJsonContent(text: string, standalone: boolean): boolean {
  if (!/^[{\[]/.test(text)) return false;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return false; // 兼容以花括号开头的 Markdown 或不完整的代码示例。
  }
  const messages = Array.isArray(payload) ? payload : [payload];
  return messages.some((value: unknown) => {
    const item = asObject(value);
    if (!item) return false;
    if (Array.isArray(item.tool_calls) || asObject(item.function_call)) return true;
    return ("reviewed_head_sha" in item || ("summary" in item && Array.isArray(item.findings))) && hasInvalidReviewFields(item, standalone);
  });
}

/** 校验评审正文及其中的结构化内容。正常 Markdown 无需打分，正文原样保留。 */
export function isUsableReviewOutput(text: string): boolean {
  if (!isUsableText(text) || hasInvalidJsonContent(text.trim(), true)) return false;
  const standalone = !isUsableText(text.replace(FENCED_BLOCK, ""));
  for (const [, , , code] of text.matchAll(FENCED_BLOCK)) {
    if (hasInvalidJsonContent(code.trim(), standalone)) return false;
  }
  return true;
}
