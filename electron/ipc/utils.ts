import { getLocalMediaServerPath } from "../../src/lib/localMediaUrl";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app } from "electron";
import { RECORDINGS_DIR } from "../appPaths";
import { AUTO_RECORDING_PREFIX, RECORDINGS_SETTINGS_FILE } from "./constants";
import {
	approvedLocalReadPaths,
	customRecordingsDir,
	recordingsDirLoaded,
	setCustomRecordingsDir,
	setRecordingsDirLoaded,
} from "./state";

const nodeRequire = createRequire(import.meta.url);

export function getScreen() {
	if (!app.isReady()) {
		throw new Error(
			"getScreen() called before app is ready. Ensure all screen access happens after app.whenReady().",
		);
	}
	return nodeRequire("electron").screen as typeof import("electron").screen;
}

export function normalizePath(filePath: string) {
	return path.resolve(filePath);
}

export function normalizeVideoSourcePath(videoPath?: string | null): string | null {
	if (typeof videoPath !== "string") {
		return null;
	}

	const trimmed = videoPath.trim();
	if (!trimmed) {
		return null;
	}

	if (/^file:\/\//i.test(trimmed)) {
		try {
			return fileURLToPath(trimmed);
		} catch {
			// Fall through and keep best-effort string path below.
		}
	}

	return getLocalMediaServerPath(trimmed) ?? trimmed;
}

export function stripJsonByteOrderMark(content: string) {
	return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

export function parseJsonWithByteOrderMark<T = unknown>(content: string): T {
	return JSON.parse(stripJsonByteOrderMark(content)) as T;
}

export function parseWindowId(sourceId?: string) {
	if (!sourceId) return null;
	const match = sourceId.match(/^window:(\d+)/);
	return match ? Number.parseInt(match[1], 10) : null;
}

export function getTelemetryPathForVideo(videoPath: string) {
	return `${videoPath}.cursor.json`;
}

export function isAutoRecordingPath(filePath: string) {
	return path.basename(filePath).startsWith(AUTO_RECORDING_PREFIX);
}

export async function moveFileWithOverwrite(sourcePath: string, destinationPath: string) {
	if (path.resolve(sourcePath) === path.resolve(destinationPath)) {
		return;
	}
	// 先确认源文件存在，绝不在源文件缺失或并发重入时提前删除目标视频
	await fs.access(sourcePath);
	await fs.mkdir(path.dirname(destinationPath), { recursive: true });

	const moveIntoPlace = async () => {
		try {
			await fs.rename(sourcePath, destinationPath);
		} catch (error) {
			const nodeError = error as NodeJS.ErrnoException;
			if (nodeError.code !== "EXDEV") {
				throw error;
			}
			const tempCopyPath = `${destinationPath}.${process.pid}.${Date.now()}.tmp`;
			try {
				await fs.copyFile(sourcePath, tempCopyPath);
				await fs.rename(tempCopyPath, destinationPath);
				await fs.unlink(sourcePath);
			} catch (copyError) {
				await fs.rm(tempCopyPath, { force: true }).catch(() => undefined);
				throw copyError;
			}
		}
	};

	try {
		await moveIntoPlace();
	} catch (error) {
		const nodeError = error as NodeJS.ErrnoException;
		if (
			nodeError.code !== "EEXIST" &&
			nodeError.code !== "EPERM" &&
			nodeError.code !== "EACCES"
		) {
			throw error;
		}
		// Windows 上目标已存在时，先移至临时备份，成功后再删除备份；失败则回滚避免数据丢失
		const backupPath = `${destinationPath}.${process.pid}.${Date.now()}.bak`;
		let backedUp = false;
		try {
			await fs.rename(destinationPath, backupPath);
			backedUp = true;
		} catch (backupError) {
			if ((backupError as NodeJS.ErrnoException).code !== "ENOENT") {
				throw error;
			}
		}
		try {
			await moveIntoPlace();
			if (backedUp) {
				await fs.rm(backupPath, { force: true }).catch(() => undefined);
			}
		} catch (replaceError) {
			if (backedUp) {
				await fs.rename(backupPath, destinationPath).catch(() => undefined);
			}
			throw replaceError;
		}
	}
}

async function loadRecordingsDirectorySetting() {
	if (recordingsDirLoaded) {
		return;
	}

	setRecordingsDirLoaded(true);

	try {
		const content = await fs.readFile(RECORDINGS_SETTINGS_FILE, "utf-8");
		const parsed = parseJsonWithByteOrderMark<{ recordingsDir?: unknown }>(content);
		if (typeof parsed.recordingsDir === "string" && parsed.recordingsDir.trim()) {
			setCustomRecordingsDir(path.resolve(parsed.recordingsDir));
		}
	} catch {
		setCustomRecordingsDir(null);
	}
}

export async function getRecordingsDir() {
	await loadRecordingsDirectorySetting();
	const targetDir = customRecordingsDir ?? RECORDINGS_DIR;
	await fs.mkdir(targetDir, { recursive: true });
	return targetDir;
}

export function getMacPrivacySettingsUrl(pane: "screen" | "accessibility" | "microphone"): string {
	if (pane === "screen")
		return "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
	if (pane === "microphone")
		return "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";
	return "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
}

export function approveUserPath(filePath: string | null | undefined): void {
	if (!filePath) return;
	try {
		approvedLocalReadPaths.add(path.resolve(filePath));
	} catch {
		// Ignore invalid paths; later reads will surface the underlying error.
	}
}
