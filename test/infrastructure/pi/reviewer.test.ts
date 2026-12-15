import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../../../src/shared/logger.ts";
import { AgentSession, createAgentSession } from "@earendil-works/pi-coding-agent";
import type { RepositoryReadAccess, RepositoryToolCallEvent } from "../../../src/domain/repository-context.ts";

const repositoryAccess: RepositoryReadAccess = {
  headSha: "a".repeat(40),
  list: async () => ({text:"a.ts",truncated:false}),
  read: async () => ({text:"1: fixture",truncated:false}),
  search: async () => ({text:"",truncated:false}),
};
import {
  buildLoaderOptions,
  buildRepositorySessionOptions,
  buildUserMessage,
  createIsolatedWorkspace,
  createPiReviewer,
  EmptyReviewError,
  type PiSessionLike,
} from "../../../src/infrastructure/pi/reviewer.ts";

function fakeSession(text: string | undefined) {
  let disposeCount = 0;
  const session: PiSessionLike = {
    prompt: async () => {},
    getLastAssistantText: () => text,
    model: {
      provider: "test-provider",
      id: "test-model",
      baseUrl: "https://test-provider.example/v1",
      api: "openai-responses",
    },
    dispose: () => {
      disposeCount += 1;
    },
  };
  return { session, disposeCount: () => disposeCount };
}

test("createIsolatedWorkspace 返回已存在且为空的目录", () => {
  const dir = createIsolatedWorkspace();
  try {
    assert.equal(existsSync(dir), true);
    assert.deepEqual(readdirSync(dir), []);
    assert.notEqual(dir, createIsolatedWorkspace());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildLoaderOptions 保留旧模式的 context/skills/templates 关闭约定", () => {
  const options = buildLoaderOptions({ prompt: "PROMPT", cwd: "C:/tmp/x", agentDir: "C:/agent" });
  assert.equal(options.cwd, "C:/tmp/x");
  assert.equal(options.agentDir, "C:/agent");
  assert.equal(options.noContextFiles, true);
  assert.equal(options.noSkills, true);
  assert.equal(options.noPromptTemplates, true);
  assert.equal(options.systemPromptOverride?.("base"), "PROMPT");
  assert.deepEqual(options.appendSystemPromptOverride?.(["base"]), []);
});

test("buildUserMessage 有上下文时前置背景段", () => {
  assert.match(buildUserMessage("CODE", "CTX"), /CTX[\s\S]*CODE/);
  assert.equal(buildUserMessage("CODE"), "待评审的代码变更：\nCODE");
});

test("上下文会话初始化期间取消，不执行 prompt 且等待 abort 后释放", async () => {
  const controller = new AbortController();
  let resolveFactory!: (session: PiSessionLike) => void;
  let prompted = false;
  let aborted = false;
  let disposed = false;
  const reviewer = createPiReviewer({sessionFactory:async (options) => {
    assert.equal(options.repositoryContext, repositoryAccess);
    return new Promise<PiSessionLike>(resolve => {resolveFactory = resolve;});
  }});
  const pending = reviewer.review({systemPrompt:"s",code:"diff",signal:controller.signal,repositoryContext:repositoryAccess});
  controller.abort();
  resolveFactory({prompt:async()=>{prompted=true;},getLastAssistantText:()=>"text",model:undefined,
    abort:async()=>{await new Promise(resolve=>setTimeout(resolve,10));aborted=true;},
    dispose:()=>{assert.equal(aborted,true);disposed=true;}});
  await assert.rejects(pending);
  assert.equal(prompted,false);
  assert.equal(disposed,true);
});

test("上下文 SDK options 无发现资源，实际激活工具只有三种仓库读取", async () => {
  const cwd = createIsolatedWorkspace();
  const agentDir = createIsolatedWorkspace();
  const options = buildRepositorySessionOptions({systemPrompt:"trusted-prompt",cwd,agentDir,repositoryContext:repositoryAccess,signal:new AbortController().signal,
    settings:{defaultProvider:"safe-provider",defaultModel:"safe-model",packages:["must-not-install"],extensions:["must-not-run"],defaultTools:["bash"],defaultThinkingLevel:"low"}});
  try {
    assert.equal(options.cwd,cwd);
    assert.equal(options.settingsManager?.getDefaultProvider(),"safe-provider");
    assert.equal(options.settingsManager?.getDefaultModel(),"safe-model");
    assert.equal(options.settingsManager?.getDefaultThinkingLevel(),"low");
    assert.deepEqual(options.settingsManager?.getSettings().packages,undefined);
    assert.deepEqual(options.tools,["repo_list","repo_read","repo_search"]);
    await options.resourceLoader!.reload();
    assert.deepEqual(options.resourceLoader!.getAgentsFiles(),{agentsFiles:[]});
    assert.deepEqual(options.resourceLoader!.getAppendSystemPrompt(),[]);
    assert.deepEqual(options.resourceLoader!.getExtensions().extensions,[]);
    assert.equal(options.resourceLoader!.getSystemPrompt(),"trusted-prompt");
    const {session} = await createAgentSession(options);
    try {
      assert.deepEqual(session.getActiveToolNames().sort(),["repo_list","repo_read","repo_search"]);
    } finally {await session.abort();session.dispose();}
    assert.deepEqual(readdirSync(cwd),[],"SDK cwd 不写入仓库或会话文件");
  } finally {rmSync(cwd,{recursive:true,force:true});rmSync(agentDir,{recursive:true,force:true});}
});

test("createPiReviewer 正常路径返回文本与模型并释放一次", async () => {
  const { session, disposeCount } = fakeSession("  评审结论  ");
  const reviewer = createPiReviewer({ sessionFactory: async () => session });
  const result = await reviewer.review({ systemPrompt: "P", code: "CODE", signal: AbortSignal.timeout(5000) });
  assert.equal(result.text, "评审结论");
  assert.equal(result.provider, "test-provider");
  assert.equal(result.model, "test-model");
  assert.equal(result.baseUrl, "https://test-provider.example/v1");
  assert.equal(result.api, "openai-responses");
  assert.equal(disposeCount(), 1);
});

test("createPiReviewer 对空文本抛 EmptyReviewError 且仍释放", async () => {
  const { session, disposeCount } = fakeSession("   ");
  const reviewer = createPiReviewer({ sessionFactory: async () => session });
  await assert.rejects(
    () => reviewer.review({ systemPrompt: "P", code: "CODE", signal: AbortSignal.timeout(5000) }),
    EmptyReviewError,
  );
  assert.equal(disposeCount(), 1);
});

function useFixtureAgentDir(t: TestContext): string {
  const agentDir = createIsolatedWorkspace();
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  });
  return agentDir;
}

test("官方 DeepSeek Flash 仓库评审兼容 thinking 工具续轮", async (t) => {
  const reasoning = "synthetic-private-reasoning";
  for (const fixture of [
    { name: "原样回传推理内容", thinking: "enabled", replay: reasoning },
    { name: "动态升额保持 thinking 与工具续轮预算", thinking: "enabled", replay: reasoning, budget: 16_384 },
    { name: "单次降级覆盖高推理设置但保留只读工具", thinking: "disabled", budget: 16_384, fallback: true, defaultThinkingLevel: "high" },
    { name: "续轮推理被钩子重新开启时保留已完成工具轮的用量", thinking: "disabled", budget: 16_384, fallback: true, rewriteContinuation: true },
    { name: "沿用 SDK 默认选模时也兼容", defaultSelection: true, thinking: "enabled", replay: reasoning },
    { name: "模型未返回推理时保留空字段", thinking: "enabled", replay: "" },
    { name: "尊重显式关闭", thinking: "disabled", defaultThinkingLevel: "off" },
    { name: "不改变同名模型的代理接入", baseUrl: "https://proxy.example/deepseek.com/v1" },
    { name: "不改变 SDK 默认选中的代理", defaultSelection: true, baseUrl: "https://proxy.example/deepseek.com/v1" },
    { name: "不改变其他 DeepSeek 模型", model: "deepseek-chat" },
    { name: "不改变无工具评审", withoutTools: true },
  ]) {
    await t.test(fixture.name, async (subtest) => {
      const agentDir = useFixtureAgentDir(subtest);
      const baseUrl = fixture.baseUrl ?? "https://api.deepseek.com/v1";
      const model = fixture.model ?? "deepseek-flash";
      writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {
        deepseek: { baseUrl, api: "openai-completions", apiKey: "fixture-api-key", models: [{
          id: model, name: model, input: ["text"], reasoning: false, contextWindow: 128_000, maxTokens: 8192,
        }] },
      } }));
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
        defaultProvider: fixture.defaultSelection ? "deepseek" : undefined,
        defaultModel: fixture.defaultSelection ? model : undefined,
        defaultThinkingLevel: fixture.defaultThinkingLevel,
      }));
      const requests: {
        model: string; thinking?: { type: string }; reasoning_effort?: string; tools?: unknown[];
        max_tokens?: number; max_completion_tokens?: number;
        messages: { role: string; reasoning_content?: string; tool_call_id?: string }[];
      }[] = [];
      if (fixture.rewriteContinuation) {
        const sdkPrompt = AgentSession.prototype.prompt;
        // 仓库模式禁用扩展，在工具续轮进入实际请求守卫前模拟同样的负载改写。
        subtest.mock.method(AgentSession.prototype, "prompt", function (this: AgentSession, ...args: Parameters<AgentSession["prompt"]>) {
          const checkPayload = this.agent.onPayload;
          this.agent.onPayload = (payload, model) => checkPayload?.(
            requests.length === 1 ? { ...payload as object, thinking: { type: "enabled" } } : payload, model,
          );
          return sdkPrompt.apply(this, args);
        });
      }
      subtest.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        assert.equal(String(input instanceof Request ? input.url : input), `${baseUrl}/chat/completions`);
        requests.push(JSON.parse(String(init?.body)));
        assert.ok(requests.length <= 2);
        const toolCall = !fixture.withoutTools && requests.length === 1;
        const delta = toolCall ? {
          role: "assistant",
          ...(fixture.replay ? { reasoning_content: fixture.replay } : {}),
          tool_calls: [{ index: 0, id: "fixture_call", type: "function", function: { name: "repo_list", arguments: "{}" } }],
        } : { role: "assistant", content: "合成评审正文" };
        const frame = (d: object, finish_reason: string | null) => JSON.stringify({
          id: "fixture", object: "chat.completion.chunk", created: 1, model,
          ...(toolCall && fixture.rewriteContinuation ? { usage: { prompt_tokens: 50, completion_tokens: 3 } } : {}),
          choices: [{ index: 0, delta: d, finish_reason }],
        });
        return new Response(`data: ${frame(delta, null)}\n\ndata: ${frame({}, toolCall ? "tool_calls" : "stop")}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } });
      });
      const lines: string[] = [];
      const pending = createPiReviewer({ logger: createLogger("debug", (line) => lines.push(line)) }).review({
        systemPrompt: "合成测试", code: "合成差异", signal: AbortSignal.timeout(5000),
        provider: fixture.defaultSelection ? undefined : "deepseek", model: fixture.defaultSelection ? undefined : model,
        thinkingFallback: fixture.fallback,
        budget: fixture.budget ? { baseUrl, api: "openai-completions", initialTokens: 8192, maxTokens: fixture.budget,
          contextWindow: 128_000, ceiling: 32_768, autoAdjust: true } : undefined,
        repositoryContext: fixture.withoutTools ? undefined : repositoryAccess,
      });
      if (fixture.rewriteContinuation) {
        await assert.rejects(pending, { usage: { input: 50, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 53 } });
        assert.deepEqual(requests.map((request) => request.thinking?.type), ["disabled"]);
        return;
      }
      const result = await pending;
      assert.equal(result.text, "合成评审正文");
      assert.equal(requests.length, fixture.withoutTools ? 1 : 2);
      if (fixture.budget) assert.deepEqual(requests.map((r) => r.max_tokens ?? r.max_completion_tokens), [16_384, 16_384]);
      assert.ok(requests.every((request) => request.model === model));
      assert.deepEqual(requests.map((request) => request.thinking?.type), requests.map(() => fixture.thinking));
      if (fixture.thinking === "enabled") {
        assert.ok(requests.every((request) => request.reasoning_effort === "high"));
        assert.equal(requests[1].messages.find((message) => message.role === "assistant")?.reasoning_content, fixture.replay);
      }
      if (fixture.withoutTools) assert.equal(requests[0].tools?.length ?? 0, 0);
      else assert.equal(requests[1].messages.find((message) => message.role === "tool")?.tool_call_id, "fixture_call");
      assert.ok(lines.every((line) => !line.includes(reasoning)), "推理内容只回传给模型，不进入日志");
    });
  }
});

test("真实 Pi 会话的空评审区分上游错误、输出截断和正常结束无正文", async (t) => {
  const agentDir = useFixtureAgentDir(t);
  const baseUrl = "http://127.0.0.1:49219/v1";
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {
    fixture: { baseUrl, api: "openai-completions", apiKey: "fixture-api-key", models: [{
      id: "fixture-model", name: "fixture-model", input: ["text"], reasoning: false,
      contextWindow: 128_000, maxTokens: 8192,
    }] },
  } }));

  for (const fixture of [
    { stop: "error", kind: "reasoning_content_required", status: 400, detail: "reasoning_content must be passed back" },
    { stop: "error", kind: "context_limit", status: 400, detail: "prompt is too long" },
    { stop: "error", kind: "context_limit", status: 400, detail: "input length and max_tokens exceed context limit" },
    { stop: "error", kind: "context_limit", status: 400, detail: "input exceeds the context window" },
    { stop: "error", kind: "sdk_or_provider_error", streamError: "400 fixture-private-stream-error" },
    { stop: "length", kind: "output_truncated" },
    { stop: "stop", kind: "empty_response" },
  ]) {
    await t.test(fixture.kind, async (subtest) => {
      const lines: string[] = [];
      const logger = createLogger("info", (line) => lines.push(line));
      let requests = 0;
      subtest.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        assert.equal(String(input instanceof Request ? input.url : input), `${baseUrl}/chat/completions`);
        requests += 1;
        if (fixture.status) {
          return Response.json({ error: {
            type: "invalid_request_error", message: `${fixture.detail}. fixture-private-error fixture-api-key`,
          } }, { status: fixture.status });
        }
        const data = JSON.stringify(fixture.streamError
          ? { error: { message: fixture.streamError, type: "invalid_request_error" } }
          : { id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-model",
              choices: [{ index: 0, delta: {}, finish_reason: fixture.stop }] });
        return new Response(`data: ${data}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      });
      await assert.rejects(() => createPiReviewer({ logger }).review({
        systemPrompt: "fixture-private-prompt", code: "fixture-private-diff",
        provider: "fixture", model: "fixture-model", repositoryContext: repositoryAccess,
        signal: AbortSignal.timeout(5000),
        diagnosticContext: { projectId: 7, iid: 2, batch: "1/2", attempt: 3 },
      }), { name: "EmptyReviewError", message: "pi 返回了空评审文本" });
      assert.equal(requests, 1, "仅走完整的一轮 Pi SDK 请求，不调用真实 API");
      const diagnostic = lines.find((line) => line.includes("pi 空评审终态"));
      assert.ok(diagnostic, "空评审必须记录末轮诊断");
      assert.ok(diagnostic.includes(`停止原因=${fixture.stop}`), diagnostic);
      assert.ok(diagnostic.includes(`错误类别=${fixture.kind}`), diagnostic);
      assert.match(diagnostic, /项目ID=7 MR编号=2 批次=1\/2 尝试次数=3/);
      if (fixture.status || fixture.streamError) assert.match(diagnostic, /SDK错误码线索=400/);
      else assert.doesNotMatch(diagnostic, /SDK错误码线索=/);
      assert.doesNotMatch(lines.join("\n"), /HTTP状态码=|fixture-(?:private|api-key)|must be passed back|prompt is too long/);
    });
  }
});

test("上游明确报错后保留的半段文字不能成为评审结果", async () => {
  const { session } = fakeSession("残缺的私有片段");
  session.getTerminalDiagnostic = () => ({ stopReason: "error", errorKind: "sdk_or_provider_error" });
  const reviewer = createPiReviewer({ sessionFactory: async () => session });
  await assert.rejects(() => reviewer.review({ systemPrompt: "p", code: "x", signal: AbortSignal.timeout(5000) }), /未完成/);
});

test("createPiReviewer 在信号已中断时不创建会话直接失败", async () => {
  const { session, disposeCount } = fakeSession("x");
  let prompted = false;
  session.prompt = async () => {
    prompted = true;
  };
  const reviewer = createPiReviewer({ sessionFactory: async () => session });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => reviewer.review({ systemPrompt: "P", code: "CODE", signal: controller.signal }));
  assert.equal(disposeCount(), 0);
  assert.equal(prompted, false);
});

test("createPiReviewer 在 debug 级别记录会话生命周期", async () => {
  const lines: string[] = [];
  const logger = createLogger("debug", (line) => lines.push(line));
  const { session } = fakeSession("  评审结论  ");
  const reviewer = createPiReviewer({ sessionFactory: async () => session, logger });
  await reviewer.review({ systemPrompt: "P", code: "CODE", context: "CTX", signal: AbortSignal.timeout(5000) });
  const text = lines.join("\n");
  assert.match(text, /创建 pi 会话/);
  assert.match(text, /会话已释放/);
  assert.match(text, /系统提示字数=1/);
  assert.match(text, /用户消息字数=\d+/);
  assert.doesNotMatch(text, /CODE/, "用户消息正文不应写入日志");
});

test("仓库工具事件 buildRepositorySessionOptions 把 observer 交给真实 customTools 而不扩散到 SDK 参数", async () => {
  const cwd = createIsolatedWorkspace();
  const agentDir = createIsolatedWorkspace();
  const events: RepositoryToolCallEvent[] = [];
  const onRepositoryToolCall = (event: RepositoryToolCallEvent): void => { events.push(event); };
  try {
    const options = buildRepositorySessionOptions({
      systemPrompt: "trusted-system-prompt", cwd, agentDir,
      repositoryContext: repositoryAccess, signal: new AbortController().signal,
      onRepositoryToolCall, settings: {},
    });
    assert.equal("onRepositoryToolCall" in options, false, "observer 不是 SDK 的额外选项");
    assert.equal(Object.values(options).includes(onRepositoryToolCall), false);
    assert.deepEqual(options.tools, ["repo_list", "repo_read", "repo_search"]);
    assert.deepEqual(options.excludeTools, ["mcp__*"]);
    assert.equal(options.resourceLoader!.getSystemPrompt(), "trusted-system-prompt");
    assert.deepEqual(options.resourceLoader!.getAppendSystemPrompt(), []);
    assert.equal(events.length, 0, "组装会话本身不是工具调用");
    const tool = options.customTools!.find(item => item.name === "repo_search")!;
    const context = {} as Parameters<typeof tool.execute>[4];
    const result = await tool.execute("offline-search", { query: "private-query" }, undefined, undefined, context);
    const content = result.content[0];
    if (content.type !== "text") assert.fail("仓库工具必须返回模型文本");
    assert.equal(events.length, 1);
    assert.deepEqual(Object.keys(events[0]).sort(), ["durationMs", "outcome", "outputCharacters", "tool", "truncated"]);
    assert.deepEqual({ ...events[0], durationMs: 0 }, {
      tool: "repo_search", outcome: "success", durationMs: 0,
      outputCharacters: content.text.length, truncated: false,
    });
    assert.ok(Number.isFinite(events[0].durationMs) && events[0].durationMs >= 0);
    assert.doesNotMatch(JSON.stringify(events), /private-query|onRepositoryToolCall/);
    assert.equal(options.resourceLoader!.getSystemPrompt(), "trusted-system-prompt");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("仓库工具事件 createPiReviewer 经离线 sessionFactory 和真实 customTools 透传三工具事件", async () => {
  const agentDir = createIsolatedWorkspace();
  let cwd: string | undefined;
  const events: RepositoryToolCallEvent[] = [];
  const outputCharacters: number[] = [];
  const onRepositoryToolCall = (event: RepositoryToolCallEvent): void => { events.push(event); };
  const controller = new AbortController();
  const { session, disposeCount } = fakeSession("离线评审结论");
  let promptText: string | undefined;
  let sdkOptions: ReturnType<typeof buildRepositorySessionOptions> | undefined;
  try {
    const reviewer = createPiReviewer({ sessionFactory: async options => {
      cwd = options.cwd;
      assert.equal(options.repositoryContext, repositoryAccess);
      assert.equal(options.signal, controller.signal);
      assert.equal(options.onRepositoryToolCall, onRepositoryToolCall, "reviewer 必须传递同一个 observer");
      // 只替换模型/SDK 会话；仓库工具仍使用生产构造器，避免工厂替身直接调用回调造成伪通过。
      const built = buildRepositorySessionOptions({ ...options, agentDir, repositoryContext: repositoryAccess, settings: {} });
      sdkOptions = built;
      assert.equal("onRepositoryToolCall" in built, false);
      assert.equal(Object.values(built).includes(onRepositoryToolCall), false);
      assert.deepEqual(built.tools, ["repo_list", "repo_read", "repo_search"]);
      assert.deepEqual(built.excludeTools, ["mcp__*"]);
      session.prompt = async text => {
        promptText = text;
        for (const entry of [
          { name: "repo_list", args: { prefix: "private-prefix" } },
          { name: "repo_read", args: { path: "private-path.ts" } },
          { name: "repo_search", args: { query: "private-query" } },
        ]) {
          const tool = built.customTools!.find(item => item.name === entry.name)!;
          const context = {} as Parameters<typeof tool.execute>[4];
          const result = await tool.execute("offline-tool-call", entry.args, undefined, undefined, context);
          const content = result.content[0];
          if (content.type !== "text") assert.fail("仓库工具必须返回模型文本");
          outputCharacters.push(content.text.length);
        }
      };
      return session;
    } });
    const result = await reviewer.review({
      systemPrompt: "trusted-system-prompt", code: "private-diff", context: "trusted-context",
      signal: controller.signal, repositoryContext: repositoryAccess, onRepositoryToolCall,
    });
    assert.deepEqual(result, {
      text: "离线评审结论",
      provider: "test-provider",
      model: "test-model",
      baseUrl: "https://test-provider.example/v1",
      api: "openai-responses",
    });
    assert.equal(disposeCount(), 1);
    assert.equal(promptText, buildUserMessage("private-diff", "trusted-context"));
    assert.equal(sdkOptions!.resourceLoader!.getSystemPrompt(), "trusted-system-prompt");
    assert.deepEqual(events.map(event => ({ ...event, durationMs: 0 })), [
      { tool: "repo_list", outcome: "success", durationMs: 0, outputCharacters: outputCharacters[0], truncated: false },
      { tool: "repo_read", outcome: "success", durationMs: 0, outputCharacters: outputCharacters[1], truncated: false },
      { tool: "repo_search", outcome: "success", durationMs: 0, outputCharacters: outputCharacters[2], truncated: false },
    ]);
    assert.doesNotMatch(JSON.stringify(events), /private-|fixture|a\.ts/);
    assert.doesNotMatch(promptText!, /onRepositoryToolCall|durationMs|outputCharacters/);
  } finally {
    if (cwd) rmSync(cwd, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

// ============ usage 透传 ============

test("createPiReviewer 透传会话实际 usage，并在缺失时不伪造零值", async () => {
  const usage = { input: 1200, output: 300, cacheRead: 500, cacheWrite: 0, totalTokens: 2000 };
  const withUsage = fakeSession("评审正文");
  withUsage.session.getUsage = () => usage;
  const reviewerWith = createPiReviewer({ sessionFactory: async () => withUsage.session });
  const resultWith = await reviewerWith.review({ systemPrompt: "P", code: "CODE", signal: AbortSignal.timeout(5000) });
  assert.deepEqual(resultWith.usage, usage, "有 usage 时必须原样带回");

  const withoutUsage = fakeSession("评审正文");
  const reviewerWithout = createPiReviewer({ sessionFactory: async () => withoutUsage.session });
  const resultWithout = await reviewerWithout.review({ systemPrompt: "P", code: "CODE", signal: AbortSignal.timeout(5000) });
  assert.equal(resultWithout.usage, undefined, "未提供 usage 时应保持 undefined，不能补 0");
});

test("Pi 自动压缩的模型用量只计一次，缺失时整个会话用量保持未知", async (t) => {
  const agentDir = useFixtureAgentDir(t);
  const baseUrl = "https://compaction.example.test/v1";
  const model = "fixture-model";
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {
    fixture: { baseUrl, api: "openai-completions", apiKey: "fixture-api-key", models: [{
      id: model, name: model, input: ["text"], reasoning: false, contextWindow: 16_000, maxTokens: 1024,
    }] },
  } }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 1 },
  }));
  const reviewer = createPiReviewer();

  for (const scenario of ["known", "missing", "failed"] as const) {
    await t.test(scenario, async (subtest) => {
      let requests = 0;
      subtest.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        assert.equal(String(input instanceof Request ? input.url : input), `${baseUrl}/chat/completions`);
        requests += 1;
        assert.ok(requests <= 2);
        const compaction = requests === 2;
        const content = compaction ? "合成压缩摘要" : "合成评审正文";
        const usage = compaction
          ? (scenario === "missing" ? undefined : { prompt_tokens: 1000, completion_tokens: 64, prompt_tokens_details: { cached_tokens: 100 } })
          : { prompt_tokens: 15_200, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 200 } };
        const finishReason = compaction && scenario === "failed" ? "length" : "stop";
        const frame = JSON.stringify({ id: `fixture-${requests}`, object: "chat.completion.chunk", created: 1, model, usage,
          choices: [{ index: 0, delta: { content }, finish_reason: finishReason }] });
        return new Response(`data: ${frame}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      });
      const result = await reviewer.review({ provider: "fixture", model,
        systemPrompt: "合成提示", code: "合成差异", signal: AbortSignal.timeout(5000) });
      assert.equal(requests, 2);
      assert.equal(result.text, "合成评审正文");
      assert.deepEqual(result.usage, scenario === "known" ? { input: 15_900, output: 104, cacheRead: 300, cacheWrite: 0, totalTokens: 16_304 } : undefined);
    });
  }
});
