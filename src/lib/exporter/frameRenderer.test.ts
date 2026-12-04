import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WEBCAM_OVERLAY } from "../../components/video-editor/types";

const {
	renderTextureCreateMock,
	blurFilterDestroyMock,
	graphicsDestroyMock,
	spriteDestroyMock,
	containerDestroyMock,
	initializeForwardFrameSourceMock,
} = vi.hoisted(() => ({
	renderTextureCreateMock: vi.fn((options?: { width?: number; height?: number }) => ({
		width: options?.width ?? 1920,
		height: options?.height ?? 1080,
		destroy: vi.fn(),
	})),
	blurFilterDestroyMock: vi.fn(),
	graphicsDestroyMock: vi.fn(),
	spriteDestroyMock: vi.fn(),
	containerDestroyMock: vi.fn(),
	initializeForwardFrameSourceMock: vi.fn(async () => ({ duration: 5, streamDuration: 5 })),
}));

vi.mock("pixi.js", () => {
	class MockContainer {
		children: unknown[] = [];
		visible = true;
		alpha = 1;
		mask: unknown = null;
		filters: unknown = null;
		filterArea: unknown = null;
		position = { x: 0, y: 0, set: vi.fn((x: number, y?: number) => {
			this.position.x = x;
			this.position.y = y ?? x;
		}) };
		scale = { x: 1, y: 1, set: vi.fn((x: number, y?: number) => {
			this.scale.x = x;
			this.scale.y = y ?? x;
		}) };
		addChild = vi.fn((child: unknown) => {
			this.children.push(child);
			return child;
		});
		addChildAt = vi.fn((child: unknown, index: number) => {
			this.children.splice(index, 0, child);
			return child;
		});
		removeChildren = vi.fn(() => {
			this.children = [];
		});
		destroy = containerDestroyMock;
	}

	class MockGraphics extends MockContainer {
		clear = vi.fn(() => this);
		roundRect = vi.fn(() => this);
		moveTo = vi.fn(() => this);
		lineTo = vi.fn(() => this);
		closePath = vi.fn(() => this);
		fill = vi.fn(() => this);
		override destroy = graphicsDestroyMock;
	}

	class MockSprite extends MockContainer {
		texture: unknown;
		anchor = { x: 0, y: 0, set: vi.fn((x: number, y?: number) => {
			this.anchor.x = x;
			this.anchor.y = y ?? x;
		}) };
		constructor(texture?: unknown) {
			super();
			this.texture = texture ?? { destroy: vi.fn(), source: { update: vi.fn() } };
		}
		override destroy = spriteDestroyMock;
	}

	class MockBlurFilter {
		strength: number;
		blur = 0;
		quality = 4;
		resolution = 1;
		repeatEdgePixels = true;
		constructor(options?: { strength?: number }) {
			this.strength = options?.strength ?? 0;
		}
		destroy = blurFilterDestroyMock;
	}

	return {
		Application: vi.fn(),
		Container: MockContainer,
		Graphics: MockGraphics,
		Rectangle: class {
			constructor(
				public x: number,
				public y: number,
				public width: number,
				public height: number,
			) {}
		},
		RenderTexture: {
			create: renderTextureCreateMock,
		},
		Sprite: MockSprite,
		BlurFilter: MockBlurFilter,
		Texture: {
			EMPTY: { destroy: vi.fn(), source: { update: vi.fn() } },
			from: vi.fn(() => ({
				destroy: vi.fn(),
				source: { resource: null, update: vi.fn() },
			})),
		},
	};
});

vi.mock("pixi-filters/motion-blur", () => ({
	MotionBlurFilter: vi.fn(),
}));

vi.mock("pixi-filters/zoom-blur", () => ({
	ZoomBlurFilter: vi.fn(),
}));

vi.mock("@/lib/assetPath", () => ({
	getAssetPath: vi.fn(async (value: string) => value),
	getExportableVideoUrl: vi.fn(async (value: string) => value),
	getRenderableAssetUrl: vi.fn((value: string) => value),
}));

vi.mock("@/components/video-editor/videoPlayback/cursorRenderer", () => ({
	PixiCursorOverlay: class {
		container = {};
		update = vi.fn();
		destroy = vi.fn();
	},
	DEFAULT_CURSOR_CONFIG: {
		dotRadius: 28,
		smoothingFactor: 0.18,
		motionBlur: 0,
		clickEffect: "none",
		clickEffectColor: "#ffffff",
		clickEffectScale: 1,
		clickEffectOpacity: 0.5,
		clickEffectDurationMs: 300,
		clickBounce: 1,
		clickBounceDuration: 150,
		sway: 0,
	},
	preloadCursorAssets: vi.fn(async () => undefined),
	hydrateWorkerCursorAssets: vi.fn(),
}));

vi.mock("./forwardFrameSource", () => ({
	ForwardFrameSource: class {
		cancel = vi.fn();
		destroy = vi.fn(async () => undefined);
		getFrameAtTime = vi.fn(async () => null);
		initialize = initializeForwardFrameSourceMock;
	},
}));

vi.mock("./localMediaSource", () => ({
	resolveMediaElementSource: vi.fn(async () => ({ src: "blob:media", revoke: vi.fn() })),
}));

import { Container } from "pixi.js";
import { FrameRenderer } from "./frameRenderer";
import { FrameRenderer as ModernFrameRenderer } from "./modernFrameRenderer";

const unifiedRendererSource = readFileSync(
	fileURLToPath(new URL("./modernFrameRenderer.ts", import.meta.url)),
	"utf8",
);

function createUnifiedRenderer(overrides: Partial<ConstructorParameters<typeof FrameRenderer>[0]> = {}) {
	return new FrameRenderer({
		width: 1920,
		height: 1080,
		wallpaper: "#000000",
		zoomRegions: [],
		showShadow: false,
		shadowIntensity: 0,
		backgroundBlur: 0,
		cropRegion: { x: 0, y: 0, width: 1, height: 1 },
		webcam: { ...DEFAULT_WEBCAM_OVERLAY },
		videoWidth: 1920,
		videoHeight: 1080,
		...overrides,
	});
}

describe("统一纯 GPU 导出合成器 (FrameRenderer)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("reports a failed video wallpaper decoder to the worker export fallback", async () => {
		const url = "http://127.0.0.1:43210/video?path=C%3A%2Fwallpapers%2Fwispysky.mp4&token=test";
		const failure = new Error("Wallpaper decoder unavailable");
		initializeForwardFrameSourceMock.mockRejectedValueOnce(failure);
		vi.stubGlobal("OffscreenCanvas", class {});
		try {
			const renderer = createUnifiedRenderer({ wallpaper: url }) as unknown as {
				setupBackground(): Promise<void>;
			};
			await expect(renderer.setupBackground()).rejects.toBe(failure);
			expect(initializeForwardFrameSourceMock).toHaveBeenCalledExactlyOnceWith(url);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("frameRenderer.ts 已统一指向纯 GPU 合成核心，消除重复旧版管线", () => {
		expect(FrameRenderer).toBe(ModernFrameRenderer);
		expect(unifiedRendererSource).toContain(
			"this.cameraContainer.addChild(this.videoEffectsContainer)",
		);
		expect(unifiedRendererSource).toContain(
			"this.videoEffectsContainer.addChild(this.videoMaskGraphics)",
		);
		expect(unifiedRendererSource).not.toContain(
			"this.cameraContainer.addChild(this.videoMaskGraphics)",
		);
	});

	it("WebGL2 后端直接上传主视频与背景 VideoFrame，零 2D Staging 画布拷贝", async () => {
		const renderer = createUnifiedRenderer() as unknown as {
			rendererBackend: "webgl" | "webgpu";
			sceneVideoFrameStagingCanvas: unknown;
			backgroundVideoFrameStagingCanvas: unknown;
			resolveDetachedVideoFrameSource: (
				frame: VideoFrame,
				kind: "scene" | "background",
				w: number,
				h: number,
			) => Promise<unknown>;
		};
		renderer.rendererBackend = "webgl";
		const fakeFrame = { displayWidth: 3840, displayHeight: 2160, timestamp: 16667 } as VideoFrame;

		const sceneSource = await renderer.resolveDetachedVideoFrameSource(
			fakeFrame,
			"scene",
			3840,
			2160,
		);
		const bgSource = await renderer.resolveDetachedVideoFrameSource(
			fakeFrame,
			"background",
			3840,
			2160,
		);

		expect(sceneSource).toBe(fakeFrame);
		expect(bgSource).toBe(fakeFrame);
		expect(renderer.sceneVideoFrameStagingCanvas).toBeNull();
		expect(renderer.backgroundVideoFrameStagingCanvas).toBeNull();
	});

	it("Blur 标注走纯 GPU RenderTexture + BlurFilter，无需 4K Canvas2D 回读并对齐缩放矩阵", async () => {
		const renderer = createUnifiedRenderer({
			annotationRegions: [
				{
					id: "blur-1",
					startMs: 0,
					endMs: 2000,
					type: "blur",
					content: "",
					position: { x: 10, y: 20 },
					size: { width: 30, height: 25 },
					style: {
						color: "#ffffff",
						backgroundColor: "transparent",
						fontSize: 24,
						fontFamily: "Inter",
						fontWeight: "normal",
						fontStyle: "normal",
						textDecoration: "none",
						textAlign: "left",
						borderRadius: 12,
					},
					blurIntensity: 18,
					blurColor: "rgba(0, 0, 0, 0.2)",
					zIndex: 1,
				},
			],
		}) as unknown as {
			app: {
				canvas: unknown;
				stage: unknown;
				render: ReturnType<typeof vi.fn>;
				renderer: { render: ReturnType<typeof vi.fn> };
			};
			annotationContainer: Container;
			captionContainer: Container;
			animationState: { appliedScale: number; x: number; y: number };
			blurAnnotationEntries: Array<{
				container: { visible: boolean };
				snapshotSprite: {
					texture: unknown;
					position: { x: number; y: number };
					scale: { x: number; y: number };
				};
				blurFilter: { strength: number };
			}>;
			outputCanvasOverride: unknown;
			setupAnnotationLayer: () => Promise<void>;
			updateAnnotationLayer: (ms: number) => void;
			renderOutput: (ms: number) => Promise<void>;
		};

		const gpuRender = vi.fn();
		const appRender = vi.fn();
		renderer.app = {
			canvas: {},
			stage: {},
			render: appRender,
			renderer: { render: gpuRender },
		};
		renderer.annotationContainer = new Container();
		renderer.captionContainer = new Container();
		renderer.animationState = { appliedScale: 2, x: -400, y: -200 };

		await renderer.setupAnnotationLayer();
		expect(renderer.blurAnnotationEntries).toHaveLength(1);

		renderer.updateAnnotationLayer(500);
		await renderer.renderOutput(500);

		expect(renderTextureCreateMock).toHaveBeenCalledTimes(1);
		expect(gpuRender).toHaveBeenCalledTimes(1);
		expect(appRender).toHaveBeenCalledTimes(1);
		expect(renderer.outputCanvasOverride).toBeNull();
		// 验证逆向相机变换：scale = 1/2 = 0.5, x = -(-400)*0.5 = 200, y = -(-200)*0.5 = 100
		const blurEntry = renderer.blurAnnotationEntries[0];
		expect(blurEntry.snapshotSprite.scale.x).toBeCloseTo(0.5);
		expect(blurEntry.snapshotSprite.position.x).toBeCloseTo(200);
		expect(blurEntry.snapshotSprite.position.y).toBeCloseTo(100);
		expect(blurEntry.blurFilter.strength).toBeCloseTo(36);
	});

	it("Webcam 缩放动画期复用基准阴影贴图仅修改 GPU scale，消除逐帧 2D 阴影重光栅化", () => {
		const renderer = createUnifiedRenderer() as unknown as {
			webcamRootContainer: Container;
			webcamSprite: {
				anchor: { set: ReturnType<typeof vi.fn> };
				position: { set: ReturnType<typeof vi.fn> };
				scale: { set: ReturnType<typeof vi.fn> };
			};
			webcamMaskGraphics: {
				clear: ReturnType<typeof vi.fn>;
				moveTo: ReturnType<typeof vi.fn>;
				lineTo: ReturnType<typeof vi.fn>;
				closePath: ReturnType<typeof vi.fn>;
				fill: ReturnType<typeof vi.fn>;
			};
			webcamShadowLayers: Array<{
				container: Container;
				sprite: unknown;
				offsetScale: number;
				alphaScale: number;
				blurScale: number;
			}>;
			rasterizeShadowLayer: ReturnType<typeof vi.fn>;
			applyWebcamLayout: (layout: {
				sourceWidth: number;
				sourceHeight: number;
				width: number;
				height: number;
				positionX: number;
				positionY: number;
				radius: number;
				shadowStrength: number;
				mirror: boolean;
			}) => void;
		};

		const shadowLayerContainer = new Container();
		const rasterizeSpy = vi.fn((layer: { sprite: unknown }) => {
			layer.sprite = {};
		});
		renderer.webcamRootContainer = new Container();
		renderer.webcamSprite = {
			anchor: { set: vi.fn() },
			position: { set: vi.fn() },
			scale: { set: vi.fn() },
		};
		renderer.webcamMaskGraphics = {
			clear: vi.fn(),
			moveTo: vi.fn(),
			lineTo: vi.fn(),
			closePath: vi.fn(),
			fill: vi.fn(),
		};
		renderer.webcamShadowLayers = [
			{
				container: shadowLayerContainer,
				sprite: null,
				offsetScale: 0.04,
				alphaScale: 0.35,
				blurScale: 0.1,
			},
		];
		renderer.rasterizeShadowLayer = rasterizeSpy;

		// 首帧按基准尺寸光栅化一次
		renderer.applyWebcamLayout({
			sourceWidth: 1280,
			sourceHeight: 720,
			width: 400,
			height: 225,
			positionX: 1480,
			positionY: 820,
			radius: 24,
			shadowStrength: 0.6,
			mirror: false,
		});
		expect(rasterizeSpy).toHaveBeenCalledTimes(1);

		// Zoom 期间尺寸变为 1.5x，仅更新 GPU scale，不再重绘 2D 阴影
		renderer.applyWebcamLayout({
			sourceWidth: 1280,
			sourceHeight: 720,
			width: 600,
			height: 337.5,
			positionX: 1280,
			positionY: 700,
			radius: 36,
			shadowStrength: 0.6,
			mirror: false,
		});
		expect(rasterizeSpy).toHaveBeenCalledTimes(1);
		expect(shadowLayerContainer.scale.x).toBeCloseTo(1.5);
		expect(shadowLayerContainer.scale.y).toBeCloseTo(1.5);
	});

	it("toPngDataUrl 优先走 PixiJS GPU extract，保证 preserveDrawingBuffer=false 下缩略图不透明", async () => {
		const renderer = createUnifiedRenderer() as unknown as {
			app: {
				stage: unknown;
				renderer: { extract: { base64: ReturnType<typeof vi.fn> } };
			};
			toPngDataUrl: () => Promise<string>;
		};
		const base64Spy = vi.fn(async () => "data:image/png;base64,GPU_OK");
		renderer.app = {
			stage: { id: "stage" },
			renderer: { extract: { base64: base64Spy } },
		};

		await expect(renderer.toPngDataUrl()).resolves.toBe("data:image/png;base64,GPU_OK");
		expect(base64Spy).toHaveBeenCalledWith({
			target: renderer.app.stage,
			format: "png",
		});
	});
});
