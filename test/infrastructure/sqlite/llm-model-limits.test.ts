import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LlmProviderInput } from "../../../src/domain/llm-provider.ts";
import { buildModelsJson } from "../../../src/infrastructure/pi/models-json.ts";
import { openDatabase } from "../../../src/infrastructure/sqlite/database.ts";
import { createLlmProviderRepository } from "../../../src/infrastructure/sqlite/llm-provider-repo.ts";

const model = "same-id";
const small = { contextWindow: 24_000, reviewMaxTokens: 4_000, maxOutputTokens: 8_000 };
const large = { contextWindow: 90_000, reviewMaxTokens: 16_000, maxOutputTokens: 32_000 };

function input(name: string, modelLimits?: LlmProviderInput["modelLimits"]): LlmProviderInput {
  return { name, label: name, baseUrl: `https://${name}.example.test/v1`, kind: "custom", api: "openai-completions",
    models: [model], isDefault: false, modelLimits };
}

test("同名模型按厂商独立保存，生成各自的 Pi 输出预算", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const repo = createLlmProviderRepository(db);
  const a = repo.create(input("small", { [model]: small }));
  const b = repo.create(input("large", { [model]: large }));
  const generated = buildModelsJson([a, b]);
  assert.equal(generated?.providers.small.models[0].maxTokens, 4_000);
  assert.equal(generated?.providers.large.models[0].maxTokens, 16_000);
  assert.equal(generated?.providers.large.models[0].contextWindow, 90_000);
  assert.deepEqual(repo.list().find((p) => p.name === "small")?.modelLimits, { [model]: small });
});

test("新增未知模型须配置预算，且不能超过模型能力或上下文", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const repo = createLlmProviderRepository(db);
  assert.throws(() => repo.create(input("missing")), /same-id.*配置/);
  for (const limits of [
    { ...small, reviewMaxTokens: small.maxOutputTokens + 1 },
    { contextWindow: 2_000, reviewMaxTokens: 3_000 },
    { ...small, reviewMaxTokens: 1.5 },
  ]) {
    assert.throws(() => repo.create(input("invalid", { [model]: limits })), /same-id/);
  }
  assert.throws(() => repo.create(input("invalid", { [model]: small, sibling: large })), /sibling/);
  assert.equal(repo.list().length, 0);
});

test("自动调额按模型独立存取，拒绝无效开关和越界的重试上限", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const repo = createLlmProviderRepository(db);
  const profile = { ...small, autoAdjust: true, autoMaxTokens: 7000 };
  const created = repo.create(input("managed", { [model]: profile }));
  assert.deepEqual(repo.update(created.id, input("managed")).modelLimits[model], profile);
  for (const invalid of [{ autoAdjust: 1 }, { autoMaxTokens: null }, { autoMaxTokens: 3999 },
    { autoMaxTokens: 8001 }, { autoMaxTokens: 7000.5 }, { maxOutputTokens: undefined, autoMaxTokens: 24_001 }]) {
    assert.throws(() => repo.update(created.id, input("managed", { [model]: { ...small, ...invalid } })), /same-id/);
  }
  assert.deepEqual(repo.get(created.id)?.modelLimits[model], profile);
});

test("旧客户端更新时只保留仍在模型清单里的额度", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const repo = createLlmProviderRepository(db);
  const created = repo.create({ ...input("custom", { [model]: small, other: large }), models: [model, "other"] });
  const updated = repo.update(created.id, input("custom"));
  assert.deepEqual(updated.modelLimits, { [model]: small });
  assert.throws(() => repo.update(created.id, { ...input("custom"), models: [model, "unknown"] }), /unknown.*配置/);
  assert.deepEqual(repo.get(created.id)?.models, [model]);
});

test("旧数据库一次性回填历史额度，重启不覆盖已修改的预算", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cr-pilot-legacy-limits-"));
  const path = join(dir, "legacy.db");
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(`CREATE TABLE llm_providers (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, label TEXT NOT NULL, kind TEXT NOT NULL,
      base_url TEXT NOT NULL, api_key TEXT, api TEXT NOT NULL, models TEXT NOT NULL, default_model TEXT,
      is_default INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`);
    legacy.prepare("INSERT INTO llm_providers VALUES (1, ?, ?, ?, ?, NULL, ?, ?, ?, 1, 0, 0)")
      .run("legacy", "legacy", "custom", "https://legacy.example.test/v1", "openai-completions", JSON.stringify([model]), model);
  } finally { legacy.close(); }
  const migrated = openDatabase(path);
  try {
    const repo = createLlmProviderRepository(migrated);
    assert.deepEqual(repo.get(1)?.modelLimits, { [model]: { contextWindow: 128_000, reviewMaxTokens: 8192 } });
    repo.update(1, input("legacy", { [model]: large }));
  } finally { migrated.close(); }
  const reopened = openDatabase(path);
  try {
    assert.deepEqual(createLlmProviderRepository(reopened).get(1)?.modelLimits, { [model]: large });
  } finally { reopened.close(); }
});

test("回退期间新增的厂商与模型在再次升级时获得历史额度", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cr-pilot-reupgrade-limits-"));
  const path = join(dir, "rollback.db");
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const upgraded = openDatabase(path);
  const provider = createLlmProviderRepository(upgraded).create(input("edited", { [model]: large }));
  upgraded.close();

  const oldWriter = new DatabaseSync(path);
  const addedModel = "legacy\0extra";
  try {
    oldWriter.prepare("UPDATE llm_providers SET models = ? WHERE id = ?")
      .run(JSON.stringify([model, addedModel]), provider.id);
    oldWriter.prepare(`INSERT INTO llm_providers
      (name, label, kind, base_url, api, models, default_model, is_default, created_at, updated_at)
      VALUES ('after-rollback', 'Fixture', 'custom', 'https://rollback.example.test/v1', 'openai-completions', ?, ?, 0, 1, 1)`)
      .run(JSON.stringify([model]), model);
  } finally { oldWriter.close(); }

  const reopened = openDatabase(path);
  try {
    const repo = createLlmProviderRepository(reopened);
    const legacyLimits = { contextWindow: 128_000, reviewMaxTokens: 8192 };
    assert.deepEqual(repo.get(provider.id)?.modelLimits, { [model]: large, [addedModel]: legacyLimits });
    assert.deepEqual(repo.findByName("after-rollback")?.modelLimits, { [model]: legacyLimits });
  } finally { reopened.close(); }
});

test("回退时改用 Responses 的低预算模型在再次升级时恢复，保留有效额度", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cr-pilot-rollback-protocol-"));
  const path = join(dir, "rollback.db");
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const tiny = { contextWindow: 128_000, reviewMaxTokens: 8 };
  const valid = { ...large, autoAdjust: true, autoMaxTokens: 24_000 };
  const upgraded = openDatabase(path);
  try {
    const repo = createLlmProviderRepository(upgraded);
    repo.create({ ...input("changed", { [model]: tiny, other: valid }), models: [model, "other"] });
    repo.create(input("unchanged", { [model]: tiny }));
  } finally { upgraded.close(); }

  const oldWriter = new DatabaseSync(path);
  try {
    oldWriter.prepare("UPDATE llm_providers SET api = ? WHERE name = ?").run("openai-responses", "changed");
  } finally { oldWriter.close(); }

  const reopened = openDatabase(path);
  try {
    const [changed, unchanged] = createLlmProviderRepository(reopened).list();
    assert.equal(changed.api, "openai-responses");
    assert.deepEqual(changed.modelLimits, {
      [model]: { contextWindow: 128_000, reviewMaxTokens: 8192 },
      other: valid,
    });
    assert.deepEqual(unchanged.modelLimits, { [model]: tiny });
  } finally { reopened.close(); }
});

test("旧客户端省略额度时保留另一连接保存的预算", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cr-pilot-concurrent-limits-"));
  const path = join(dir, "concurrent.db");
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const db = openDatabase(path);
  const editorDb = new DatabaseSync(path);
  try {
    editorDb.exec("PRAGMA busy_timeout = 0");
    const repo = createLlmProviderRepository(db);
    const editor = createLlmProviderRepository(editorDb);
    const provider = repo.create(input("concurrent", { [model]: small }));
    const edited = { ...input("concurrent", { [model]: large }), label: "Updated label" };
    let retry = false;
    const updated = repo.update(provider.id, {
      ...input("concurrent"),
      get label() {
        // 在旧请求组装写入字段时，让另一连接尝试保存新额度。
        try {
          editor.update(provider.id, edited);
        } catch (error) {
          assert.ok(error instanceof Error && "errcode" in error && error.errcode === 5, "SQLite busy");
          retry = true;
        }
        return edited.label;
      },
    });
    assert.equal(updated.label, edited.label);
    assert.deepEqual(updated.modelLimits, { [model]: retry ? small : large });
    if (retry) editor.update(provider.id, edited);
    assert.deepEqual(repo.get(provider.id)?.modelLimits, { [model]: large });
  } finally {
    editorDb.close();
    db.close();
  }
});
