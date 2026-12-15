import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiKeyEnvName, writeModelsJson } from "../../../src/infrastructure/pi/models-json.ts";
import { createPiReviewer } from "../../../src/infrastructure/pi/reviewer.ts";
import { createLogger } from "../../../src/shared/logger.ts";
import { createReviewPipeline } from "../../../src/application/review-pipeline.ts";
import type { GitlabClient } from "../../../src/domain/review-task.ts";
import { openDatabase } from "../../../src/infrastructure/sqlite/database.ts";
import { createLlmProviderRepository } from "../../../src/infrastructure/sqlite/llm-provider-repo.ts";

test("厂商预算由数据库流入实际 Pi 单轮请求，同名模型互不影响", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cr-pilot-budget-wire-"));
  const db = openDatabase(":memory:");
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  const key = "fixture-key";
  const model = "same-id";
  const configs = {
    "fixture-a": { contextWindow: 64_000, reviewMaxTokens: 4000 },
    "fixture-b": { contextWindow: 64_000, reviewMaxTokens: 16000 },
    "fixture-c": { contextWindow: 4096, reviewMaxTokens: 512 },
  };
  const savedKeys = Object.keys(configs).map((name) => [apiKeyEnvName(name), process.env[apiKeyEnvName(name)]] as const);
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    db.close();
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldDir;
    for (const [name, value] of savedKeys) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const repo = createLlmProviderRepository(db);
  const providers = Object.entries(configs).map(([name, limits]) => {
    process.env[apiKeyEnvName(name)] = key;
    return repo.create({ name, label: name, kind: "custom", baseUrl: `https://${name}.example.test/v1`, api: "openai-completions",
      models: [model], isDefault: false, modelLimits: { [model]: limits } });
  });
  writeModelsJson({ providers, agentDir: dir });
  const sent: [string, number][] = [];
  t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    assert.match(url.href, /^https:\/\/fixture-[abc]\.example\.test\/v1\/chat\/completions$/);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, model);
    sent.push([url.hostname, body.max_tokens ?? body.max_completion_tokens]);
    const frame = JSON.stringify({ id: "synthetic", object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, delta: { content: "合成正文" }, finish_reason: "stop" }] });
    return new Response(`data: ${frame}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  for (const [index, provider] of providers.entries()) {
    const result = await createPiReviewer().review({ provider: provider.name, model, systemPrompt: "合成提示词", code: "合成 diff",
      ...(index === 1 ? { repositoryContext: {
        headSha: "0".repeat(40), list: async () => ({ text: "", truncated: false }),
        read: async () => ({ text: "", truncated: false }), search: async () => ({ text: "", truncated: false }),
      } } : {}), signal: AbortSignal.timeout(5000) });
    assert.equal(result.text, "合成正文");
  }
  assert.deepEqual(sent, [["fixture-a.example.test", 4000], ["fixture-b.example.test", 16000], ["fixture-c.example.test", 1]]);
});

test("官方模型目录按端点与协议匹配，同名网关不能继承直连能力", async (t) => {
  const reviewer = createPiReviewer();
  await t.test("DeepSeek 根地址和 /v1 兼容地址支持自定义厂商名", () => {
    const target = { provider: "review-deepseek", model: "deepseek-flash", api: "openai-completions", baseUrl: "https://api.deepseek.com" };
    const catalog = reviewer.getModelCapabilities?.(target);
    assert.ok(catalog && catalog.maxOutputTokens > 16_384 && catalog.contextWindow >= catalog.maxOutputTokens);
    assert.deepEqual(reviewer.getModelCapabilities?.({ ...target, baseUrl: target.baseUrl + "/v1/" }), catalog);
    for (const change of [{ baseUrl: "https://private.example.test/v1" }, { baseUrl: target.baseUrl + "/custom" },
      { baseUrl: target.baseUrl + "?alias=other" }, { api: "openai-responses" }, { model: "other" }]) {
      assert.equal(reviewer.getModelCapabilities?.({ ...target, ...change }), undefined);
    }
  });
  await t.test("Moonshot 中国端点匹配 SDK 的 moonshotai-cn 目录", () => {
    const target = { provider: "moonshot", model: "kimi-k2.6", api: "openai-completions", baseUrl: "https://api.moonshot.cn/v1" };
    assert.deepEqual(reviewer.getModelCapabilities?.(target), { contextWindow: 262_144, maxOutputTokens: 262_144 });
    assert.equal(reviewer.getModelCapabilities?.({ ...target, baseUrl: "https://private.example.test/v1" }), undefined);
  });
});

test("磁盘模型仍使用原键但地址或协议已变更时，不发送快照预算请求", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "budget-drift-"));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
    rmSync(dir, { recursive: true, force: true });
  });
  const provider = "fixture";
  const model = "fixture-model";
  const initial = { baseUrl: "https://fixture.example.test/v1", api: "openai-completions" };
  const budget = { ...initial, contextWindow: 64_000, initialTokens: 4000, maxTokens: 8000, ceiling: 16_000, autoAdjust: true };
  const reviewer = createPiReviewer();
  const send = t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: "fixture transport" } }, { status: 400 }));
  for (const change of [{ baseUrl: "https://other.example.test/v1" }, { api: "openai-responses" }]) {
    await t.test(Object.keys(change)[0], async () => {
      writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { [provider]: {
        ...initial, ...change, apiKey: "fixture-key",
        models: [{ id: model, name: model, input: ["text"], contextWindow: 96_000, maxTokens: 12_000, reasoning: false }],
      } } }));
      send.mock.resetCalls();
      await assert.rejects(reviewer.review({ provider, model, budget, systemPrompt: "fixture", code: "fixture", signal: AbortSignal.timeout(5000) }));
      assert.equal(send.mock.callCount(), 0);
    });
  }
});

test("两次并发评审只给截断的一方升额，SDK 发出的每轮预算和用量可核查", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "budget-isolated-"));
  const db = openDatabase(":memory:");
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  const keyName = apiKeyEnvName("deepseek");
  const oldKey = process.env[keyName];
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env[keyName] = "fixture-key";
  t.after(() => {
    db.close();
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
    if (oldKey === undefined) delete process.env[keyName]; else process.env[keyName] = oldKey;
    rmSync(dir, { recursive: true, force: true });
  });
  const providers = createLlmProviderRepository(db);
  const model = "deepseek-flash";
  const provider = providers.create({ name: "deepseek", label: "DeepSeek", kind: "custom", api: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1", isDefault: true, models: [model],
    modelLimits: { [model]: { contextWindow: 128_000, reviewMaxTokens: 8192 } } });
  writeModelsJson({ providers: [provider], agentDir: dir });
  const requests: Record<string, number[]> = { large: [], small: [], summary: [] };
  const notes: number[] = [];
  const logs: string[] = [];
  const logger = createLogger("info", (line) => logs.push(line));
  t.mock.method(globalThis, "fetch", async (url: Request | string | URL, init?: RequestInit) => {
    assert.equal(String(url instanceof Request ? url.url : url), provider.baseUrl + "/chat/completions");
    const body = JSON.parse(String(init?.body));
    const text = JSON.stringify(body.messages);
    const key = text.includes("large.ts") ? "large" : text.includes("small.ts") ? "small" : "summary";
    const cap = body.max_tokens ?? body.max_completion_tokens;
    requests[key].push(cap);
    const cut = key === "large" && requests.large.length <= 2;
    const content = cut ? "PRIVATE-PARTIAL" : "合成结果";
    const usage = { prompt_tokens: 4321, completion_tokens: cut ? cap : 40, completion_tokens_details: { reasoning_tokens: 17 } };
    const chunk = JSON.stringify({ id: "synthetic", object: "chat.completion.chunk", created: 1, model, usage,
      choices: [{ index: 0, delta: { content }, finish_reason: cut ? "length" : "stop" }] });
    return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const client: GitlabClient = {
    getMergeRequestChanges: async (_p, iid) => [{ newPath: iid === 1 ? "large.ts" : "small.ts", oldPath: "x.ts", diff: "+synthetic" }],
    getMergeRequestCommits: async () => [], getMergeRequestVersions: async () => ({ headSha: "h", baseSha: "b", startSha: "s" }),
    getDiscussions: async () => [], getFileRaw: async () => "", getLatestHeadSha: async () => "h",
    getUser: async (id) => ({ id, name: "fixture", username: "fixture" }), postDiscussion: async () => ({id: "d", notes: []}),
    postMergeRequestNote: async (_p, iid) => { notes.push(iid); },
  };
  const totals = new Map<number, number | undefined>();
  const review = createReviewPipeline({ isProjectAllowed: () => true, client, reviewer: createPiReviewer({ logger }), logger,
    recordWriter: { insert(record) { totals.set(record.mrIid, record.tokenUsage?.output); } },
    llmProviders: providers, batchMaxTokens: 10_000, retryDelayMs: 0, timeoutMs: 10_000,
    rules: { resolve: () => ({ systemPrompt: "TEST", userPrompt: "{diffs_text}" }) } });
  await Promise.all([1, 2].map((iid) => review.run({ projectId: 7, iid, sourceBranch: "dev", targetBranch: "main", fullName: "test/example" })));
  assert.deepEqual(requests, { large: [8192, 16_384, 32_768], small: [8192], summary: [8192, 8192] });
  assert.deepEqual(notes.sort(), [1, 2]);
  assert.equal(totals.get(1), 8192 + 16_384 + 40 + 40, "截断输出也应计入，推理不重复相加");
  assert.equal(totals.get(2), 80);
  assert.equal(writeModelsJson({ providers: [provider], agentDir: dir }).written, false);
  const diagnostic = logs.find((line) => line.includes("实际请求预算=16384"));
  assert.ok(diagnostic);
  assert.match(diagnostic, /输入token=4321/);
  assert.match(diagnostic, /输出token=16384/);
  assert.match(diagnostic, /推理token=17/);
  assert.doesNotMatch(logs.join("\n"), /PRIVATE-PARTIAL|fixture-key|\+synthetic/);
});
