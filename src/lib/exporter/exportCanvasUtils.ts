export type Export2DCanvas = HTMLCanvasElement | OffscreenCanvas;
export type Export2DContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type ExportImageSource = HTMLImageElement | ImageBitmap;

/**
 * 判断当前是否处于 Web Worker（无 DOM `document`，但具备 `OffscreenCanvas`）运行环境。
 */
export function isExportWorkerRuntime(): boolean {
	return typeof document === "undefined" && typeof OffscreenCanvas !== "undefined";
}

/**
 * 创建跨主线程 / OffscreenCanvas Worker 兼容的画布实例。
 * Worker 环境自动创建 `OffscreenCanvas`；主线程默认创建 `HTMLCanvasElement`（也可显式指定 `preferOffscreen`）。
 */
export function createExportCanvas(
	width: number,
	height: number,
	options: { preferOffscreen?: boolean } = {},
): Export2DCanvas {
	const safeWidth = Math.max(1, Math.ceil(width));
	const safeHeight = Math.max(1, Math.ceil(height));

	if (
		typeof OffscreenCanvas !== "undefined" &&
		(options.preferOffscreen || typeof document === "undefined")
	) {
		return new OffscreenCanvas(safeWidth, safeHeight);
	}

	if (typeof document !== "undefined") {
		const canvas = document.createElement("canvas");
		canvas.width = safeWidth;
		canvas.height = safeHeight;
		return canvas;
	}

	throw new Error("Neither OffscreenCanvas nor document is available in this runtime");
}

export function getExport2DContext(
	canvas: Export2DCanvas,
	options?: CanvasRenderingContext2DSettings,
): Export2DContext | null {
	const context = canvas.getContext("2d", options) as Export2DContext | null;
	if (!context) {
		return null;
	}

	context.imageSmoothingEnabled = true;
	context.imageSmoothingQuality = "high";
	return context;
}

export function getExportImageDimensions(image: ExportImageSource): {
	width: number;
	height: number;
} {
	if (typeof HTMLImageElement !== "undefined" && image instanceof HTMLImageElement) {
		return {
			width: image.naturalWidth || image.width,
			height: image.naturalHeight || image.height,
		};
	}

	return {
		width: image.width,
		height: image.height,
	};
}

/**
 * 跨主线程 / Worker 加载图片资源：
 * - Worker 环境直接 `fetch -> blob -> createImageBitmap`（无 DOM 依赖）
 * - 主线程默认使用 `new Image()`（完整兼容 SVG data URL 与本地协议）
 */
export async function loadExportImageSource(url: string): Promise<ExportImageSource> {
	if (typeof Image === "undefined" || typeof document === "undefined") {
		const response = await fetch(url);
		if (!response.ok) {
			throw new Error(`Failed to fetch image asset (${response.status}): ${url.slice(0, 120)}`);
		}
		const blob = await response.blob();
		return await createImageBitmap(blob);
	}

	return await new Promise<HTMLImageElement>((resolve, reject) => {
		const image = new Image();
		image.crossOrigin = "anonymous";
		image.onload = () => resolve(image);
		image.onerror = () => reject(new Error(`Failed to load image: ${url.slice(0, 120)}`));
		image.src = url;
	});
}

/**
 * 将导出画布转换为 PNG Data URL（兼容 `HTMLCanvasElement` 与 `OffscreenCanvas`）。
 */
export async function exportCanvasToPngDataUrl(canvas: Export2DCanvas): Promise<string> {
	if (typeof HTMLCanvasElement !== "undefined" && canvas instanceof HTMLCanvasElement) {
		return canvas.toDataURL("image/png");
	}

	if ("convertToBlob" in canvas && typeof canvas.convertToBlob === "function") {
		const blob = await canvas.convertToBlob({ type: "image/png" });
		const buffer = await blob.arrayBuffer();
		const bytes = new Uint8Array(buffer);
		let binary = "";
		for (let i = 0; i < bytes.length; i += 0x8000) {
			binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		}
		return `data:image/png;base64,${btoa(binary)}`;
	}

	throw new Error("Unsupported export canvas type for PNG encoding");
}
