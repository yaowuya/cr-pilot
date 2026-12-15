import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReviewPipeline } from "../../src/application/review-pipeline.ts";
import type { Discussion, GitlabClient, MergeRequestTask } from "../../src/domain/review-task.ts";
import type { ReviewRecord } from "../../src/domain/review-record.ts";
import { createGitlabClient } from "../../src/infrastructure/gitlab/gitlab-client.ts";
import { openDatabase } from "../../src/infrastructure/sqlite/database.ts";
import { createLlmProviderRepository } from "../../src/infrastructure/sqlite/llm-provider-repo.ts";
import { createSilentLogger, type LogFields } from "../../src/shared/logger.ts";

const head = "a".repeat(40);
const task: MergeRequestTask = {
  projectId: 7, iid: 8, fullName: "fixture/project", sourceBranch: "feature", targetBranch: "main",
  gitlabUrl: "https://gitlab.example.invalid", gitlabToken: "fixture-private-task-token",
};

type Replies = string | string[];

/** 管线走真实追加/剔除流程，外部调用用隔离替身收集，绝不访问 GitLab。 */
function harness(batch: Replies, summary: Replies, failNote = false, prior?: { discussions: Discussion[]; providers: ReturnType<typeof createLlmProviderRepository> }) {
  const attempts = { batch: 0, summary: 0 };
  const inputs: { systemPrompt: string; code: string }[] = [];
  const logs: { message: string; fields?: LogFields }[] = [];
  const errors: { message: string; fields?: LogFields }[] = [];
  const logger = {
    ...createSilentLogger(),
    info: (message: string, fields?: LogFields) => { logs.push({ message, fields }); },
    warn: (message: string, fields?: LogFields) => { logs.push({ message, fields }); },
    error: (message: string, fields?: LogFields) => { errors.push({ message, fields }); },
  };
  const notes: string[] = [];
  const discussions: string[] = [];
  const records: ReviewRecord[] = [];
  let notifications = 0;
  const writer = createGitlabClient({
    url: task.gitlabUrl!, timeoutMs: 1000, insecureTls: false, logger,
    fetchFn: async () => new Response(`<html><title>WAF拦截页面</title><body>${task.gitlabToken}</body></html>`, {
      status: 403, headers: { "content-type": "text/html", "x-request-id": "waf-fixture-request" },
    }),
  });
  const client: GitlabClient = {
    getMergeRequestChanges: async () => [{ newPath: "a.ts", oldPath: "a.ts", diff: "@@ -0,0 +1 @@\n+one" }],
    getMergeRequestCommits: async () => [],
    getMergeRequestVersions: async () => ({ baseSha: "b".repeat(40), startSha: "c".repeat(40), headSha: head }),
    getDiscussions: async () => prior?.discussions ?? [],
    postDiscussion: async (_project, _iid, body, position) => {
      discussions.push(body);
      const discussion = { id: "discussion-1", notes: [{ id: 1, body, position }] };
      prior?.discussions.push(discussion);
      return discussion;
    },
    postMergeRequestNote: async (project, iid, body, url, token) => {
      notes.push(body);
      if (failNote) await writer.postMergeRequestNote(project, iid, body, url, token);
    },
    getLatestHeadSha: async () => head,
    getFileRaw: async () => "one",
    getUser: async (id) => ({ id, name: "fixture author", username: "fixture-author" }),
  };
  const pipeline = createReviewPipeline({
    client, logger, isProjectAllowed: () => true, batchMaxTokens: 6000, llmProviders: prior?.providers,
    rules: { resolve: () => ({ systemPrompt: "SYS", userPrompt: "评审 {diffs_text}", wecomWebhookUrl: "https://wecom.example.invalid" }) },
    retryDelayMs: 0,
    reviewer: {
      async review({ systemPrompt, code }) {
        inputs.push({ systemPrompt, code });
        const phase = systemPrompt.includes("你之前分批评审了同一变更的各部分") ? "summary" : "batch";
        const index = attempts[phase]++;
        const replies = phase === "summary" ? summary : batch;
        const text = typeof replies === "string" ? replies : replies[Math.min(index, replies.length - 1)];
        return { text, model: "fixture-model" };
      },
    },
    recordWriter: { insert: (record) => { records.push(record); } },
    wecomNotifier: { send: async () => { notifications += 1; } },
  });
  return { pipeline, notes, discussions, records, logs, errors, attempts, inputs, notifications: () => notifications };
}

const protocol = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="bash">PRIVATE-REPLY</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
const validReview = JSON.stringify({ reviewed_head_sha: head, summary: { body: "评审完成" },
  findings: [{ id: "safe", severity: "low", path: "a.ts", new_line: 1, body: "请核对边界" }] });

test("批次无效时仅校正一次且不把错误文本送入下一轮或汇总", async () => {
  const h = harness([protocol, validReview], "总分：90 分");
  await h.pipeline.run(task);
  assert.deepEqual(h.attempts, { batch: 2, summary: 1 });
  assert.match(h.inputs[0].systemPrompt, /没有可用工具/);
  assert.match(h.inputs[1].systemPrompt, /重新生成/);
  assert.match(h.inputs[2].systemPrompt, /没有可用工具/);
  assert.equal(h.discussions.length, 1);
  assert.equal(h.notes.length, 1);
  assert.doesNotMatch(JSON.stringify([h.inputs, h.notes, h.discussions, h.logs, h.records]), /PRIVATE-REPLY/);
});

test("无效汇总在发布任何行评之前重试，仍无效则不触发外部写入", async () => {
  const h = harness(validReview, `总分：99 分\n${protocol}`);
  await h.pipeline.run(task);
  assert.deepEqual(h.attempts, { batch: 1, summary: 2 });
  assert.equal(h.discussions.length + h.notes.length + h.notifications(), 0);
  assert.equal(h.records[0].result, "failed");
  assert.match(h.records[0].errorMessage!, /无效评审/);
  assert.doesNotMatch(JSON.stringify([h.errors, h.logs, h.records]), /PRIVATE-REPLY/);
});

test("汇总校正成功后只回写一次，批次不重跑", async () => {
  const h = harness(validReview, [protocol, "总分：86 分"]);
  await h.pipeline.run(task);
  assert.deepEqual(h.attempts, { batch: 1, summary: 2 });
  assert.deepEqual(h.notes, ["总分：86 分"]);
  assert.equal(h.discussions.length, 1);
});

test("空的结构化评审汇总必须校正，不能发出 JSON 空壳", async () => {
  const shell = JSON.stringify({ reviewed_head_sha: head, summary: { body: null }, findings: [] });
  for (const output of [shell, `\`\`\`json\n${shell}\n\`\`\``]) {
    const h = harness(validReview, [output, "检查完成"]);
    await h.pipeline.run(task);
    assert.deepEqual(h.attempts, { batch: 1, summary: 2 });
    assert.deepEqual(h.notes, ["检查完成"]);
  }
});

test("模型预算调整重跑时，不把其他文件的同名旧建议当作已发布", async (t) => {
  const providersDb = openDatabase(":memory:");
  t.after(() => providersDb.close());
  const providers = createLlmProviderRepository(providersDb);
  providers.create({ name: "fixture", label: "测试", kind: "custom", baseUrl: "https://example.invalid/v1",
    api: "openai-completions", models: ["fixture-model"],
    modelLimits: { "fixture-model": { contextWindow: 64_000, reviewMaxTokens: 4096 } }, isDefault: true });
  const prior = [{ id: "prior", notes: [{ id: 1, body: `旧建议\n\n<!-- marker:${head}:0:safe -->`,
    position: { new_path: "other.ts", new_line: 1, head_sha: head } }] }];
  const h = harness(validReview, "检查完成", false, { discussions: prior, providers });
  await h.pipeline.run(task);
  assert.equal(h.discussions.length, 1);
  assert.doesNotMatch(h.discussions[0], /:0:safe -->/);
  await h.pipeline.run(task);
  assert.equal(h.discussions.length, 1);

  const anchoredLegacy = [{ id: "same-finding", notes: [{ id: 2, body: `已发布的建议\n\n<!-- marker:${head}:2:safe -->`,
    position: { new_path: "a.ts", new_line: 1, head_sha: head } }] }];
  const legacy = harness(validReview, "检查完成", false, { discussions: anchoredLegacy, providers });
  await legacy.pipeline.run(task);
  assert.equal(legacy.discussions.length, 0);
});

test("拒绝工具协议的常见变体、结构化字段和空壳回复，不能进入 Markdown 兜底", async () => {
  for (const raw of [protocol, protocol.replaceAll("｜", "|"), "<|DSML|invoke name='bash'>", "<tool_call>{}</tool_call>",
    '<function_calls><invoke name="bash"/></function_calls>', '{"tool_calls":[{"type":"function"}]}',
    '```json\n{"function_call":{"name":"bash"}}\n```', `\`\`\`markdown\n${protocol}\n\`\`\``,
    "```markdown\n\n```", "   ", `分析结果\n\n${protocol}`, `\`\`\`json\n${validReview.replace("请核对边界", "<||DSML|| calls>")}\n\`\`\``,
    validReview.replace("请核对边界", "\\u003c||DSML|| calls>"), "<think>PRIVATE-REPLY</think>", "```xml\n<tool_call/>\n```",
    "输出如下\n```xml\n<tool_call>PRIVATE-REPLY</tool_call>\n```"]) {
    const h = harness(raw, "总分：99 分");
    await h.pipeline.run(task);
    assert.deepEqual(h.attempts, { batch: 2, summary: 0 }, `错误候选没有被拦截：${raw}`);
    assert.equal(h.records[0].result, "failed");
    assert.equal(h.notes.length + h.discussions.length + h.notifications(), 0);
  }
});

test("裸工具 JSON 夹在 Markdown 的位置描述中时，整批不得进入汇总", async () => {
  for (const json of ['{"tool_calls":[{"type":"function"}]}', '{\n  "role":"assistant",\n  "function_call":{}\n}']) {
    const h = harness(`请核对变更。\n\n位置：a.ts:1\n${json}`, "总分：99 分");
    await h.pipeline.run(task);
    assert.deepEqual(h.attempts, { batch: 2, summary: 0 });
    assert.equal(h.notes.length + h.discussions.length + h.notifications(), 0);
    assert.match(h.records[0].errorMessage!, /无效评审/);
  }
});

test("结构化定位不合法时仍校验 JSON 解码后的评审正文", async () => {
  const invalidAnchor = validReview.replace('"new_line":1', '"new_line":1,"old_line":1');
  const h = harness(invalidAnchor.replace("评审完成", "\\u003ctool_call/>"), "总分：99 分");
  await h.pipeline.run(task);
  assert.deepEqual(h.attempts, { batch: 2, summary: 0 });
  assert.equal(h.notes.length + h.discussions.length + h.notifications(), 0);
});

test("正常无分数评审、引用工具标记的说明和代码示例可以保留", async () => {
  const explanation = '协议解析存在问题，请对 `<tool_call>` 做校验。\n\n```ts\nconst example = "<｜｜DSML｜｜ calls>";\nconst pair = "<think>示例</think>";\n```\n\nXML 占位标记示例。\n\n```xml\n<tool_call/>\n```';
  const h = harness(explanation, "未发现其他问题。可用 `bash` 运行测试。");
  await h.pipeline.run(task);
  assert.deepEqual(h.attempts, { batch: 1, summary: 1 });
  assert.equal(h.records[0].result, "success");
  assert.ok(h.notes[0].includes(explanation));
});

test("行评从 Markdown 提取后只剩协议标记时，阻止回写且不混入汇总", async () => {
  const h = harness("请补充位置对应的检查结论。\n\n位置：a.ts:1\n`<tool_call>`\n\n以上是格式示例。", "检查完成");
  await h.pipeline.run(task);
  assert.deepEqual(h.attempts, { batch: 1, summary: 1 });
  assert.equal(h.discussions.length + h.notes.length + h.notifications(), 0);
  assert.equal(h.records[0].result, "failed");
  assert.match(h.records[0].errorMessage!, /无效评审/);
});

test("汇总去重后只剩协议标记时，在请求发出前校验最终正文", async () => {
  const h = harness(validReview, "请核对边界\n\n`<tool_call>`");
  await h.pipeline.run(task);
  assert.deepEqual(h.attempts, { batch: 1, summary: 1 });
  assert.equal(h.discussions.length, 1);
  assert.equal(h.notes.length + h.notifications(), 0);
  assert.equal(h.records[0].result, "failed");
  assert.match(h.records[0].errorMessage!, /无效评审/);
});

function assertCommentDiagnostics(logs: { message: string; fields?: LogFields }[], actual: string): void {
  const fields = logs.find((entry) => entry.message === "准备回写汇总评论")?.fields;
  assert.ok(fields, "应在最后一次正文变换之后记录汇总回写元数据");
  assert.equal(fields.项目ID, task.projectId);
  assert.equal(fields.MR编号, task.iid);
  assert.equal(fields.评论字数, actual.length);
  assert.equal(fields.评论字节数, Buffer.byteLength(actual, "utf8"));
  assert.equal(fields.评论SHA256, createHash("sha256").update(actual, "utf8").digest("hex"));
}

test("汇总回写诊断基于追加降级内容后的正文，而非模型汇总字数", async () => {
  const batch = "批次私有正文 fixture-private-source🙂";
  const h = harness(batch, "总分：90 分\n汇总正文");
  await h.pipeline.run(task);
  assert.equal(h.notes.length, 1);
  assert.ok(h.notes[0].includes(batch), "仍按原有逻辑保留未结构化批次");
  assertCommentDiagnostics(h.logs, h.notes[0]);
  assert.ok(!JSON.stringify(h.logs).includes("fixture-private-source"));
  assert.equal(h.records[0].result, "success");
});

test("汇总回写诊断基于剔除已发行内 finding 后的正文，发布行为不变", async () => {
  const finding = "fixture-private-finding：此行存在问题";
  const batch = JSON.stringify({
    reviewed_head_sha: head,
    summary: { body: "总分：90 分" },
    findings: [{ id: "f1", severity: "high", path: "a.ts", new_line: 1, body: finding }],
  });
  const h = harness(batch, `总分：90 分\n${finding}\n保留汇总结论`);
  await h.pipeline.run(task);
  assert.equal(h.discussions.length, 1);
  assert.equal(h.notes.length, 1);
  assert.equal(h.notes[0], "总分：90 分\n保留汇总结论");
  assertCommentDiagnostics(h.logs, h.notes[0]);
  assert.ok(!JSON.stringify(h.logs).includes("fixture-private-finding"));
});

test("WAF 回写失败仍只发布一次、记录失败并跳过企微，不落原始 HTML、正文或 token", async () => {
  const h = harness("fixture-private-source", "总分：90 分\n汇总私有内容", true);
  await h.pipeline.run(task);
  assert.equal(h.notes.length, 1);
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0].result, "failed");
  assert.match(h.records[0].errorMessage ?? "", /WAF.*拦截/);
  assert.match(h.records[0].errorMessage ?? "", /waf-fixture-request/);
  assert.equal(h.notifications(), 0);
  assertCommentDiagnostics(h.logs, h.notes[0]);
  const output = JSON.stringify({ logs: h.logs, errors: h.errors, records: h.records });
  assert.ok(!output.includes(task.gitlabToken!));
  assert.ok(!output.includes("fixture-private-source"));
  assert.ok(!output.includes("<html>"));
  const request = h.logs.find((entry) => entry.message === "GitLab 写入请求")?.fields;
  const json = JSON.stringify({ body: h.notes[0] });
  assert.equal(request?.请求体字节数, Buffer.byteLength(json, "utf8"));
  assert.equal(request?.请求体SHA256, createHash("sha256").update(json, "utf8").digest("hex"));
});
