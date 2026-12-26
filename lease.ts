// Explicit Single-Speaker Audio Lease manager & universal barge-in / remote-play routing bus.
// Hard Rule: Zero passive auto-stealing on window focus/blur/visibilitychange — only explicit
// gesture claims (`claim(...)`) acquire or move the lease.

export const DEFAULT_LEASE_TTL_MS = 90_000;

export type LeaseSurface = "roam" | "hud";

export type AudioLease = {
	readonly clientId: string;
	readonly device: string;
	readonly surface: LeaseSurface;
	readonly claimedAt: number;
	readonly expiresAt: number;
};

export type RoutedClipPayload = {
	readonly id: string;
	readonly key: string;
	readonly token: string;
	readonly streamUrl: string;
	readonly cuesUrl: string;
	readonly mimeType: string;
	readonly captionText: string;
	readonly speaker: string;
	readonly speakerLabel: string;
	readonly pack?: string;
	readonly breakIn: boolean;
	readonly targetClientId: string | null;
	readonly originClientId?: string;
	readonly session?: string;
	readonly createdAt: number;
};

export type LeaseBusEvent =
	| {
			readonly seq: number;
			readonly type: "lease";
			readonly lease: AudioLease | null;
			readonly ts: number;
	  }
	| {
			readonly seq: number;
			readonly type: "play";
			readonly clip: RoutedClipPayload;
			readonly routedRemote: boolean;
			readonly routedToDevice: string | null;
			readonly ts: number;
	  }
	| {
			readonly seq: number;
			readonly type: "interrupt";
			readonly reason?: string;
			readonly originClientId?: string;
			readonly ts: number;
	  };

export type RoutePlayResult = {
	readonly targetClientId: string | null;
	readonly routedRemote: boolean;
	readonly routedToDevice: string | null;
	readonly event: Extract<LeaseBusEvent, { type: "play" }>;
};

export function detectDeviceLabel(userAgent: string, maxTouchPoints = 0): string {
	const ua = userAgent || "";
	if (/iPhone/i.test(ua)) return "iPhone";
	if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && maxTouchPoints >= 1)) return "iPad";
	if (/Android/i.test(ua)) return "Android";
	if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
	if (/Windows/i.test(ua)) return "Windows";
	if (/Linux/i.test(ua)) return "Linux";
	return "Browser";
}

function sanitizeLabel(raw: string, fallback: string, maxLen = 48): string {
	const trimmed = raw.trim().slice(0, maxLen);
	return trimmed || fallback;
}

export class LeaseManager {
	private readonly ttlMs: number;
	private active: AudioLease | null = null;
	private seq = 0;
	private lastEvent: LeaseBusEvent | null = null;
	private readonly listeners = new Set<(event: LeaseBusEvent) => void>();

	constructor(ttlMs = DEFAULT_LEASE_TTL_MS) {
		this.ttlMs = Math.max(5_000, ttlMs);
	}

	private emit(event: LeaseBusEvent): void {
		this.lastEvent = event;
		for (const fn of this.listeners) {
			try {
				fn(event);
			} catch {
				// Isolate subscriber errors
			}
		}
	}

	subscribe(listener: (event: LeaseBusEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	getLastEvent(): LeaseBusEvent | null {
		return this.lastEvent;
	}

	/** Returns the active lease, expiring and broadcasting `lease: null` if past TTL. */
	getLease(now = Date.now()): AudioLease | null {
		if (!this.active) return null;
		if (this.active.expiresAt <= now) {
			this.active = null;
			this.seq += 1;
			this.emit({ seq: this.seq, type: "lease", lease: null, ts: now });
			return null;
		}
		return this.active;
	}

	/**
	 * Explicit user-gesture claim (tapping `Claim here`, `Play`, or `Talk`).
	 * Never called from passive `focus`, `blur`, or `visibilitychange` handlers.
	 */
	claim(
		args: {
			clientId: string;
			device: string;
			surface: LeaseSurface;
		},
		now = Date.now(),
	): AudioLease {
		const clientId = sanitizeLabel(args.clientId, "", 128);
		if (!clientId) {
			throw new Error("lease.claim requires a non-empty clientId");
		}
		const device = sanitizeLabel(args.device, "Browser", 48);
		const surface: LeaseSurface = args.surface === "hud" ? "hud" : "roam";
		const current = this.getLease(now);
		const claimedAt = current?.clientId === clientId ? current.claimedAt : now;
		const next: AudioLease = {
			clientId,
			device,
			surface,
			claimedAt,
			expiresAt: now + this.ttlMs,
		};
		this.active = next;
		this.seq += 1;
		this.emit({ seq: this.seq, type: "lease", lease: next, ts: now });
		return next;
	}

	/**
	 * Lightweight TTL heartbeat for the current lease holder.
	 * NEVER claims an unclaimed lease and NEVER steals from another `clientId`.
	 */
	heartbeat(clientId: string, now = Date.now()): AudioLease | null {
		const current = this.getLease(now);
		if (!current || current.clientId !== clientId.trim()) {
			return current;
		}
		const refreshed: AudioLease = {
			...current,
			expiresAt: now + this.ttlMs,
		};
		this.active = refreshed;
		return refreshed;
	}

	/**
	 * Shortens the active lease TTL to `graceMs` (default 15s) on `pagehide` so a page reload
	 * seamlessly keeps and re-heartbeats its lease while a genuinely closed tab expires quickly.
	 */
	grace(clientId: string, graceMs = 15_000, now = Date.now()): AudioLease | null {
		const current = this.getLease(now);
		if (!current || current.clientId !== clientId.trim()) {
			return current;
		}
		const cappedExpiry = Math.min(current.expiresAt, now + Math.max(2_000, graceMs));
		const updated: AudioLease = {
			...current,
			expiresAt: cappedExpiry,
		};
		this.active = updated;
		return updated;
	}

	/**
	 * Releases the lease ONLY if held by `clientId` (explicit Release button).
	 */
	release(clientId: string, now = Date.now()): boolean {
		const current = this.getLease(now);
		if (!current || current.clientId !== clientId.trim()) {
			return false;
		}
		this.active = null;
		this.seq += 1;
		this.emit({ seq: this.seq, type: "lease", lease: null, ts: now });
		return true;
	}

	/**
	 * Routes an incoming spoken clip (from `AnswerFoot` `🔊`, `/bottle/hud`, or `bottle__voice__speak`)
	 * to the single active lease holder so clicking `🔊` on iPad plays in iPhone AirPods when iPhone holds the lease.
	 */
	routePlay(
		clipInput: Omit<RoutedClipPayload, "targetClientId" | "createdAt">,
		options?: {
			originClientId?: string;
			routeToLease?: boolean;
		},
		now = Date.now(),
	): RoutePlayResult {
		const current = this.getLease(now);
		const origin = options?.originClientId?.trim() || undefined;
		const useLease = options?.routeToLease !== false;

		let targetClientId: string | null = null;
		let routedRemote = false;
		let routedToDevice: string | null = null;

		if (useLease && current) {
			targetClientId = current.clientId;
			routedToDevice = current.device;
			routedRemote = Boolean(origin && origin !== current.clientId);
		} else if (origin) {
			targetClientId = origin;
			routedRemote = false;
			routedToDevice = current?.clientId === origin ? current.device : null;
		}

		const clip: RoutedClipPayload = {
			...clipInput,
			...(origin ? { originClientId: origin } : {}),
			targetClientId,
			createdAt: now,
		};
		this.seq += 1;
		const event: Extract<LeaseBusEvent, { type: "play" }> = {
			seq: this.seq,
			type: "play",
			clip,
			routedRemote,
			routedToDevice,
			ts: now,
		};
		this.emit(event);
		return {
			targetClientId,
			routedRemote,
			routedToDevice,
			event,
		};
	}

	/**
	 * Universal barge-in: tapping `🎙️` or `⚡ Stop` on ANY device (or calling `bottle__voice__interrupt`)
	 * broadcasts `interrupt` so the active lease holder cuts off audio immediately.
	 */
	interrupt(
		args?: {
			reason?: string;
			originClientId?: string;
		},
		now = Date.now(),
	): Extract<LeaseBusEvent, { type: "interrupt" }> {
		this.getLease(now);
		this.seq += 1;
		const cleanReason = args?.reason?.trim();
		const cleanOrigin = args?.originClientId?.trim();
		const event: Extract<LeaseBusEvent, { type: "interrupt" }> = {
			seq: this.seq,
			type: "interrupt",
			...(cleanReason ? { reason: cleanReason } : {}),
			...(cleanOrigin ? { originClientId: cleanOrigin } : {}),
			ts: now,
		};
		this.emit(event);
		return event;
	}
}
