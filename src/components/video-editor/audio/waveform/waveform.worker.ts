import { ALL_FORMATS, Input, UrlSource } from "mediabunny";
import { readLongTrackPeaks } from "./streamedPeaks";

type WaveformWorkerRequest =
	| {
			requestId: number;
			channels: Float32Array[];
			durationMs: number;
			samples: number;
	  }
	| { requestId: number; url: string; samples: number };

interface WorkerContext {
	onmessage: (e: MessageEvent<WaveformWorkerRequest>) => void;
	postMessage: (message: unknown, transfer?: Transferable[]) => void;
}

const workerScope = self as unknown as WorkerContext;

const HISTOGRAM_BINS = 4096;

/** 在 Worker 线程中以 O(N) 直方图完成 99.5 分位归一化，彻底消除主线程 20 万元素 O(N log N) 排序卡顿 */
function normalizePeaksInPlace(peaks: Float32Array): void {
	const len = peaks.length;
	if (len === 0) return;

	let absMax = 0;
	for (let i = 0; i < len; i += 1) {
		const value = peaks[i];
		if (value > absMax) absMax = value;
	}
	if (absMax <= 0) return;

	const histogram = new Uint32Array(HISTOGRAM_BINS);
	const invMax = (HISTOGRAM_BINS - 1) / absMax;
	for (let i = 0; i < len; i += 1) {
		const bin = Math.min(HISTOGRAM_BINS - 1, Math.max(0, Math.floor(peaks[i] * invMax)));
		histogram[bin] += 1;
	}

	const targetCount = Math.floor(len * 0.995);
	let cumulative = 0;
	let percentileBin = HISTOGRAM_BINS - 1;
	for (let b = 0; b < HISTOGRAM_BINS; b += 1) {
		cumulative += histogram[b];
		if (cumulative > targetCount) {
			percentileBin = b;
			break;
		}
	}

	const robustMax = percentileBin > 0 ? (percentileBin / (HISTOGRAM_BINS - 1)) * absMax : absMax;
	const scale = robustMax > 0 ? 1 / robustMax : 1 / absMax;
	for (let i = 0; i < len; i += 1) {
		const normalized = peaks[i] * scale;
		peaks[i] = normalized > 1.0 ? 1.0 : normalized;
	}
}

workerScope.onmessage = async (e: MessageEvent<WaveformWorkerRequest>) => {
	if ("url" in e.data) {
		const { requestId, url, samples } = e.data;
		const input = new Input({
			formats: ALL_FORMATS,
			source: new UrlSource(url, {
				maxCacheSize: 8 * 1024 * 1024,
				getRetryDelay: () => null,
			}),
		});
		try {
			// Containers outside the streaming decoder's repertoire still use Web Audio.
			if (!(await input.getFormat().catch(() => null))) {
				workerScope.postMessage({ requestId });
				return;
			}
			const result = await readLongTrackPeaks(input, samples);
			if (result) {
				normalizePeaksInPlace(result.peaks);
			}
			workerScope.postMessage(
				{ requestId, ...result },
				result ? [result.peaks.buffer as ArrayBuffer] : [],
			);
		} catch (error) {
			workerScope.postMessage({
				requestId,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			input.dispose();
		}
		return;
	}
	const { requestId, channels, samples, durationMs } = e.data;

	if (!channels || channels.length === 0 || samples <= 0) {
		const empty = new Float32Array(0);
		workerScope.postMessage({ requestId, peaks: empty, durationMs }, [empty.buffer]);
		return;
	}

	try {
		const firstChannel = channels[0];
		const result = new Float32Array(samples);
		const total = firstChannel.length;
		const blockSize = total / samples;

		// 外层按声道连续遍历以提升 CPU Cache 局部性
		for (let c = 0; c < channels.length; c += 1) {
			const channelData = channels[c];
			for (let i = 0; i < samples; i += 1) {
				const start = Math.floor(i * blockSize);
				const end = Math.min(total, Math.floor((i + 1) * blockSize));
				const actualEnd = Math.min(total, Math.max(start + 1, end));
				let max = result[i];
				for (let j = start; j < actualEnd; j += 1) {
					const val = Math.abs(channelData[j]);
					if (val > max) max = val;
				}
				result[i] = max;
			}
		}

		normalizePeaksInPlace(result);

		workerScope.postMessage({ requestId, peaks: result, durationMs }, [result.buffer]);
	} catch (err) {
		workerScope.postMessage({
			requestId,
			error: err instanceof Error ? err.message : "Unknown worker error",
		});
	}
};
