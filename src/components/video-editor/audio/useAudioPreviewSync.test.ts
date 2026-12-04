import { afterEach, describe, expect, it, vi } from "vitest";
import { createTransportStore } from "../state/transportStore";
import { useAudioPreviewSync } from "./useAudioPreviewSync";

const harness = vi.hoisted(() => ({
	effects: [] as (() => void | (() => void))[],
	refs: [] as { current: unknown }[],
	index: 0,
	loaded: vi.fn(),
}));
vi.mock("react", () => ({
	createContext: () => ({ Provider: null }),
	useCallback: (callback: unknown) => callback,
	useMemo: (factory: () => unknown) => factory(),
	useEffect: (effect: () => void) => harness.effects.push(effect),
	useRef: (value: unknown) => {
		const index = harness.index++;
		harness.refs[index] ??= { current: value };
		return harness.refs[index];
	},
	useState: () => [0, harness.loaded],
}));
vi.mock("@/lib/exporter/localMediaSource", () => ({
	resolveMediaElementSource: async () => ({ src: "file:///audio.wav", revoke: vi.fn() }),
}));
vi.mock("../videoPlayback/playbackRate", () => ({
	supportsPreviewPlaybackRate: (rate: number) => rate <= 16,
}));

afterEach(() => {
	vi.unstubAllGlobals();
	harness.effects = [];
	harness.refs = [];
	harness.index = 0;
	harness.loaded.mockClear();
});

describe("source preview playback ownership", () => {
	it.each(["pause", "muted clip"])("does not start a companion track after a pending resume crosses a %s", async (transition) => {
		let finishResume!: () => void;
		const resume = vi.fn(() => new Promise<void>((resolve) => { finishResume = resolve; }));
		const audio = {
			src: "",
			dataset: {},
			duration: 10,
			currentTime: 0,
			playbackRate: 1,
			paused: true,
			volume: 1,
			load: vi.fn(),
			pause: vi.fn(),
			play: vi.fn().mockResolvedValue(undefined),
		};
		vi.stubGlobal("Audio", function () { return audio; });
		vi.stubGlobal("AudioContext", class {
			state = "suspended";
			destination = {};
			resume = resume;
			createGain() { return { gain: { value: 1 }, connect: vi.fn() }; }
		});
		const store = createTransportStore(0);
		useAudioPreviewSync({
			audioRegions: [],
			previewVolume: 1,
			isPlaying: false,
			currentTime: 0,
			timelineTime: 0,
			duration: 10,
			sourcePlaybackRate: 1,
			previewSourceAudioFallbackPaths: ["/audio.system.wav"],
			sourceAudioFallbackStartDelayMsByPath: {},
			sourceAudioResourceVersion: 0,
			isCurrentClipMuted: false,
			getSourceTrackPreviewGain: () => 1,
			onSourceFallbackLoadError: vi.fn(),
			transportStore: store,
			resolveLiveAudioStateAtTime: (time) => ({
				sourceTime: time,
				sourcePlaybackRate: 1,
				isMuted: time >= 1,
				getTrackGain: () => 1,
			}),
		});
		for (const effect of harness.effects) effect();
		await Promise.resolve();
		store.setPlaying(true);
		store.setTime(0.5);
		expect(resume).toHaveBeenCalledOnce();
		if (transition === "pause") store.setPlaying(false);
		else store.setTime(1);
		finishResume();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(audio.play).not.toHaveBeenCalled();
	});

	it.each([
		{
			name: "sub-second offset",
			muted: false,
			playing: true,
			rate: 1,
			time: 0.5,
			delay: 0,
			plays: true,
		},
		{
			name: "playing clip",
			muted: false,
			playing: true,
			rate: 1,
			time: 1,
			delay: 0,
			plays: true,
		},
		{
			name: "gap or muted clip",
			muted: true,
			playing: true,
			rate: 1,
			time: 1,
			delay: 0,
			plays: false,
		},
		{
			name: "paused clip",
			muted: false,
			playing: false,
			rate: 1,
			time: 1,
			delay: 0,
			plays: false,
		},
		{
			name: "unsupported rate",
			muted: false,
			playing: true,
			rate: 20,
			time: 1,
			delay: 0,
			plays: false,
		},
		{
			name: "before audio start",
			muted: false,
			playing: true,
			rate: 1,
			time: 0,
			delay: 1000,
			plays: false,
		},
		{
			name: "media end",
			muted: false,
			playing: true,
			rate: 1,
			time: 10,
			delay: 0,
			plays: false,
		},
	])("checks $name after a late source load", async ({
		muted,
		playing,
		rate,
		time,
		delay,
		plays,
	}) => {
		const audio = {
			src: "",
			dataset: {},
			duration: 10,
			currentTime: 0,
			playbackRate: 1,
			paused: true,
			volume: 1,
			load: vi.fn(),
			pause: vi.fn(),
			play: vi.fn().mockResolvedValue(undefined),
		};
		vi.stubGlobal("Audio", function () {
			return audio;
		});
		vi.stubGlobal(
			"AudioContext",
			class {
				state = "running";
				destination = {};
				createGain() {
					return { gain: { value: 1 }, connect: vi.fn() };
				}
			},
		);
		// Execute mocked effects explicitly so the asynchronous load can finish between syncs.
		useAudioPreviewSync({
			audioRegions: [],
			previewVolume: 1,
			isPlaying: playing,
			currentTime: time,
			timelineTime: time,
			duration: 10,
			sourcePlaybackRate: rate,
			previewSourceAudioFallbackPaths: ["/audio.system.wav"],
			sourceAudioFallbackStartDelayMsByPath: { "/audio.system.wav": delay },
			sourceAudioResourceVersion: 0,
			isCurrentClipMuted: muted,
			getSourceTrackPreviewGain: () => 1,
			onSourceFallbackLoadError: vi.fn(),
		});
		for (const effect of harness.effects) effect();
		await Promise.resolve();
		expect(harness.loaded).toHaveBeenCalledOnce();
		expect(audio.play).not.toHaveBeenCalled();
		harness.effects.at(-1)?.();
		await Promise.resolve();
		expect(audio.play).toHaveBeenCalledTimes(plays ? 1 : 0);
		if (plays) expect(audio.currentTime).toBeCloseTo(time - delay / 1000);
	});

	it("播放期间通过 TransportStore 直推时间时无需 React 重渲染即可同步静音、倍速与暂停", async () => {
		const audio = {
			src: "",
			dataset: {} as Record<string, string>,
			duration: 10,
			currentTime: 0,
			playbackRate: 1,
			paused: true,
			volume: 1,
			load: vi.fn(),
			pause: vi.fn(() => {
				audio.paused = true;
			}),
			play: vi.fn(() => {
				audio.paused = false;
				return Promise.resolve();
			}),
		};
		vi.stubGlobal("Audio", function () {
			return audio;
		});
		vi.stubGlobal(
			"AudioContext",
			class {
				state = "running";
				destination = {};
				createGain() {
					return { gain: { value: 1 }, connect: vi.fn() };
				}
			},
		);

		const transportStore = createTransportStore(0);
		transportStore.setPlaying(true);

		useAudioPreviewSync({
			audioRegions: [],
			previewVolume: 1,
			isPlaying: true,
			currentTime: 0,
			timelineTime: 0,
			duration: 10,
			sourcePlaybackRate: 1,
			previewSourceAudioFallbackPaths: ["/audio.system.wav"],
			sourceAudioFallbackStartDelayMsByPath: { "/audio.system.wav": 0 },
			sourceAudioResourceVersion: 0,
			isCurrentClipMuted: false,
			getSourceTrackPreviewGain: () => 1,
			onSourceFallbackLoadError: vi.fn(),
			transportStore,
			resolveLiveAudioStateAtTime: (liveTimelineTime, liveSourceTime) => ({
				sourceTime: liveSourceTime ?? liveTimelineTime,
				// 模拟 2s 后进入 2x 倍速片段，5s 后进入静音片段
				sourcePlaybackRate: liveTimelineTime >= 2 ? 2 : 1,
				isMuted: liveTimelineTime >= 5,
				getTrackGain: () => (liveTimelineTime >= 2 ? 0.5 : 1),
			}),
		});

		for (const effect of harness.effects) effect();
		await Promise.resolve();

		// 仅由 TransportStore 推送播放帧（未重新调用 useAudioPreviewSync）
		transportStore.setTime(0.5, 0.5);
		await Promise.resolve();
		expect(audio.play).toHaveBeenCalledTimes(1);
		expect(audio.playbackRate).toBe(1);
		expect(audio.volume).toBeCloseTo(1);

		// 跨入 2x + 0.5 增益片段
		transportStore.setTime(2.5, 3.0);
		await Promise.resolve();
		expect(audio.playbackRate).toBe(2);
		expect(audio.volume).toBeCloseTo(0.5);

		// 跨入静音片段自动暂停
		transportStore.setTime(5.1, 8.0);
		expect(audio.pause).toHaveBeenCalled();
		expect(audio.paused).toBe(true);
	});
});
