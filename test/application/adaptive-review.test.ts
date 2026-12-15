import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createReviewPipeline } from "../../src/application/review-pipeline.ts";
import type { LlmModelLimits } from "../../src/domain/llm-provider.ts";
import type { Change, GitlabClient } from "../../src/domain/review-task.ts";
import type { ReviewRecord } from "../../src/domain/review-record.ts";
import { createPiReviewer } from "../../src/infrastructure/pi/reviewer.ts";
import { openDatabase } from "../../src/infrastructure/sqlite/database.ts";
import { createLlmProviderRepository } from "../../src/infrastructure/sqlite/llm-provider-repo.ts";
import { createLogger } from "../../src/shared/logger.ts";

const task = { projectId: 10, iid: 20, fullName: "group/example", sourceBranch: "topic", targetBranch: "main" };
const limits = { contextWindow: 64_000, reviewMaxTokens: 3000, maxOutputTokens: 14_000 };
const changes: Change[] = ["left", "right"].map((id) => ({ newPath: `${id}.ts`, oldPath: `${id}.ts`, diff: `@@ -0,0 +1 @@\n+${id}()` }));
type Outcome = "length" | "partial" | "context" | "network" | "ok";

/** 用真实的 Pi 终态分类、管线和 SQLite，只在模型会话和 GitLab 网络处替换。 */
function harness(t: TestContext, respond: (code: string, summary: boolean, call: number) => Outcome,
  options: { limits?: LlmModelLimits; changes?: Change[]; userPrompt?: string; sentCap?: number; batchMaxTokens?: number } = {}) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const providers = createLlmProviderRepository(db);
  const provider = providers.create({ name: "private-gw", label: "Fixture", kind: "custom", baseUrl: "https://provider.example.test/v1",
    api: "openai-completions", models: ["sample"], modelLimits: { sample: options.limits ?? limits }, isDefault: true });
  const notes: string[] = [];
  const records: ReviewRecord[] = [];
  const logs: string[] = [];
  const attempts: Array<{ text: string; budget?: number; summary: boolean }> = [];
  const logger = createLogger("info", (line) => logs.push(line));
  const client: GitlabClient = {
    getMergeRequestChanges: async () => options.changes ?? changes, getMergeRequestCommits: async () => [],
    getMergeRequestVersions: async () => ({ baseSha: "b", headSha: "h", startSha: "s" }),
    getLatestHeadSha: async () => "h", getFileRaw: async () => "", getDiscussions: async () => [],
    postDiscussion: async () => assert.fail("合成测试不应发行评"),
    postMergeRequestNote: async (_p, _i, body) => { notes.push(body); },
    getUser: async (id) => ({ id, username: "fixture", name: "Fixture" }),
  };
  const reviewer = createPiReviewer({ logger, sessionFactory: async (input) => {
    const summary = input.systemPrompt.includes("你之前分批评审");
    let outcome: Outcome = "ok";
    let text = "";
    return {
      model: { provider: provider.name, id: "sample", api: provider.api, baseUrl: provider.baseUrl },
      async prompt(code) {
        attempts.push({ text: code, budget: input.budget?.maxTokens, summary });
        outcome = respond(code, summary, attempts.length);
        if (outcome === "network") throw new Error("ECONNRESET");
        text = summary ? "总分：90 分" : `完成-${code.includes("left.ts") ? "L" : "R"}`;
      },
      getLastAssistantText: () => outcome === "partial" ? "不完整的私有回复" : outcome === "ok" ? text : "",
      getTerminalDiagnostic: () => {
        if (outcome === "context") return { stopReason: "error", errorKind: "context_limit" };
        if (outcome === "ok") return { stopReason: "stop", errorKind: "empty_response" };
        return { stopReason: "length", errorKind: "output_truncated", requestMaxTokens: options.sentCap };
      },
      dispose() {},
    };
  } });
  const pipeline = createReviewPipeline({ isProjectAllowed: () => true, logger, llmProviders: providers, reviewer, client,
    retryDelayMs: 0, batchMaxTokens: options.batchMaxTokens ?? 40_000, recordWriter: { insert: (record) => records.push(record) },
    rules: { resolve: () => ({ systemPrompt: "合成规则", userPrompt: options.userPrompt ?? "{diffs_text}" }) },
  });
  return { run: () => pipeline.run(task), attempts, notes, records, logs, persisted: () => providers.get(provider.id)?.modelLimits.sample };
}

test("大输入预先给模型留出输出空间，避免正常评审被 SDK 压低预算", async (t) => {
  const files = changes.map((change) => ({ ...change, diff: "+".repeat(22_000) }));
  const h = harness(t, () => "ok", { changes: files, limits: { ...limits, contextWindow: 16_000, reviewMaxTokens: 4000 } });
  await h.run();
  assert.equal(h.records[0].batchCount, 2);
  assert.equal(h.attempts.length, 3);
  assert.equal(h.notes.length, 1);
});

test("模型窗口较小时首批按可用上下文装入完整文件", async (t) => {
  const files = Array.from({ length: 12 }, (_, index) => ({
    newPath: `small-${index}.ts`, oldPath: `small-${index}.ts`, diff: `+${"x".repeat(8000)}`,
  }));
  const h = harness(t, () => "ok", {
    changes: files, limits: { ...limits, contextWindow: 16_000 }, batchMaxTokens: 120_000,
  });
  await h.run();
  const requests = h.attempts.filter((attempt) => !attempt.summary);
  assert.ok(requests.length > 2);
  assert.ok(requests.every((request) => request.budget === 3000));
  for (const { newPath } of files) {
    assert.equal(requests.filter(({ text }) => text.includes(`b/${newPath}\n`)).length, 1);
  }
  assert.equal(h.records[0].result, "success");
});

test("最小模型窗口能按 SDK 的输出下限发送较短的评审", async (t) => {
  const h = harness(t, () => "ok", {
    changes: [changes[0]], limits: { contextWindow: 4096, reviewMaxTokens: 512, maxOutputTokens: 512 },
  });
  await h.run();
  assert.deepEqual(h.attempts.map((attempt) => attempt.budget), [1, 1]);
  assert.equal(h.records[0].result, "success");
});

test("拆分后任一子批仍然截断时明确记下覆盖缺口，不重复评审成功的同级批次", async (t) => {
  const h = harness(t, (code, summary) => !summary && code.includes("right.ts") ? "partial" : "ok",
    { limits: { ...limits, maxOutputTokens: 3000 } });
  await h.run();
  assert.equal(h.attempts.filter((a) => a.text.includes("left.ts") && !a.text.includes("right.ts")).length, 1);
  assert.match(h.records[0].errorMessage!, /截断/);
  assert.equal(h.records[0].batchCount, 2);
  assert.doesNotMatch(h.notes.join(""), /不完整的私有回复/);
});

test("同批连续截断按倍数升额并受管理员上限约束，汇总从初始值开始", async (t) => {
  const profile = { ...limits, autoMaxTokens: 9500 };
  const h = harness(t, (_code, _summary, call) => call === 1 ? "length" : call === 2 ? "partial" : "ok", { limits: profile });
  await h.run();
  assert.deepEqual(h.attempts.map((a) => a.budget), [3000, 6000, 9500, 3000]);
  assert.deepEqual(h.persisted(), profile);
  assert.equal(h.notes.length, 1);
  assert.equal(h.records[0].batchCount, 1);
  assert.equal(h.records[0].tokenUsage, null);
  assert.match(h.logs.join("\n"), /下次预算=9500/);
  assert.doesNotMatch(h.logs.join("\n") + h.attempts.at(-1)?.text, /不完整的私有回复/);
});

test("达到模型上限仍截断只拆当前批，两个子批按顺序合并，不提交父批残文", async (t) => {
  const h = harness(t, (code, summary) => !summary && code.includes("left.ts") && code.includes("right.ts") ? "partial" : "ok",
    { limits: { ...limits, maxOutputTokens: 5000 } });
  await h.run();
  assert.deepEqual(h.attempts.map((a) => a.budget), [3000, 5000, 3000, 3000, 3000]);
  assert.deepEqual(h.attempts.slice(2, 4).map((a) => [a.text.includes("left.ts"), a.text.includes("right.ts")]), [[true, false], [false, true]]);
  assert.match(h.attempts.at(-1)!.text, /完成-L[\s\S]*完成-R/);
  assert.equal(h.records[0].batchCount, 2);
  assert.equal(h.records[0].result, "success");
  assert.equal(h.notes.length, 1);
  assert.match(h.logs.join("\n"), /拆分/);
});

test("上下文受限、实际请求被收紧或模型能力未知时，直接减小批次", async (t) => {
  for (const scenario of ["context", "clamped", "mismatch", "unknown"]) {
    const h = harness(t, (_code, _summary, n) => n === 1 ? scenario === "context" ? "context" : "length" : "ok", {
      limits: scenario === "unknown" ? { ...limits, maxOutputTokens: undefined } : limits,
      sentCap: scenario === "clamped" ? 2300 : scenario === "mismatch" ? 6000 : undefined,
    });
    await h.run();
    assert.equal(h.attempts.length, 4, scenario);
    assert.ok(!h.attempts[1].text.includes("right.ts"), scenario);
    assert.equal(h.records[0].batchCount, 2);
  }
});

test("非截断重试不升额，关闭自动调节时沿用固定值", async (t) => {
  const network = harness(t, (_c, _s, n) => n === 1 ? "network" : "ok");
  await network.run();
  assert.deepEqual(network.attempts.map((a) => a.budget), [3000, 3000, 3000]);
  const fixed = harness(t, () => "length", { limits: { ...limits, autoAdjust: false } });
  await fixed.run();
  assert.deepEqual(fixed.attempts.map((a) => a.budget), [3000, 3000, 3000]);
  assert.equal(fixed.notes.length, 0);
});

test("多个原批共享额外调用次数，失败批不会耗尽后续批次的首次尝试", async (t) => {
  const many = Array.from({ length: 10 }, (_, i) => ({ newPath: `many-${i}.ts`, oldPath: `many-${i}.ts`, diff: "+".repeat(2400) }));
  const h = harness(t, () => "length", { changes: many, batchMaxTokens: 1000 });
  await h.run();
  assert.equal(h.records[0].batchCount, 10);
  assert.equal(h.attempts.length, 18);
  assert.ok(h.attempts.at(-1)!.text.includes("many-9.ts"));
  assert.equal(h.notes.length, 0);
});

test("已按字符切开的长行与相邻片段不能在截断后再单独送审", async (t) => {
  const h = harness(t, () => "length", {
    limits: { ...limits, maxOutputTokens: 3000 }, batchMaxTokens: 100,
    changes: [{ ...changes[0], diff: `@@ -0,0 +1,2 @@\n+${"x".repeat(400)}\n+end()` }],
  });
  await h.run();
  assert.equal(h.records[0].batchCount, 3);
  assert.equal(h.attempts.length, 3);
});

test("窗口不足时不会按极小的动态阈值把一行切成成百上千批", async (t) => {
  const h = harness(t, () => "ok", { limits: { ...limits, contextWindow: 4200, maxOutputTokens: 4000, reviewMaxTokens: 3950 },
    changes: [{ ...changes[0], diff: "+".repeat(40_000) }] });
  await h.run();
  assert.equal(h.attempts.length, 0);
  assert.match(h.records[0].errorMessage!, /上下文不足/);
  assert.equal(h.notes.length, 0);
});

test("单文件按完整 diff 块拆开，保留路径、头和每个变更，缺少 diff 占位符时停止", async (t) => {
  const single = { oldPath: "a.ts", newPath: "b.ts", diff: "@@ -1 +1 @@\n-old\n+left\n@@ -14 +14 @@\n-old\n+right" };
  for (const includeDiff of [true, false]) {
    const h = harness(t, (_c, _s, n) => n === 1 ? "length" : "ok", {
      changes: [single], limits: { ...limits, maxOutputTokens: 3000 }, userPrompt: includeDiff ? "{diffs_text}" : "无占位符",
    });
    await h.run();
    if (!includeDiff) {
      assert.equal(h.notes.length, 0);
      assert.equal(h.attempts.length, 1);
      continue;
    }
    assert.equal(h.attempts.length, 4);
    assert.match(h.attempts[1].text, /diff --git a\/a.ts b\/b.ts\n@@ -1 \+1 @@\n-old\n\+left/);
    assert.doesNotMatch(h.attempts[1].text, /\+right/);
    assert.match(h.attempts[2].text, /diff --git a\/a.ts b\/b.ts\n@@ -14 \+14 @@\n-old\n\+right/);
    assert.doesNotMatch(h.attempts[2].text, /\+left/);
  }
});

test("无法再拆时明确失败，不将残缺回复用于汇总或回写", async (t) => {
  const h = harness(t, () => "partial", { changes: [changes[0]], limits: { ...limits, maxOutputTokens: 3000 } });
  await h.run();
  assert.equal(h.attempts.length, 1);
  assert.match(h.records[0].errorMessage!, /截断/);
  assert.equal(h.records[0].result, "failed");
  assert.equal(h.notes.length, 0);
});

test("持续截断的拆分总量有界，丢弃不完整的评审且保留每个原始文件的处理机会", async (t) => {
  const many = Array.from({ length: 42 }, (_, i) => ({ newPath: `file-${i}.ts`, oldPath: `file-${i}.ts`, diff: "+new()" }));
  const h = harness(t, () => "length", { changes: many });
  await h.run();
  assert.ok(h.attempts.length >= 5 && h.attempts.length <= 9, `实际尝试 ${h.attempts.length}`);
  assert.ok(many.every(({ newPath }) => h.attempts.slice(3).some((a) => a.text.includes(`b/${newPath}\n`))));
  assert.equal(h.notes.length, 0);
  assert.equal(h.records[0].result, "failed");
});

test("汇总阶段仅在截断后升额，仍未完成时不能发布部分评论", async (t) => {
  const h = harness(t, (_code, summary, n) => summary && n === 2 ? "length" : "ok");
  await h.run();
  assert.deepEqual(h.attempts.map((a) => a.budget), [3000, 3000, 6000]);
  assert.equal(h.notes.length, 1);
  const broken = harness(t, (_code, summary) => summary ? "partial" : "ok");
  await broken.run();
  assert.equal(broken.notes.length, 0);
  assert.equal(broken.records[0].result, "failed");
  assert.match(broken.records[0].errorMessage!, /截断/);
});
