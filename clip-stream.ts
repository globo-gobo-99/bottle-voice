// Streaming audio buffer & cache helpers for Bottle-Voice HTTP clip proxy.

export class ClipStream {
	readonly mimeType: string;
	readonly createdAt: number;
	private readonly chunks: Uint8Array[] = [];
	private waiters = new Set<() => void>();
	private _totalBytes = 0;
	private _done = false;
	private _error: string | null = null;
	private readonly maxBytes: number;

	constructor(mimeType = "audio/mpeg", maxBytes = 24 * 1024 * 1024, now = Date.now()) {
		this.mimeType = mimeType;
		this.maxBytes = maxBytes;
		this.createdAt = now;
	}

	get totalBytes(): number {
		return this._totalBytes;
	}

	get done(): boolean {
		return this._done;
	}

	get error(): string | null {
		return this._error;
	}

	push(chunk: Uint8Array): boolean {
		if (this._done || chunk.byteLength === 0) return false;
		if (this._totalBytes + chunk.byteLength > this.maxBytes) {
			this.finish("Audio clip exceeded maximum buffer size");
			return false;
		}
		this.chunks.push(chunk);
		this._totalBytes += chunk.byteLength;
		this.wakeAll();
		return true;
	}

	finish(error?: string): void {
		if (this._done) return;
		this._done = true;
		this._error = error ?? null;
		this.wakeAll();
	}

	private wakeAll(): void {
		const pending = [...this.waiters];
		this.waiters.clear();
		for (const fn of pending) fn();
	}

	private sliceFrom(offset: number, length: number): Uint8Array {
		const avail = this._totalBytes - offset;
		if (avail <= 0 || length <= 0) return new Uint8Array(0);
		const targetLen = Math.min(length, avail);
		const out = new Uint8Array(targetLen);
		let pos = 0;
		let written = 0;
		for (const chunk of this.chunks) {
			const chunkEnd = pos + chunk.byteLength;
			if (chunkEnd <= offset) {
				pos = chunkEnd;
				continue;
			}
			const startInChunk = Math.max(0, offset - pos);
			const take = Math.min(chunk.byteLength - startInChunk, targetLen - written);
			out.set(chunk.subarray(startInChunk, startInChunk + take), written);
			written += take;
			pos = chunkEnd;
			if (written >= targetLen) break;
		}
		return out;
	}

	private waitForUpdate(abortSignal?: AbortSignal): Promise<void> {
		if (abortSignal?.aborted) return Promise.resolve();
		return new Promise<void>((resolve) => {
			let settled = false;
			const onWake = () => {
				if (settled) return;
				settled = true;
				this.waiters.delete(onWake);
				abortSignal?.removeEventListener("abort", onWake);
				resolve();
			};
			this.waiters.add(onWake);
			abortSignal?.addEventListener("abort", onWake, { once: true });
		});
	}

	async read(offset: number, length: number, abortSignal?: AbortSignal): Promise<Uint8Array> {
		while (true) {
			if (abortSignal?.aborted) return new Uint8Array(0);
			if (offset < this._totalBytes) {
				return this.sliceFrom(offset, length);
			}
			if (this._done) {
				if (this._error) throw new Error(this._error);
				return new Uint8Array(0);
			}
			await this.waitForUpdate(abortSignal);
		}
	}
}

export function startUpstreamClipPump(
	res: Response,
	clip: ClipStream,
	onComplete?: () => void,
): void {
	const reader = res.body?.getReader();
	if (!reader) {
		void res
			.arrayBuffer()
			.then((ab) => {
				if (ab.byteLength > 0) clip.push(new Uint8Array(ab));
				clip.finish();
				onComplete?.();
			})
			.catch((err: unknown) => {
				clip.finish(err instanceof Error ? err.message : String(err));
			});
		return;
	}
	void (async () => {
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value && value.byteLength > 0) {
					if (!clip.push(value)) break;
				}
			}
			clip.finish();
			onComplete?.();
		} catch (err: unknown) {
			clip.finish(err instanceof Error ? err.message : String(err));
		} finally {
			try {
				reader.releaseLock();
			} catch {
				// Ignore reader lock cleanup errors
			}
		}
	})();
}
