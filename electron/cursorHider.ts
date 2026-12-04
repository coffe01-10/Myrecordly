// Win32 ShowCursor 仅作用于调用线程自身，跨子进程执行 Python/PowerShell 不仅无法隐藏桌面光标，
// 还会通过 spawnSync 同步冻结 Electron 主进程最高 23 秒；Windows 录屏的光标隐藏由 WGC 原生 API
// IsCursorCaptureEnabled(false) 直接控制，此处保留无阻塞兼容空实现。

export function hideCursor(): boolean {
	return false;
}

export function showCursor(): boolean {
	return false;
}
