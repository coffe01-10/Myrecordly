import type { ExportProgress, ExportResult } from "./types";

/**
 * Worker 通过 RPC 代理到主线程执行的宿主能力白名单：
 * - Electron IPC 文件流/原生编码/混流/资产查询
 * - 依赖主线程 OfflineAudioContext 的离线音频混音渲染
 */
export type ExportWorkerHostMethod =
	| "openExportStream"
	| "writeExportStreamChunk"
	| "closeExportStream"
	| "discardExportedTemp"
	| "nativeVideoExportStart"
	| "nativeVideoExportWriteFrames"
	| "nativeVideoExportWriteFrame"
	| "nativeVideoExportFinish"
	| "nativeVideoExportCancel"
	| "muxExportedVideoAudioFromPath"
	| "muxExportedVideoAudio"
	| "getAppVersion"
	| "getExportHardwareInfo"
	| "getLocalMediaUrl"
	| "getAssetBasePath"
	| "readLocalFile"
	| "renderEditedAudioOnHost";

export interface ExportWorkerHostCallMessage {
	type: "host-call";
	requestId: number;
	method: ExportWorkerHostMethod;
	args: unknown[];
}

export interface ExportWorkerHostResponseMessage {
	type: "host-response";
	requestId: number;
	result?: unknown;
	error?: string;
}

export interface ExportWorkerProgressMessage {
	type: "progress";
	progress: ExportProgress;
}

export interface ExportWorkerResultMessage {
	type: "result";
	result: ExportResult;
}

export interface ExportWorkerStartMessage {
	type: "start";
	config: Record<string, unknown>;
}

export interface ExportWorkerCancelMessage {
	type: "cancel";
}

export type MainToExportWorkerMessage =
	| ExportWorkerStartMessage
	| ExportWorkerCancelMessage
	| ExportWorkerHostResponseMessage;

export type ExportWorkerToMainMessage =
	| ExportWorkerHostCallMessage
	| ExportWorkerProgressMessage
	| ExportWorkerResultMessage;

/**
 * 递归提取可零拷贝 Transfer 的 `ArrayBuffer` 与 `ImageBitmap`（自动去重，忽略 SharedArrayBuffer）。
 */
export function collectExportTransferables(value: unknown): Transferable[] {
	const found = new Set<Transferable>();
	const visited = new Set<object>();

	const visit = (node: unknown): void => {
		if (!node || typeof node !== "object") {
			return;
		}
		if (visited.has(node)) {
			return;
		}
		visited.add(node);

		if (node instanceof ArrayBuffer) {
			found.add(node);
			return;
		}

		if (typeof ImageBitmap !== "undefined" && node instanceof ImageBitmap) {
			found.add(node);
			return;
		}

		if (ArrayBuffer.isView(node)) {
			// 仅当视图完整覆盖底层 ArrayBuffer 时转移，避免切片视图意外转移共享缓冲
			if (
				node.buffer instanceof ArrayBuffer &&
				node.byteOffset === 0 &&
				node.byteLength === node.buffer.byteLength
			) {
				found.add(node.buffer);
			}
			return;
		}

		if (Array.isArray(node)) {
			for (let index = 0; index < node.length; index += 1) {
				visit(node[index]);
			}
			return;
		}

		if (node instanceof Map) {
			for (const entry of node.values()) {
				visit(entry);
			}
			return;
		}

		// 跳过 Blob / File 等非普通对象
		const proto = Object.getPrototypeOf(node);
		if (proto !== Object.prototype && proto !== null) {
			return;
		}

		for (const child of Object.values(node as Record<string, unknown>)) {
			visit(child);
		}
	};

	visit(value);
	return Array.from(found);
}
