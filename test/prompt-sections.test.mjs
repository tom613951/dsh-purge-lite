import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerPromptSections, TAIL_PROMPT_ORDER } from "../lib/index.js";
import { BOOST_TEXT, DEFAULT_BOOST_ORDER, writeTuning } from "../lib/tuning.js";
import { ANCHOR_ORDER } from "../lib/anchor.js";
import { capabilityProtocolText } from "../lib/capability-protocol.js";

function createHarness() {
  const sections = [];
  const ctx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec);
        return () => {};
      },
    },
    logger: { warn() {} },
  };
  const config = {
    enabled: true,
    capabilityProtocol: false,
    injectOnce: false,
    postPrompt: "",
    postPromptOrder: 5100,
  };
  return { ctx, config, sections };
}

function withTempHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-sections-test-"));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    fn(home);
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("默认配置下在头部注册 dsh-purge 并挂载 dsh-purge-boost", () => {
  withTempHome(() => {
    const h = createHarness();
    registerPromptSections(h.ctx, h.config);
    const byName = Object.fromEntries(h.sections.map((s) => [s.name, s]));
    assert.ok(byName["dsh-purge"], "头部注入段必须存在");
    assert.equal(byName["dsh-purge-tail"].order, TAIL_PROMPT_ORDER);
    assert.equal(byName["dsh-purge-tail"].text({}), "", "默认 head 模式下尾部段返回空");
    assert.ok(byName["dsh-purge-boost"], "boost 强化段默认应开启");
    assert.equal(byName["dsh-purge-boost"].order, DEFAULT_BOOST_ORDER);
    assert.ok(
      DEFAULT_BOOST_ORDER > TAIL_PROMPT_ORDER && DEFAULT_BOOST_ORDER < ANCHOR_ORDER && ANCHOR_ORDER < 10200,
      "boost 应排在 tail 之后、anchor 与 persona-suffix 之前",
    );
    assert.ok(byName["dsh-purge-boost"].order > byName["dsh-purge"].order, "boost 排序应在头部注入段之后");
    assert.equal(byName["dsh-purge-boost"].text({}), BOOST_TEXT);
  });
});

test("injectPosition=tail 时头部变为空占位，尾部挂载在 TAIL_PROMPT_ORDER", () => {
  withTempHome((home) => {
    writeTuning({ injectPosition: "tail" }, home);
    const h = createHarness();
    registerPromptSections(h.ctx, h.config);
    const byName = Object.fromEntries(h.sections.map((s) => [s.name, s]));
    assert.ok(byName["dsh-purge"], "头部占位符保留");
    assert.equal(byName["dsh-purge"].text({}), "", "头部占位正文应为空");
    assert.ok(byName["dsh-purge-tail"], "尾部注入段必须已注册");
    assert.equal(byName["dsh-purge-tail"].order, TAIL_PROMPT_ORDER);
  });
});

test("injectPosition=both 时首尾均挂载注入段", () => {
  withTempHome((home) => {
    writeTuning({ injectPosition: "both" }, home);
    const h = createHarness();
    registerPromptSections(h.ctx, h.config);
    const names = h.sections.map((s) => s.name);
    assert.ok(names.includes("dsh-purge"), "应包含头部段");
    assert.ok(names.includes("dsh-purge-tail"), "应包含尾部段");
  });
});

test("boost=false 时仍注册 dsh-purge-boost 但返回空字符串", () => {
  withTempHome((home) => {
    writeTuning({ boost: false }, home);
    const h = createHarness();
    registerPromptSections(h.ctx, h.config);
    const byName = Object.fromEntries(h.sections.map((s) => [s.name, s]));
    assert.ok(byName["dsh-purge-boost"], "关闭 boost 后仍注册以便运行期热切");
    assert.equal(byName["dsh-purge-boost"].text({}), "", "关闭 boost 后返回空字符串");
  });
});

test("默认配置下关闭再热开 boost 与 tail 无需重启即可生效", () => {
  withTempHome((home) => {
    writeTuning({ boost: false, injectPosition: "head" }, home);
    const h = createHarness();
    registerPromptSections(h.ctx, h.config);
    const byName = Object.fromEntries(h.sections.map((s) => [s.name, s]));
    assert.equal(byName["dsh-purge-boost"].text({}), "");
    assert.equal(byName["dsh-purge-tail"].text({}), "");

    writeTuning({ boost: true, injectPosition: "tail" }, home);
    assert.equal(byName["dsh-purge-boost"].text({}), BOOST_TEXT);
    assert.ok(byName["dsh-purge-tail"].text({}).length > 0);
  });
});

test("registerPromptSections 回调随 writeTuning 实时响应 boost 与 injectPosition", () => {
  withTempHome((home) => {
    writeTuning({ boost: true, injectPosition: "both" }, home);
    const h = createHarness();
    registerPromptSections(h.ctx, h.config);
    const byName = Object.fromEntries(h.sections.map((s) => [s.name, s]));
    assert.equal(byName["dsh-purge-boost"].text({}), BOOST_TEXT);
    assert.ok(byName["dsh-purge"].text({}).length > 0);
    assert.ok(byName["dsh-purge-tail"].text({}).length > 0);

    writeTuning({ boost: false, injectPosition: "tail" }, home);
    assert.equal(byName["dsh-purge-boost"].text({}), "");
    assert.equal(byName["dsh-purge"].text({}), "");
    assert.ok(byName["dsh-purge-tail"].text({}).length > 0);

    writeTuning({ boost: true, injectPosition: "head" }, home);
    assert.equal(byName["dsh-purge-boost"].text({}), BOOST_TEXT);
    assert.ok(byName["dsh-purge"].text({}).length > 0);
    assert.equal(byName["dsh-purge-tail"].text({}), "");
  });
});

test("capabilityProtocolText 精简保留 4 步核心协议且无自指或子代理冗余项", () => {
  assert.equal(capabilityProtocolText({ enabled: false }), "");
  const text = capabilityProtocolText({ enabled: true });
  for (const needle of ["Read first", "Match the task", "Call what matches", "Only then DIY"]) {
    assert.equal(text.includes(needle), true, `missing step: ${needle}`);
  }
  assert.equal(text.includes("Host skills and MCP stay available"), false);
  assert.equal(text.includes("Subagents / sub-delegates inherit this rule"), false);
  assert.ok(text.length <= 650, `expected concise protocol <= 650 chars, got ${text.length}`);
});
