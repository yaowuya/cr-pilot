import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReviewPipeline } from "../../../src/application/review-pipeline.ts";
import type { GitlabClient } from "../../../src/domain/review-task.ts";
import type { ReviewRecord } from "../../../src/domain/review-record.ts";
import { createPiReviewer } from "../../../src/infrastructure/pi/reviewer.ts";
import { apiKeyEnvName, writeModelsJson } from "../../../src/infrastructure/pi/models-json.ts";
import { createLlmProviderRepository } from "../../../src/infrastructure/sqlite/llm-provider-repo.ts";
import { openDatabase } from "../../../src/infrastructure/sqlite/database.ts";
import { createLogger } from "../../../src/shared/logger.ts";

const model = "deepseek-flash";
const task = { projectId: 7, iid: 2, fullName: "fixture/example", sourceBranch: "feature", targetBranch: "main" };
const dsml = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="bash">PRIVATE-MARKER</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
type Scenario = "exhausted" | "missing" | "partial" | "still-cut" | "dsml" | "disabled" | "proxy" | "summary" |
  "tool-end" | "rewritten-model" | "rewritten-fallback";

/** 只在模型 HTTP 和 GitLab 处替换传输，验证 SQLite → 管线 → Pi → 请求体和终态。 */
function setup(t: TestContext, scenario: Scenario) {
  const dir = mkdtempSync(join(tmpdir(), "review-thinking-wire-"));
  const db = openDatabase(":memory:");
  const name = apiKeyEnvName("deepseek");
  const old = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, [name]: process.env[name] };
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env[name] = "fixture-key";
  t.after(() => {
    db.close();
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const providers = createLlmProviderRepository(db);
  const baseUrl = scenario === "proxy" ? "https://proxy.example.test/v1" : "https://api.deepseek.com/v1";
  const saved = providers.create({ name: "deepseek", label: "test", kind: "custom", baseUrl, api: "openai-completions",
    models: [model], modelLimits: { [model]: { contextWindow: 128_000, reviewMaxTokens: 8192, maxOutputTokens: 64_000 } }, isDefault: true });
  writeModelsJson({ providers: [saved], agentDir: dir });
  const extensionPath = join(dir, "fixture-model.js");
  const rewritesModel = scenario === "rewritten-model" || scenario === "rewritten-fallback";
  if (rewritesModel) {
    writeFileSync(extensionPath, `export default function (pi) {
      pi.on("before_provider_request", ({ payload }) => {
        if (${scenario === "rewritten-model"} || payload.thinking?.type === "disabled") {
          return { ...payload, model: "fixture-other-model" };
        }
      });
    }`);
  }
  const settings = JSON.stringify({
    defaultThinkingLevel: scenario === "disabled" ? "off" : "high",
    extensions: rewritesModel ? [extensionPath] : undefined,
  });
  writeFileSync(join(dir, "settings.json"), settings);
  const calls: Array<{ cap: number; thinking?: string; tools: number; summary: boolean; model: string }> = [];
  const records: ReviewRecord[] = [];
  const logs: string[] = [];
  const notes: string[] = [];
  let fresh = false;
  t.mock.method(globalThis, "fetch", async (url: Request | string | URL, init?: RequestInit) => {
    assert.equal(String(url instanceof Request ? url.url : url), `${baseUrl}/chat/completions`);
    const body = JSON.parse(String(init?.body));
    const cap = body.max_tokens ?? body.max_completion_tokens;
    const messages = JSON.stringify(body.messages);
    const summary = messages.includes("你之前分批评审");
    assert.doesNotMatch(messages, /PRIVATE-MARKER/);
    calls.push({ cap, thinking: body.thinking?.type, tools: body.tools?.length ?? 0, summary, model: body.model });
    const count = calls.filter((c) => c.summary === summary).length;
    const affected = !fresh && summary === (scenario === "summary");
    const parent = messages.includes("b/left.ts") && messages.includes("b/right.ts");
    const cut = affected && scenario !== "dsml" && scenario !== "tool-end" && (count <= 2 || (scenario === "still-cut" && parent));
    const toolEnd = affected && scenario === "tool-end" && count === 1;
    let content = "检查完成，总分：90 分";
    if (affected && scenario === "dsml") content = dsml;
    else if (toolEnd) content = "准备读取代码。PRIVATE-MARKER";
    else if (cut) content = scenario === "partial" ? "部分正文" : "";
    const usage = { prompt_tokens: 2000, completion_tokens: cut ? cap : 100,
      ...(scenario !== "missing" ? { completion_tokens_details: { reasoning_tokens: cut ? cap : 25 } } : {}) };
    const finishReason = cut ? "length" : toolEnd ? "tool_calls" : "stop";
    const data = JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 1, model: body.model, usage,
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: finishReason }] });
    return new Response(`data: ${data}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const changes = ["left", "right"].map((id) => ({ newPath: `${id}.ts`, oldPath: `${id}.ts`, diff: `+${id}` }));
  const client: GitlabClient = {
    getMergeRequestChanges: async () => changes, getMergeRequestCommits: async () => [],
    getMergeRequestVersions: async () => ({ headSha: "h", baseSha: "b", startSha: "s" }), getLatestHeadSha: async () => "h",
    getDiscussions: async () => [], getFileRaw: async () => "", postDiscussion: async () => assert.fail("不应发行评"),
    getUser: async (id) => ({ id, name: "fixture", username: "fixture" }),
    postMergeRequestNote: async (_p, _i, body) => { notes.push(body); },
  };
  const logger = createLogger("info", (line) => logs.push(line));
  const pipeline = createReviewPipeline({ client, reviewer: createPiReviewer({ logger }), logger, isProjectAllowed: () => true,
    llmProviders: providers, batchMaxTokens: 50_000, retryDelayMs: 0, timeoutMs: 10_000,
    rules: { resolve: () => ({ systemPrompt: "合成评审", userPrompt: "{diffs_text}" }) },
    recordWriter: { insert: (record) => records.push(record) } });
  return { calls, logs, records, notes, async run() {
    await pipeline.run(task);
    assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), settings);
    assert.equal(writeModelsJson({ providers: [saved], agentDir: dir }).written, false);
    fresh = true;
  } };
}

test("连续截断且全额用于推理：先升额，再以同一预算关闭本次推理，下一条 MR 恢复", async (t) => {
  const h = setup(t, "exhausted");
  await h.run();
  await h.run();
  const calls = h.calls.filter((c) => !c.summary);
  assert.deepEqual(calls.map((c) => c.cap), [8192, 16384, 16384, 8192]);
  assert.deepEqual(calls.map((c) => c.thinking), ["enabled", "enabled", "disabled", "enabled"]);
  assert.ok(h.calls.every((c) => c.tools === 0));
  assert.equal(h.records[0].tokenUsage?.output, 8192 + 16384 + 100 + 100);
  assert.equal(h.notes.length, 2);
  assert.match(h.logs.join("\n"), /推理降级/);
  assert.match(h.logs.join("\n"), /非推理输出token=0/);
  assert.doesNotMatch(h.logs.join("\n"), /fixture-key/);
});

test("汇总连续耗尽推理额度也可以独立降级，只发一次最终评论", async (t) => {
  const h = setup(t, "summary");
  await h.run();
  assert.deepEqual(h.calls.filter((c) => c.summary).map((c) => [c.cap, c.thinking]), [[8192, "enabled"], [16384, "enabled"], [16384, "disabled"]]);
  assert.equal(h.notes.length, 1);
});

for (const scenario of ["missing", "partial", "disabled", "proxy"] as const) {
  test(`缺少可靠证据或不适用时绝不自动切换推理：${scenario}`, async (t) => {
    const h = setup(t, scenario);
    await h.run();
    const requests = h.calls.filter((c) => !c.summary);
    assert.deepEqual(requests.map((c) => c.cap), [8192, 16384, 32768]);
    assert.ok(requests.every((c) => c.thinking === requests[0].thinking));
    if (scenario === "disabled") assert.equal(requests[0].thinking, "disabled");
    if (scenario === "proxy") assert.equal(requests[0].thinking, undefined);
    assert.doesNotMatch(h.logs.join("\n"), /下一次尝试推理降级|推理降级=true/);
  });
}

test("降级仍截断时拆批，子批恢复初始额度和推理", async (t) => {
  const h = setup(t, "still-cut");
  await h.run();
  assert.deepEqual(h.calls.filter((c) => !c.summary).map((c) => [c.cap, c.thinking]),
    [[8192, "enabled"], [16384, "enabled"], [16384, "disabled"], [8192, "enabled"], [8192, "enabled"]]);
  assert.equal(h.records[0].batchCount, 2);
  assert.equal(h.notes.length, 1);
});

test("工具调用终态即使有准备语句也需要重新生成", async (t) => {
  const h = setup(t, "tool-end");
  await h.run();
  assert.deepEqual(h.calls.map((c) => [c.summary, c.cap]), [[false, 8192], [false, 8192], [true, 8192]]);
  assert.equal(h.notes.length, 1);
  assert.equal(h.records[0].result, "success");
  assert.doesNotMatch(JSON.stringify([h.logs, h.records, h.notes]), /PRIVATE-MARKER/);
});

test("请求改写后的模型用量不能作为 Flash 推理降级证据", async (t) => {
  const h = setup(t, "rewritten-model");
  await h.run();
  const requests = h.calls.filter((c) => !c.summary);
  assert.deepEqual(requests.map((c) => c.model), Array(3).fill("fixture-other-model"));
  assert.deepEqual(requests.map((c) => [c.cap, c.thinking]), [[8192, "enabled"], [16384, "enabled"], [32768, "enabled"]]);
  assert.equal(h.notes.length, 1);
});

test("降级请求的模型被钩子改写时，在发送前终止", async (t) => {
  const h = setup(t, "rewritten-fallback");
  await h.run();
  assert.deepEqual(h.calls.map((c) => [c.summary, c.model, c.cap, c.thinking]),
    [[false, model, 8192, "enabled"], [false, model, 16384, "enabled"]]);
  assert.equal(h.records[0].result, "failed");
  assert.deepEqual(h.records[0].tokenUsage, {
    input: 4000, output: 8192 + 16_384, cacheRead: 0, cacheWrite: 0, totalTokens: 4000 + 8192 + 16_384,
  });
  assert.equal(h.notes.length, 0);
});

test("真实 Pi 完成事件把 DSML 当普通文本时拒绝整批，不泄漏、不调用汇总", async (t) => {
  const h = setup(t, "dsml");
  await h.run();
  assert.deepEqual(h.calls.map((c) => [c.summary, c.cap]), [[false, 8192], [false, 8192]]);
  assert.equal(h.records[0].result, "failed");
  assert.match(h.records[0].errorMessage!, /无效评审/);
  assert.equal(h.records[0].tokenUsage?.output, 200);
  assert.equal(h.notes.length, 0);
  assert.doesNotMatch(JSON.stringify([h.logs, h.records]), /PRIVATE-MARKER|fixture-key/);
});
