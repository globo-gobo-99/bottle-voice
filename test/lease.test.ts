import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_LEASE_TTL_MS, detectDeviceLabel, type LeaseBusEvent, LeaseManager } from "../lease.ts";

describe("LeaseManager (Explicit Single-Speaker Audio Lease)", () => {
	it("claims explicitly, enforces 90s TTL expiry, and refreshes only for the active lease holder", () => {
		const mgr = new LeaseManager();
		const t0 = 1_000_000;

		assert.equal(mgr.getLease(t0), null);

		const claimed = mgr.claim({ clientId: "hud-iphone", device: "iPhone", surface: "hud" }, t0);
		assert.equal(claimed.clientId, "hud-iphone");
		assert.equal(claimed.device, "iPhone");
		assert.equal(claimed.surface, "hud");
		assert.equal(claimed.claimedAt, t0);
		assert.equal(claimed.expiresAt, t0 + DEFAULT_LEASE_TTL_MS);

		// Heartbeat at +60s extends TTL by 90s
		const refreshed = mgr.heartbeat("hud-iphone", t0 + 60_000);
		assert.ok(refreshed);
		assert.equal(refreshed.claimedAt, t0);
		assert.equal(refreshed.expiresAt, t0 + 60_000 + DEFAULT_LEASE_TTL_MS);

		// Past new expiresAt -> lease expires cleanly to null
		const expired = mgr.getLease(t0 + 60_000 + DEFAULT_LEASE_TTL_MS + 1);
		assert.equal(expired, null);
	});

	it("preserves lease across page reload via grace() + immediate heartbeat()", () => {
		const mgr = new LeaseManager();
		const t0 = 5_000_000;
		mgr.claim({ clientId: "hud-ipad", device: "iPad", surface: "hud" }, t0);

		// pagehide during reload shortens TTL to 15s grace instead of wiping lease
		const graced = mgr.grace("hud-ipad", 15_000, t0 + 2_000);
		assert.equal(graced?.clientId, "hud-ipad");
		assert.equal(graced?.expiresAt, t0 + 17_000);

		// Reloaded page boots 300ms later and heartbeats back to full 90s TTL
		const restored = mgr.heartbeat("hud-ipad", t0 + 2_300);
		assert.equal(restored?.clientId, "hud-ipad");
		assert.equal(restored?.expiresAt, t0 + 2_300 + DEFAULT_LEASE_TTL_MS);
	});

	it("never passively steals an active or unclaimed lease via heartbeat or wrong-client release", () => {
		const mgr = new LeaseManager();
		const t0 = 2_000_000;

		// Heartbeat when unclaimed NEVER claims the lease
		assert.equal(mgr.heartbeat("roam-ipad", t0), null);
		assert.equal(mgr.getLease(t0), null);

		// iPhone explicitly claims lease
		mgr.claim({ clientId: "hud-iphone", device: "iPhone", surface: "hud" }, t0);

		// iPad passive heartbeat or pagehide release NEVER steals or drops iPhone's lease
		const afterIpadHeartbeat = mgr.heartbeat("roam-ipad", t0 + 5_000);
		assert.equal(afterIpadHeartbeat?.clientId, "hud-iphone");
		assert.equal(mgr.release("roam-ipad", t0 + 6_000), false);
		assert.equal(mgr.getLease(t0 + 6_000)?.clientId, "hud-iphone");

		// Explicit claim from iPad DOES transfer the lease cleanly
		const stolenExplicitly = mgr.claim({ clientId: "roam-ipad", device: "iPad", surface: "roam" }, t0 + 10_000);
		assert.equal(stolenExplicitly.clientId, "roam-ipad");
		assert.equal(stolenExplicitly.device, "iPad");

		// Owner release clears lease
		assert.equal(mgr.release("roam-ipad", t0 + 12_000), true);
		assert.equal(mgr.getLease(t0 + 12_000), null);
	});

	it("routes remote 🔊 clicks on iPad straight to iPhone when iPhone holds the active lease", () => {
		const mgr = new LeaseManager();
		const events: LeaseBusEvent[] = [];
		mgr.subscribe((ev) => events.push(ev));

		const t0 = 3_000_000;
		mgr.claim({ clientId: "hud-iphone", device: "iPhone", surface: "hud" }, t0);

		const routed = mgr.routePlay(
			{
				id: "c1",
				key: "ans-42",
				token: "a".repeat(48),
				streamUrl: "/bottle/voice/clip?tok=" + "a".repeat(48),
				cuesUrl: "/bottle/voice/cues?tok=" + "a".repeat(48),
				mimeType: "audio/mpeg",
				captionText: "Hello AirPods!",
				speaker: "default",
				speakerLabel: "Assistant",
				breakIn: true,
			},
			{
				originClientId: "roam-ipad",
				routeToLease: true,
			},
			t0 + 1_000,
		);

		assert.equal(routed.targetClientId, "hud-iphone");
		assert.equal(routed.routedRemote, true);
		assert.equal(routed.routedToDevice, "iPhone");
		assert.equal(events[events.length - 1]?.type, "play");
	});

	it("broadcasts universal barge-in interrupt from any device", () => {
		const mgr = new LeaseManager();
		const events: LeaseBusEvent[] = [];
		mgr.subscribe((ev) => events.push(ev));

		mgr.claim({ clientId: "hud-iphone", device: "iPhone", surface: "hud" }, 10_000);
		const ev = mgr.interrupt({ originClientId: "roam-ipad", reason: "barge-in" }, 12_000);

		assert.equal(ev.type, "interrupt");
		assert.equal(ev.originClientId, "roam-ipad");
		assert.equal(ev.reason, "barge-in");
		assert.equal(events[events.length - 1]?.type, "interrupt");
	});

	it("detects iPhone, iPad (including desktop-class iPadOS Safari), and desktop user agents", () => {
		assert.equal(
			detectDeviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15", 5),
			"iPhone",
		);
		assert.equal(
			detectDeviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", 5),
			"iPad",
		);
		assert.equal(
			detectDeviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", 0),
			"Mac",
		);
	});
});
