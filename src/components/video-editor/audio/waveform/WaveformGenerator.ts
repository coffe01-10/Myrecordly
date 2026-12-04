import { WAVEFORM_DEFAULT_PEAK_COUNT } from "../../timeline/core/constants";
import type { AudioPeaksData } from "../../timeline/core/timelineTypes";
import { getAudioResourceCacheScope, getAudioResourceVersionKey } from "../audioResourceVersion";
import WorkerConstructor from "./waveform.worker?worker";
import { VersionedWaveformCache } from "./waveformCache";

const MAX_WAVEFORM_PEAKS = 200_000;
const MAX_WAVEFORM_CACHE_ENTRIES = 24;

export class WaveformGenerator {
	private audioContext: AudioContext | null = null;
	private worker: Worker | null = null;
	private peaksCache = new VersionedWaveformCache<AudioPeaksData>(MAX_WAVEFORM_CACHE_ENTRIES);
	private pending = new Map<string, Promise<AudioPeaksData>>();
	private workerRequestSeq = 0;
	private workerResolvers = new Map<
		number,
		{ resolve: (data: AudioPeaksData | null) => void; reject: (err: Error) => void }
	>();

	// 惰性初始化 AudioContext 与 Worker，避免应用启动停留在 Dashboard/HUD 时提前占用音频与线程资源
	private getAudioContext(): AudioContext {
		if (!this.audioContext) {
			this.audioContext = new (
				window.AudioContext ||
				(window as typeof window & { webkitAudioContext?: typeof AudioContext })
					.webkitAudioContext
			)();
		}
		return this.audioContext;
	}

	private getWorker(): Worker {
		if (this.worker) {
			return this.worker;
		}
		const worker = new WorkerConstructor();
		worker.addEventListener(
			"message",
			(
				event: MessageEvent<{
					requestId: number;
					peaks?: Float32Array;
					durationMs: number;
					error?: string;
				}>,
			) => {
				const { requestId, peaks, durationMs, error } = event.data;
				const resolver = this.workerResolvers.get(requestId);
				if (!resolver) return;

				this.workerResolvers.delete(requestId);
				if (error) {
					resolver.reject(new Error(error));
				} else {
					resolver.resolve(peaks ? { peaks, durationMs } : null);
				}
			},
		);

		worker.addEventListener("error", (error: ErrorEvent) => {
			console.error("[WaveformGenerator] Worker fatal error:", error);
			const fatalError = error.error ?? new Error(error.message || "Worker crashed");

			// Worker 崩溃时清空句柄，确保下次请求可自动重建而非永久悬空
			if (this.worker === worker) {
				this.worker = null;
			}
			try {
				worker.terminate();
			} catch {
				// 忽略已崩溃 Worker 的终止异常
			}
			for (const resolver of this.workerResolvers.values()) {
				resolver.reject(fatalError);
			}
			this.workerResolvers.clear();
		});

		this.worker = worker;
		return worker;
	}

	private runWorker(
		input:
			| { url: string; samples: number }
			| { channels: Float32Array[]; samples: number; durationMs: number },
	): Promise<AudioPeaksData | null> {
		return new Promise((resolve, reject) => {
			const requestId = ++this.workerRequestSeq;
			this.workerResolvers.set(requestId, { resolve, reject });

			this.getWorker().postMessage(
				{
					requestId,
					...input,
				},
				"channels" in input ? input.channels.map((c) => c.buffer) : [],
			);
		});
	}

	private async decodeWithWebAudio(url: string, peakCount: number) {
		const response = await fetch(url);
		if (!response.ok) throw new Error(`Failed to load media: ${response.status}`);
		const decoded = await this.getAudioContext().decodeAudioData(await response.arrayBuffer());
		const samples = Math.min(
			MAX_WAVEFORM_PEAKS,
			Math.max(peakCount, Math.floor(decoded.duration * 500)),
		);
		const channels = Array.from({ length: decoded.numberOfChannels }, (_, i) =>
			decoded.getChannelData(i).slice(),
		);
		const result = await this.runWorker({
			channels,
			samples,
			durationMs: decoded.duration * 1000,
		});
		if (!result) throw new Error("Waveform worker returned no peaks");
		return result;
	}

	public async generate(
		url: string,
		peakCount = WAVEFORM_DEFAULT_PEAK_COUNT,
		resourceVersion = 0,
	): Promise<AudioPeaksData> {
		const cacheScope = `${getAudioResourceCacheScope(url)}::${peakCount}`;
		const cacheKey = getAudioResourceVersionKey(cacheScope, resourceVersion);
		this.peaksCache.activate(cacheScope, cacheKey);
		const cached = this.peaksCache.get(cacheKey);
		if (cached) return cached;

		const inflight = this.pending.get(cacheKey);
		if (inflight) return inflight;

		const request = (async () => {
			// 99.5 分位归一化已迁至 Worker 内以 O(N) 直方图完成，主线程零阻塞
			const result =
				(await this.runWorker({ url, samples: peakCount })) ??
				(await this.decodeWithWebAudio(url, peakCount));

			this.peaksCache.setIfCurrent(cacheScope, cacheKey, result);
			this.pending.delete(cacheKey);
			return result;
		})().catch((error) => {
			this.pending.delete(cacheKey);
			this.peaksCache.deactivateIfCurrent(cacheScope, cacheKey);
			throw error;
		});

		this.pending.set(cacheKey, request);
		return request;
	}
}

export const waveformGenerator = new WaveformGenerator();
