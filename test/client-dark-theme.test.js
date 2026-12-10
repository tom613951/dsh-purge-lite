import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const client = readFileSync(join(root, "client.js"), "utf8");

function rule(selector) {
	const at = client.indexOf(selector);
	if (at < 0) return "";
	const brace = client.indexOf("{", at);
	const end = client.indexOf("}", brace);
	return brace < 0 || end < 0 ? "" : client.slice(brace + 1, end);
}

test("#196 暗色宿主主按钮不再使用近白色品牌底", () => {
	// 宿主暗色下 --dsw-alias-brand-primary = #f9fafb，直接拿它作底会白底白字。
	for (const selector of [
		'body[data-ds-dark-theme] .dshp-btn-primary',
		'.dshp-root[data-theme="dusk"] .dshp-btn-primary',
		'.dshp-dock[data-theme="dusk"] .dshp-btn-primary',
		'.dshp-restart-mask[data-theme="dusk"] .dshp-btn-primary',
	]) {
		const body = rule(selector);
		assert.match(body, /background:#3d8f68!important/, selector);
		assert.match(body, /color:#fff!important/, selector);
	}
});

test("#196 暗色主按钮悬停仍有可读底色", () => {
	const body = rule('body[data-ds-dark-theme] .dshp-btn-primary:hover:not(:disabled)');
	assert.match(body, /background:#347a59!important/);
});
