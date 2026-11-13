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

		for (let i = 0; i < samples; i++) {
			const start = Math.floor(i * blockSize);
			const end = Math.min(total, Math.floor((i + 1) * blockSize));

			let max = 0;
			// Ensure we check at least one sample even if blockSize < 1
			const actualEnd = Math.max(start + 1, end);

			for (let j = start; j < actualEnd && j < total; j++) {
				for (let c = 0; c < channels.length; c++) {
					const val = Math.abs(channels[c][j]);
					if (val > max) max = val;
				}
			}
			result[i] = max;
		}

		workerScope.postMessage({ requestId, peaks: result, durationMs }, [result.buffer]);
	} catch (err) {
		workerScope.postMessage({
			requestId,
			error: err instanceof Error ? err.message : "Unknown worker error",
		});
	}
};
