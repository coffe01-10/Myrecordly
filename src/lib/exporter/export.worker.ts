import { DOMAdapter, WebWorkerAdapter } from "pixi.js";
import {
	collectExportTransferables,
	type ExportWorkerHostMethod,
	type ExportWorkerToMainMessage,
	type MainToExportWorkerMessage,
} from "./exportWorkerProtocol";
import { ModernVideoExporter, type VideoExporterConfig } from "./modernVideoExporter";

interface ExportWorkerGlobalScope {
	postMessage(message: ExportWorkerToMainMessage, transfer?: Transferable[]): void;
	addEventListener(
		type: "message",
		listener: (event: MessageEvent<MainToExportWorkerMessage>) => void,
	): void;
}

const workerScope = self as unknown as ExportWorkerGlobalScope;

// 1. 切换 PixiJS v8 适配器为官方 WebWorkerAdapter（纯 OffscreenCanvas + WebGL2/WebGPU）
DOMAdapter.set(WebWorkerAdapter);

// 2. 在隔离的 Worker 作用域内建立最小 window 兼容层：
//    - 让 web-demuxer 的 `(window.URL || ...)` 命中同源 globalThis.URL，避免退化为 opaque data: Worker
//    - 通过零拷贝 Transferable RPC 将 Electron IPC 与主线程 OfflineAudioContext 代理到宿主窗口
const pendingHostCalls = new Map<
	number,
	{ resolve: (value: unknown) => void; reject: (error: Error) => void }
>();
let nextHostCallId = 1;

function callExportHost<T = unknown>(
	method: ExportWorkerHostMethod,
	args: unknown[] = [],
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const requestId = nextHostCallId++;
		pendingHostCalls.set(requestId, {
			resolve: (value) => resolve(value as T),
			reject,
		});
		const transferables = collectExportTransferables(args);
		workerScope.postMessage(
			{
				type: "host-call",
				requestId,
				method,
				args,
			},
			transferables,
		);
	});
}

const workerElectronApiProxy = {
	openExportStream: (...args: unknown[]) => callExportHost("openExportStream", args),
	writeExportStreamChunk: (...args: unknown[]) => callExportHost("writeExportStreamChunk", args),
	closeExportStream: (...args: unknown[]) => callExportHost("closeExportStream", args),
	discardExportedTemp: (...args: unknown[]) => callExportHost("discardExportedTemp", args),
	nativeVideoExportStart: (...args: unknown[]) => callExportHost("nativeVideoExportStart", args),
	nativeVideoExportWriteFrames: (...args: unknown[]) =>
		callExportHost("nativeVideoExportWriteFrames", args),
	nativeVideoExportWriteFrame: (...args: unknown[]) =>
		callExportHost("nativeVideoExportWriteFrame", args),
	nativeVideoExportFinish: (...args: unknown[]) => callExportHost("nativeVideoExportFinish", args),
	nativeVideoExportCancel: (...args: unknown[]) => callExportHost("nativeVideoExportCancel", args),
	muxExportedVideoAudioFromPath: (...args: unknown[]) =>
		callExportHost("muxExportedVideoAudioFromPath", args),
	muxExportedVideoAudio: (...args: unknown[]) => callExportHost("muxExportedVideoAudio", args),
	getAppVersion: (...args: unknown[]) => callExportHost("getAppVersion", args),
	getExportHardwareInfo: (...args: unknown[]) => callExportHost("getExportHardwareInfo", args),
	getLocalMediaUrl: (...args: unknown[]) => callExportHost("getLocalMediaUrl", args),
	getAssetBasePath: (...args: unknown[]) => callExportHost("getAssetBasePath", args),
	readLocalFile: (...args: unknown[]) => callExportHost("readLocalFile", args),
};

const workerGlobal = globalThis as unknown as {
	window?: Record<string, unknown>;
	electronAPI?: typeof workerElectronApiProxy;
};
if (!workerGlobal.window) {
	workerGlobal.window = globalThis as unknown as Record<string, unknown>;
}
workerGlobal.window.electronAPI = workerElectronApiProxy;
workerGlobal.electronAPI = workerElectronApiProxy;

let activeExporter: ModernVideoExporter | null = null;

workerScope.addEventListener("message", (event) => {
	const message = event.data;
	if (!message) {
		return;
	}

	if (message.type === "host-response") {
		const pending = pendingHostCalls.get(message.requestId);
		if (!pending) {
			return;
		}
		pendingHostCalls.delete(message.requestId);
		if (message.error) {
			pending.reject(new Error(message.error));
		} else {
			pending.resolve(message.result);
		}
		return;
	}

	if (message.type === "cancel") {
		activeExporter?.cancel();
		return;
	}

	if (message.type === "start") {
		const baseConfig = message.config as unknown as VideoExporterConfig;
		const exporter = new ModernVideoExporter({
			...baseConfig,
			// Worker 内部禁止再次派发子 Worker，强制使用 OffscreenCanvas 渲染表面
			useWorker: false,
			useOffscreenCanvas: true,
			onProgress: (progress) => {
				workerScope.postMessage({ type: "progress", progress });
			},
			workerHostRenderEditedAudio: async (sourceAudioFallbackPaths) => {
				return await callExportHost<{
					editedAudioData: ArrayBuffer;
					editedAudioMimeType: string | null;
				}>("renderEditedAudioOnHost", [sourceAudioFallbackPaths]);
			},
		});
		activeExporter = exporter;

		void exporter
			.export()
			.then((result) => {
				workerScope.postMessage({ type: "result", result });
			})
			.catch((error) => {
				workerScope.postMessage({
					type: "result",
					result: {
						success: false,
						error: error instanceof Error ? error.message : String(error),
					},
				});
			})
			.finally(() => {
				if (activeExporter === exporter) {
					activeExporter = null;
				}
			});
	}
});
