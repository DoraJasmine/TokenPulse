import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanPromptSnippet,
  deriveSessionDisplayTitle,
  isMeaningfulSessionTitle,
  partitionSessionContext,
} from "./sessionContext.ts";

test("splits known harness XML blocks while keeping user prompt visible", () => {
  const raw = [
    "<kettu-guide>",
    "Internal guide text",
    "</kettu-guide>",
    "<kettu-memory>",
    "Project memory: none",
    "</kettu-memory>",
    "请帮我检查这个 PR 的边界条件",
  ].join("\n");

  const result = partitionSessionContext(raw);
  assert.equal(result.contextBlocks.length, 2);
  assert.equal(result.contextBlocks[0]?.label, "guide");
  assert.equal(result.contextBlocks[1]?.label, "memory");
  assert.equal(result.visibleText, "请帮我检查这个 PR 的边界条件");
});

test("keeps XML literal inside fenced code blocks", () => {
  const raw = [
    "示例代码：",
    "```xml",
    "<kettu-guide>not a context block</kettu-guide>",
    "```",
  ].join("\n");

  const result = partitionSessionContext(raw);
  assert.equal(result.contextBlocks.length, 0);
  assert.ok(result.visibleText.includes("<kettu-guide>not a context block</kettu-guide>"));
});

test("keeps unclosed tags literal instead of swallowing prompt", () => {
  const raw = "<kettu-guide>\nUnclosed text\nUser question here";
  const result = partitionSessionContext(raw);
  assert.equal(result.contextBlocks.length, 0);
  assert.equal(result.visibleText, raw);
});

test("handles single-line context tag with trailing user prompt", () => {
  const raw = "<ADDITIONAL_METADATA>time: 12:00</ADDITIONAL_METADATA>帮我改下按钮样式";
  const result = partitionSessionContext(raw);
  assert.equal(result.contextBlocks.length, 1);
  assert.equal(result.contextBlocks[0]?.label, "metadata");
  assert.equal(result.visibleText, "帮我改下按钮样式");
});

test("folds earlier_conversation handoff blocks out of visible text and summaries", () => {
  const raw = [
    "<earlier_conversation>",
    "You are taking over this Kettu session from Google Antigravity.",
    "[Turn 1, the user] old prompt",
    "</earlier_conversation>",
    "继续帮我排查大纲吸顶问题",
  ].join("\n");

  const result = partitionSessionContext(raw);
  assert.equal(result.contextBlocks.length, 1);
  assert.equal(result.contextBlocks[0]?.tag, "earlier_conversation");
  assert.equal(result.contextBlocks[0]?.label, "handoff");
  assert.equal(result.visibleText, "继续帮我排查大纲吸顶问题");
  assert.equal(cleanPromptSnippet(raw, 40), "继续帮我排查大纲吸顶问题");
});

test("derives semantic title instead of raw UUID", () => {
  const uuid = "01a2978f-cc20-7393-b60a-7087fe463607";
  assert.equal(isMeaningfulSessionTitle(uuid, uuid), false);
  assert.equal(isMeaningfulSessionTitle("重构额度页", uuid), true);
  assert.equal(
    deriveSessionDisplayTitle(uuid, uuid, "#01a2978", [
      { role: "user", text: "<kettu-guide>rules</kettu-guide>\n你先讲一下本文的大纲" },
    ]),
    "你先讲一下本文的大纲",
  );
  assert.equal(
    cleanPromptSnippet("<kettu-guide>rules</kettu-guide>\n```ts\nconst x = 1;\n```"),
    "",
  );
});

test("unwraps USER_REQUEST wrapper tags while keeping prompt text and fenced examples intact", () => {
  const wrapped = [
    "<ADDITIONAL_METADATA>time: 15:15</ADDITIONAL_METADATA>",
    "<USER_REQUEST>",
    "帮我调研一下鸿蒙渲染方案",
    "</USER_REQUEST>",
  ].join("\n");
  const res = partitionSessionContext(wrapped);
  assert.equal(res.contextBlocks.length, 1);
  assert.equal(res.visibleText, "帮我调研一下鸿蒙渲染方案");

  const fenced = "```xml\n<USER_REQUEST>\nkeep literal\n</USER_REQUEST>\n```";
  assert.equal(partitionSessionContext(fenced).visibleText, fenced);
});
