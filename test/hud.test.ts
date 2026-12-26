import assert from "node:assert/strict";
import { describe, it } from "node:test";
import vm from "node:vm";
import { hudCspHeader, renderHudHtml, renderHudUnauthorizedHtml } from "../hud.ts";

describe("hud.ts (/bottle/hud Pocket HUD)", () => {
	it("renders CSP-matching script nonce, valid inline V8 script, Radio/Chat controls, and plugin slots", () => {
		const nonce = "testNonceBase64==";
		const csp = hudCspHeader(nonce, "https://roam.example.test");
		assert.ok(csp.includes(`script-src 'nonce-${nonce}'`));
		assert.ok(csp.includes("connect-src 'self' wss://roam.example.test"));

		const html = renderHudHtml({ nonce });
		const match = html.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/);
		assert.ok(match, "inline script with nonce rendered");
		assert.equal(match[1], nonce);

		// Compile inline script with V8 to catch any syntax regression offline
		assert.doesNotThrow(() => new vm.Script(match[2]!, { filename: "hud-inline.js" }));

		for (const expected of [
			'id="btnViewRadio"',
			'id="btnViewChat"',
			'id="btnClaimLease"',
			'id="btnRadioPtt"',
			'data-plugin-slot="bottle.buddy"',
			'data-plugin-slot="bottle.vibe"',
		]) {
			assert.ok(html.includes(expected), `HUD HTML includes ${expected}`);
		}

		const unauth = renderHudUnauthorizedHtml(nonce);
		assert.ok(unauth.includes('action="/bottle/hud"'));
	});
});
