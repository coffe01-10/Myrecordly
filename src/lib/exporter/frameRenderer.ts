/**
 * 统一纯 GPU 导出合成器入口：
 * 已合并淘汰旧版每帧 Canvas2D (`compositeCanvas` / `shadowCanvas` / `webcamBubbleCanvas`) 回退管线，
 * 全部 MP4 / GIF / 缩略图导出统一走 `modernFrameRenderer.ts` 的纯 GPU PixiJS (WebGL2 / WebGPU) 合成核心，
 * 原生支持主线程与 OffscreenCanvas Worker 运行。
 */
export { type FrameRenderConfig, FrameRenderer } from "./modernFrameRenderer";
