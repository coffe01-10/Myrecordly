import type { AnnotationRegion } from "@/components/video-editor/types";
import { exportWorkerCursorAssets } from "@/components/video-editor/videoPlayback/cursorRenderer";
import { getAssetPath, getExportableVideoUrl, getRenderableAssetUrl } from "@/lib/assetPath";
import { isVideoWallpaperSource } from "@/lib/wallpapers";
import { AudioProcessor } from "./audioEncoder";
import {
	collectExportTransferables,
	type ExportWorkerHostMethod,
	type ExportWorkerToMainMessage,
	type MainToExportWorkerMessage,
} from "./exportWorkerProtocol";
import { resolveMediaResourceUrl } from "./localMediaSource";
import type { VideoExporterConfig } from "./modernVideoExporter";
import type { ExportResult } from "./types";

export interface ExportWorkerLike {
	postMessage(message: MainToExportWorkerMessage, transfer?: Transferable[]): void;
	addEventListener(
		type: "message",
		listener: (event: MessageEvent<ExportWorkerToMainMessage>) => void,
	): void;
	addEventListener(type: "error", listener: (event: ErrorEvent) => void): void;
	terminate(): void;
}

export interface ExportWorkerController {
	promise: Promise<ExportResult>;
	cancel: () => void;
}

export interface RunExportInWorkerOptions {
	workerFactory?: () => ExportWorkerLike;
}

/**
 * 检测当前环境是否具备 OffscreenCanvas Dedicated Web Worker 能力。
 * Vitest Node 环境或旧版 WebView 会自动返回 `false` 并透明回退主线程。
 */
export function canUseExportWorker(): boolean {
	if (typeof window === "undefined" || typeof Worker === "undefined") {
		return false;
	}
	if (typeof OffscreenCanvas === "undefined" || typeof VideoEncoder === "undefined") {
		return false;
	}
	// file:// 降级加载页受 Chromium Module Worker 同源限制，优先回退主线程保证零失败
	if (window.location?.protocol === "file:") {
		return false;
	}
	return true;
}

async function decodeImageUrlToBitmap(url: string): Promise<ImageBitmap | null> {
	if (typeof createImageBitmap !== "function" || typeof Image === "undefined") {
		return null;
	}
	try {
		const image = await new Promise<HTMLImageElement>((resolve, reject) => {
			const img = new Image();
			if (
				url.startsWith("http") &&
				typeof window !== "undefined" &&
				window.location?.origin &&
				!url.startsWith(window.location.origin)
			) {
				img.crossOrigin = "anonymous";
			}
			img.onload = () => resolve(img);
			img.onerror = () => reject(new Error(`Failed to load image: ${url.slice(0, 120)}`));
			img.src = url;
		});
		return await createImageBitmap(image);
	} catch {
		return null;
	}
}

async function preloadWorkerAnnotationBitmaps(
	annotations: AnnotationRegion[] = [],
): Promise<{ bitmaps: Record<string, ImageBitmap>; transferables: ImageBitmap[] }> {
	const bitmaps: Record<string, ImageBitmap> = {};
	const transferables: ImageBitmap[] = [];
	const uniqueSources = [
		...new Set(
			annotations
				.filter((annotation) => annotation.type === "image")
				.map((annotation) => annotation.imageContent || annotation.content)
				.filter((source): source is string => Boolean(source && source.startsWith("data:image"))),
		),
	];

	for (const source of uniqueSources) {
		const bitmap = await decodeImageUrlToBitmap(source);
		if (bitmap) {
			bitmaps[source] = bitmap;
			transferables.push(bitmap);
		}
	}

	return { bitmaps, transferables };
}

async function resolveWorkerWallpaper(wallpaper: string): Promise<{
	wallpaper: string;
	preloadedWallpaperBitmap: ImageBitmap | null;
}> {
	if (!wallpaper) {
		return { wallpaper, preloadedWallpaperBitmap: null };
	}

	if (isVideoWallpaperSource(wallpaper)) {
		let videoUrl = await getExportableVideoUrl(wallpaper);
		if (videoUrl.startsWith("/") && !videoUrl.startsWith("//")) {
			videoUrl = await getAssetPath(videoUrl.replace(/^\//, ""));
		}
		if (
			videoUrl.startsWith("/") &&
			typeof window !== "undefined" &&
			window.location?.protocol?.startsWith("http")
		) {
			videoUrl = `${window.location.origin}${videoUrl}`;
		}
		const resolvedVideoUrl = await resolveMediaResourceUrl(videoUrl);
		return { wallpaper: resolvedVideoUrl, preloadedWallpaperBitmap: null };
	}

	if (
		wallpaper.startsWith("#") ||
		wallpaper.startsWith("linear-gradient") ||
		wallpaper.startsWith("radial-gradient")
	) {
		return { wallpaper, preloadedWallpaperBitmap: null };
	}

	const looksLikeAbsoluteFilePath =
		wallpaper.startsWith("/") &&
		!wallpaper.startsWith("//") &&
		!wallpaper.startsWith("/wallpapers/") &&
		!wallpaper.startsWith("/app-icons/");
	const wallpaperAsset = looksLikeAbsoluteFilePath ? `file://${encodeURI(wallpaper)}` : wallpaper;
	let imageUrl = await getRenderableAssetUrl(wallpaperAsset);
	if (
		!imageUrl.startsWith("file://") &&
		!imageUrl.startsWith("data:") &&
		!imageUrl.startsWith("http")
	) {
		imageUrl = await getAssetPath(imageUrl.replace(/^\/+/, ""));
		if (
			imageUrl.startsWith("/") &&
			typeof window !== "undefined" &&
			window.location?.protocol?.startsWith("http")
		) {
			imageUrl = `${window.location.origin}${imageUrl}`;
		}
	}

	const bitmap = await decodeImageUrlToBitmap(imageUrl);
	return { wallpaper: imageUrl, preloadedWallpaperBitmap: bitmap };
}

/**
 * 在主线程完成所有 DOM / SVG / 本地媒体 URL 预解析与光标位图烘培，
 * 生成可安全 structured-clone + Transferable 零拷贝送入 Export Worker 的配置负载。
 */
export async function prepareWorkerExportPayload(config: VideoExporterConfig): Promise<{
	serializableConfig: Record<string, unknown>;
	transferables: Transferable[];
}> {
	const transferables: Transferable[] = [];
	const wasmUrl =
		config.wasmUrl ??
		(typeof window !== "undefined" && window.location?.href
			? new URL("./wasm/web-demuxer.wasm", window.location.href).href
			: undefined);

	const [resolvedVideoUrl, resolvedWebcamUrl, resolvedWallpaper, cursorAssets, annotationAssets] =
		await Promise.all([
			resolveMediaResourceUrl(config.videoUrl),
			config.webcam?.enabled && config.webcamUrl
				? resolveMediaResourceUrl(config.webcamUrl)
				: Promise.resolve(config.webcamUrl ?? null),
			resolveWorkerWallpaper(config.wallpaper),
			config.showCursor !== false
				? exportWorkerCursorAssets(config.cursorStyle ?? "tahoe").catch(() => null)
				: Promise.resolve(null),
			preloadWorkerAnnotationBitmaps(config.annotationRegions ?? []),
		]);

	if (resolvedWallpaper.preloadedWallpaperBitmap) {
		transferables.push(resolvedWallpaper.preloadedWallpaperBitmap);
	}
	if (cursorAssets) {
		transferables.push(...cursorAssets.transferables);
	}
	if (annotationAssets.transferables.length > 0) {
		transferables.push(...annotationAssets.transferables);
	}

	// 剥离不可序列化的回调函数（进度与宿主音频通过 Worker 消息通道桥接）
	const {
		onProgress: _omitOnProgress,
		workerHostRenderEditedAudio: _omitHostAudio,
		...cloneableRest
	} = config;

	const serializableConfig: Record<string, unknown> = {
		...cloneableRest,
		videoUrl: resolvedVideoUrl,
		webcamUrl: resolvedWebcamUrl,
		wallpaper: resolvedWallpaper.wallpaper,
		wasmUrl,
		useWorker: false,
		useOffscreenCanvas: true,
		preloadedCursorAssets: cursorAssets?.bundle ?? null,
		preloadedAnnotationBitmaps: annotationAssets.bitmaps,
		preloadedWallpaperBitmap: resolvedWallpaper.preloadedWallpaperBitmap,
	};

	return { serializableConfig, transferables };
}

function createDefaultExportWorker(): ExportWorkerLike {
	return new Worker(new URL("./export.worker.ts", import.meta.url), {
		type: "module",
		name: "recordly-gpu-export",
	}) as unknown as ExportWorkerLike;
}

/**
 * 启动离屏 OffscreenCanvas GPU 导出 Worker 并建立双向零拷贝 RPC 通道。
 */
export function startExportInWorker(
	config: VideoExporterConfig,
	options: RunExportInWorkerOptions = {},
): ExportWorkerController {
	let worker: ExportWorkerLike | null = null;
	let hostAudioProcessor: AudioProcessor | null = null;
	let cancelled = false;

	const cancel = () => {
		cancelled = true;
		hostAudioProcessor?.cancel();
		try {
			worker?.postMessage({ type: "cancel" });
		} catch {
			// Worker 已销毁时忽略
		}
	};

	const dispatchHostCall = async (
		method: ExportWorkerHostMethod,
		args: unknown[],
	): Promise<unknown> => {
		if (method === "renderEditedAudioOnHost") {
			const fallbackPaths = (args[0] as string[] | undefined) ?? config.sourceAudioFallbackPaths;
			hostAudioProcessor = new AudioProcessor();
			try {
				const audioBlob = await hostAudioProcessor.renderEditedAudioTrack(
					config.videoUrl,
					config.trimRegions,
					config.speedRegions,
					config.audioRegions,
					fallbackPaths,
					config.sourceAudioFallbackStartDelayMsByPath,
					config.sourceAudioTrackSettings,
					config.clipRegions,
				);
				const editedAudioData = await audioBlob.arrayBuffer();
				return {
					editedAudioData,
					editedAudioMimeType: audioBlob.type || null,
				};
			} finally {
				hostAudioProcessor = null;
			}
		}

		const electronApi =
			typeof window !== "undefined"
				? (window.electronAPI as unknown as Record<string, (...params: unknown[]) => unknown>)
				: undefined;
		const handler = electronApi?.[method];
		if (typeof handler !== "function") {
			throw new Error(`Host Electron API "${method}" is unavailable`);
		}
		return await handler(...args);
	};

	const promise = (async (): Promise<ExportResult> => {
		const { serializableConfig, transferables } = await prepareWorkerExportPayload(config);
		if (cancelled) {
			for (const item of transferables) {
				if (typeof ImageBitmap !== "undefined" && item instanceof ImageBitmap) {
					item.close();
				}
			}
			return { success: false, error: "Export cancelled" };
		}

		worker = (options.workerFactory ?? createDefaultExportWorker)();

		return await new Promise<ExportResult>((resolve, reject) => {
			let settled = false;
			const activeWorker = worker!;

			const finish = (cb: () => void) => {
				if (settled) {
					return;
				}
				settled = true;
				try {
					activeWorker.terminate();
				} catch {
					// 忽略终止异常
				}
				if (worker === activeWorker) {
					worker = null;
				}
				cb();
			};

			activeWorker.addEventListener("message", (event) => {
				const message = event.data;
				if (!message) {
					return;
				}

				if (message.type === "progress") {
					config.onProgress?.(message.progress);
					return;
				}

				if (message.type === "result") {
					finish(() => resolve(message.result));
					return;
				}

				if (message.type === "host-call") {
					void dispatchHostCall(message.method, message.args)
						.then((result) => {
							if (settled) {
								return;
							}
							const responseTransferables = collectExportTransferables(result);
							activeWorker.postMessage(
								{
									type: "host-response",
									requestId: message.requestId,
									result,
								},
								responseTransferables,
							);
						})
						.catch((error) => {
							if (settled) {
								return;
							}
							activeWorker.postMessage({
								type: "host-response",
								requestId: message.requestId,
								error: error instanceof Error ? error.message : String(error),
							});
						});
				}
			});

			activeWorker.addEventListener("error", (errorEvent) => {
				const err =
					errorEvent.error instanceof Error
						? errorEvent.error
						: new Error(errorEvent.message || "Export worker crashed");
				finish(() => reject(err));
			});

			activeWorker.postMessage(
				{
					type: "start",
					config: serializableConfig,
				},
				transferables,
			);
		});
	})();

	return { promise, cancel };
}
