import { afterEach, describe, expect, it, vi } from "vitest";
import { getExportableVideoUrl } from "@/lib/assetPath";
import { isVideoWallpaperSource } from "@/lib/wallpapers";
import {
	canUseExportWorker,
	type ExportWorkerLike,
	prepareWorkerExportPayload,
	startExportInWorker,
} from "./exportWorkerClient";
import {
	collectExportTransferables,
	type ExportWorkerToMainMessage,
	type MainToExportWorkerMessage,
} from "./exportWorkerProtocol";
import { resolveMediaResourceUrl } from "./localMediaSource";
import type { VideoExporterConfig } from "./modernVideoExporter";

const renderEditedAudioTrackMock = vi.fn(
	async () => new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/wav" }),
);

vi.mock("./audioEncoder", () => ({
	AudioProcessor: class {
		renderEditedAudioTrack = renderEditedAudioTrackMock;
		cancel = vi.fn();
	},
}));

vi.mock("@/components/video-editor/videoPlayback/cursorRenderer", () => ({
	exportWorkerCursorAssets: vi.fn(async () => null),
}));

vi.mock("@/lib/assetPath", () => ({
	getAssetPath: vi.fn(async (p: string) => p),
	getExportableVideoUrl: vi.fn(async (p: string) => p),
	getRenderableAssetUrl: vi.fn(async (p: string) => p),
}));

vi.mock("./localMediaSource", () => ({
	resolveMediaResourceUrl: vi.fn(async (url: string) => url),
}));

class FakeExportWorker implements ExportWorkerLike {
	readonly posted: Array<{ message: MainToExportWorkerMessage; transfer?: Transferable[] }> = [];
	terminated = false;
	private messageListeners: Array<(event: MessageEvent<ExportWorkerToMainMessage>) => void> = [];
	private errorListeners: Array<(event: ErrorEvent) => void> = [];

	postMessage(message: MainToExportWorkerMessage, transfer?: Transferable[]) {
		this.posted.push({ message, transfer });
	}

	addEventListener(
		type: "message" | "error",
		listener: ((event: MessageEvent<ExportWorkerToMainMessage>) => void) | ((event: ErrorEvent) => void),
	) {
		if (type === "message") {
			this.messageListeners.push(listener as (event: MessageEvent<ExportWorkerToMainMessage>) => void);
		} else {
			this.errorListeners.push(listener as (event: ErrorEvent) => void);
		}
	}

	emitMessage(data: ExportWorkerToMainMessage) {
		for (const listener of this.messageListeners) {
			listener({ data } as MessageEvent<ExportWorkerToMainMessage>);
		}
	}

	emitError(message: string) {
		for (const listener of this.errorListeners) {
			listener({ message, error: new Error(message) } as ErrorEvent);
		}
	}

	terminate() {
		this.terminated = true;
	}
}

function createBaseConfig(overrides: Partial<VideoExporterConfig> = {}): VideoExporterConfig {
	return {
		width: 1920,
		height: 1080,
		frameRate: 60,
		bitrate: 18_000_000,
		videoUrl: "http://127.0.0.1:43210/video?path=test.mp4",
		wallpaper: "#000000",
		zoomRegions: [],
		showShadow: false,
		shadowIntensity: 0,
		backgroundBlur: 0,
		cropRegion: { x: 0, y: 0, width: 1, height: 1 },
		showCursor: false,
		...overrides,
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe("exportWorkerProtocol", () => {
	it("零拷贝提取 ArrayBuffer 与整段 TypedArray 缓冲并跳过切片视图避免误转移", () => {
		const raw = new ArrayBuffer(16);
		const fullView = new Uint8Array(32);
		const backing = new ArrayBuffer(64);
		const sliceView = new Uint8Array(backing, 8, 16);

		const transferables = collectExportTransferables({
			raw,
			duplicateRaw: raw,
			chunk: fullView,
			sliceView,
			nested: [{ ok: true }],
		});

		expect(transferables).toContain(raw);
		expect(transferables).toContain(fullView.buffer);
		expect(transferables).not.toContain(backing);
		expect(transferables).toHaveLength(2);
	});
});

describe("canUseExportWorker", () => {
	it("Node/Vitest 与 file:// 协议下安全降级返回 false，HTTP + OffscreenCanvas 环境返回 true", () => {
		expect(canUseExportWorker()).toBe(false);

		vi.stubGlobal("window", { location: { protocol: "file:", href: "file:///index.html" } });
		vi.stubGlobal("Worker", class {});
		vi.stubGlobal("OffscreenCanvas", class {});
		vi.stubGlobal("VideoEncoder", class {});
		expect(canUseExportWorker()).toBe(false);

		vi.stubGlobal("window", { location: { protocol: "http:", href: "http://127.0.0.1:5173/" } });
		expect(canUseExportWorker()).toBe(true);
	});
});

describe("startExportInWorker 宿主 RPC 与生命周期管理", () => {
	it("keeps a packaged video wallpaper recognizable after resolving its media-server URL", async () => {
		const url = "http://127.0.0.1:43210/video?path=C%3A%2Fassets%2Fwallpapers%2Fwispysky.mp4&token=test";
		vi.mocked(getExportableVideoUrl).mockResolvedValueOnce("file:///C:/assets/wallpapers/wispysky.mp4");
		vi.mocked(resolveMediaResourceUrl)
			.mockImplementationOnce(async (source) => source)
			.mockResolvedValueOnce(url);
		const { serializableConfig } = await prepareWorkerExportPayload(
			createBaseConfig({ wallpaper: "/wallpapers/wispysky.mp4" }),
		);
		expect(serializableConfig.wallpaper).toBe(url);
		expect(isVideoWallpaperSource(String(serializableConfig.wallpaper))).toBe(true);
	});

	it("流式代理进度、Electron IPC 写入与主线程离线音频渲染，结束后自动终止 Worker", async () => {
		const writeChunkMock = vi.fn(async () => ({ success: true }));
		vi.stubGlobal("window", {
			location: { protocol: "http:", href: "http://127.0.0.1:5173/", origin: "http://127.0.0.1:5173" },
			electronAPI: {
				writeExportStreamChunk: writeChunkMock,
			},
		});

		const fakeWorker = new FakeExportWorker();
		const progressEvents: number[] = [];
		const controller = startExportInWorker(
			createBaseConfig({
				onProgress: (p) => progressEvents.push(p.percentage),
			}),
			{ workerFactory: () => fakeWorker },
		);

		// 等待异步预解析并发送 start 消息
		await vi.waitFor(() => {
			expect(fakeWorker.posted.some((entry) => entry.message.type === "start")).toBe(true);
		});

		const startMessage = fakeWorker.posted[0].message;
		expect(startMessage.type).toBe("start");
		if (startMessage.type === "start") {
			expect(startMessage.config.useOffscreenCanvas).toBe(true);
			expect(startMessage.config.useWorker).toBe(false);
			expect(startMessage.config.wasmUrl).toBe("http://127.0.0.1:5173/wasm/web-demuxer.wasm");
		}

		// 1. 进度上报
		fakeWorker.emitMessage({
			type: "progress",
			progress: { currentFrame: 30, totalFrames: 60, percentage: 50, estimatedTimeRemaining: 1 },
		});
		expect(progressEvents).toEqual([50]);

		// 2. Electron IPC 分片写盘 RPC
		const chunk = new Uint8Array([9, 8, 7]);
		fakeWorker.emitMessage({
			type: "host-call",
			requestId: 1,
			method: "writeExportStreamChunk",
			args: ["stream-1", 0, chunk],
		});
		await vi.waitFor(() => {
			expect(writeChunkMock).toHaveBeenCalledWith("stream-1", 0, chunk);
		});

		// 3. 主线程 OfflineAudioContext 音频渲染 RPC（验证零拷贝 Transferable 返回）
		fakeWorker.emitMessage({
			type: "host-call",
			requestId: 2,
			method: "renderEditedAudioOnHost",
			args: [[]],
		});
		await vi.waitFor(() => {
			expect(
				fakeWorker.posted.some(
					(entry) => entry.message.type === "host-response" && entry.message.requestId === 2,
				),
			).toBe(true);
		});
		const audioReply = fakeWorker.posted.find(
			(entry) => entry.message.type === "host-response" && entry.message.requestId === 2,
		);
		expect(audioReply?.transfer?.length).toBe(1);

		// 4. 导出完成并自动清理 Worker
		fakeWorker.emitMessage({
			type: "result",
			result: { success: true, tempFilePath: "C:\\temp\\export.mp4" },
		});

		const result = await controller.promise;
		expect(result).toEqual({ success: true, tempFilePath: "C:\\temp\\export.mp4" });
		expect(fakeWorker.terminated).toBe(true);
	});

	it("Worker 异常崩溃时立即拒绝并回收句柄，取消时下发 cancel 指令", async () => {
		vi.stubGlobal("window", {
			location: { protocol: "http:", href: "http://127.0.0.1:5173/", origin: "http://127.0.0.1:5173" },
		});

		const fakeWorker = new FakeExportWorker();
		const controller = startExportInWorker(createBaseConfig(), {
			workerFactory: () => fakeWorker,
		});

		await vi.waitFor(() => {
			expect(fakeWorker.posted.some((entry) => entry.message.type === "start")).toBe(true);
		});

		controller.cancel();
		expect(fakeWorker.posted.some((entry) => entry.message.type === "cancel")).toBe(true);

		fakeWorker.emitError("WebGL context lost in worker");
		await expect(controller.promise).rejects.toThrow("WebGL context lost in worker");
		expect(fakeWorker.terminated).toBe(true);
	});
});
