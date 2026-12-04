import { AudioSampleSink, type Input } from "mediabunny";
import type { AudioPeaksData } from "../../timeline/core/timelineTypes";

export const MAX_WAVEFORM_PEAKS = 200_000;

// 优先使用流式音轨解复用提取波形，避免把整部 4K 视频（数百 MB~数 GB）读入渲染主线程内存
export async function readLongTrackPeaks(
	input: Input,
	requested: number,
): Promise<AudioPeaksData | null> {
	const track = await input.getPrimaryAudioTrack();
	if (!track) throw new Error("No audio track");
	const duration = await track.computeDuration();
	if (!Number.isFinite(duration) || duration <= 0 || !(await track.canDecode())) return null;
	const count = Math.min(MAX_WAVEFORM_PEAKS, Math.max(requested, Math.floor(duration * 500)));
	const peaks = new Float32Array(count);
	let plane = new Float32Array(0);
	for await (const sample of new AudioSampleSink(track).samples()) {
		try {
			if (plane.length < sample.numberOfFrames)
				plane = new Float32Array(sample.numberOfFrames);
			for (let channel = 0; channel < sample.numberOfChannels; channel++) {
				sample.copyTo(plane, { planeIndex: channel, format: "f32-planar" });
				const binsPerFrame = count / (duration * sample.sampleRate);
				const startBin = (sample.timestamp * count) / duration;
				for (let frame = 0; frame < sample.numberOfFrames; frame++) {
					const bin = Math.floor(startBin + frame * binsPerFrame);
					const value = Math.abs(plane[frame]);
					if (bin >= 0 && bin < count && value > peaks[bin]) peaks[bin] = value;
				}
			}
		} finally {
			sample.close();
		}
	}
	return { peaks, durationMs: duration * 1000 };
}
