import { BrowserWindow } from "electron";
import { registerAnnouncementHandlers } from "./register/announcements";
import { registerAssetHandlers } from "./register/assets";
import { registerCaptionHandlers } from "./register/captions";
import { registerCloudShareHandlers } from "./register/cloudShare";
import { registerGoogleDriveHandlers } from "./register/googleDrive";
import { registerGoogleDesktopHandlers } from "./register/googleDesktop";
import { registerCloudStorageHandlers } from "./register/cloudStorage";
import { registerExportHandlers } from "./register/export";
import { registerPermissionHandlers } from "./register/permissions";
import { registerProjectHandlers } from "./register/project";
import {
	cleanupActiveBrowserRecordings,
	registerRecordingHandlers,
} from "./register/recording";
import { registerSettingsHandlers } from "./register/settings";
import { registerSourceHandlers } from "./register/sources";
import {
	ffmpegCaptureProcess,
	nativeCaptureProcess,
	nativeCursorMonitorProcess,
	selectedSource,
	setFfmpegCaptureProcess,
	setFfmpegScreenRecordingActive,
	setNativeCapturePaused,
	setNativeCaptureProcess,
	setNativeCaptureStopRequested,
	setNativeCaptureTargetPath,
	setNativeCursorMonitorProcess,
	setNativeScreenRecordingActive,
	setWindowsCapturePaused,
	setWindowsCaptureProcess,
	setWindowsCaptureStopRequested,
	setWindowsCaptureTargetPath,
	setWindowsMicAudioPath,
	setWindowsNativeCaptureActive,
	setWindowsOrphanedMicAudioPath,
	setWindowsPendingVideoPath,
	setWindowsSystemAudioPath,
	windowsCaptureProcess,
} from "./state";

export { cleanupAllExportStreams } from "./export/exportStream";
export { cleanupNativeVideoExportSessions } from "./export/native-video";
export { cleanupActiveBrowserRecordings };

/** Returns the currently selected source ID for setDisplayMediaRequestHandler */
export function getSelectedSourceId(): string | null {
	return (selectedSource?.id as string | null) ?? null;
}

export function killAllNativeCaptureProcesses() {
	killWindowsCaptureProcess();
	if (nativeCaptureProcess) {
		try {
			nativeCaptureProcess.kill();
		} catch {
			// 忽略进程已退出的清理错误
		}
		setNativeCaptureProcess(null);
		setNativeCaptureTargetPath(null);
		setNativeScreenRecordingActive(false);
		setNativeCaptureStopRequested(false);
		setNativeCapturePaused(false);
	}
	if (nativeCursorMonitorProcess) {
		try {
			nativeCursorMonitorProcess.kill();
		} catch {
			// 忽略进程已退出的清理错误
		}
		setNativeCursorMonitorProcess(null);
	}
	if (ffmpegCaptureProcess) {
		try {
			ffmpegCaptureProcess.kill();
		} catch {
			// 忽略进程已退出的清理错误
		}
		setFfmpegCaptureProcess(null);
		setFfmpegScreenRecordingActive(false);
	}
}

export function killWindowsCaptureProcess() {
	if (windowsCaptureProcess) {
		try {
			windowsCaptureProcess.kill();
		} catch {
			/* ignore */
		}
		setWindowsCaptureProcess(null);
		setWindowsCaptureTargetPath(null);
		setWindowsNativeCaptureActive(false);
		setNativeScreenRecordingActive(false);
		setWindowsCaptureStopRequested(false);
		setWindowsCapturePaused(false);
		setWindowsSystemAudioPath(null);
		setWindowsMicAudioPath(null);
		setWindowsOrphanedMicAudioPath(null);
		setWindowsPendingVideoPath(null);
	}
}

export function registerIpcHandlers(
	createEditorWindow: () => void,
	createSourceSelectorWindow: () => BrowserWindow,
	_getMainWindow: () => BrowserWindow | null,
	getSourceSelectorWindow: () => BrowserWindow | null,
	onRecordingStateChange?: (recording: boolean, sourceName: string) => void,
) {
	registerSourceHandlers({
		createEditorWindow,
		createSourceSelectorWindow,
		getSourceSelectorWindow,
	});
	registerRecordingHandlers(onRecordingStateChange);
	registerPermissionHandlers();
	registerAnnouncementHandlers();
	registerAssetHandlers();
	registerExportHandlers();
	registerCaptionHandlers();
	registerCloudShareHandlers();
	registerGoogleDriveHandlers(registerGoogleDesktopHandlers());
	registerCloudStorageHandlers();
	registerProjectHandlers();
	registerSettingsHandlers();
}
