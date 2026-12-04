import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

// Remux while recording: closing stdin writes the duration and seek index, without
// rereading the recording or sending the complete file across IPC at stop time.
export function openBrowserRecording(ffmpeg: string, destination: string) {
	const partial = `${destination}.${randomUUID()}.partial`;
	const format = path.extname(destination) === ".mp4" ? "mp4" : "webm";
	const child = spawn(
		ffmpeg,
		[
			"-hide_banner",
			"-loglevel",
			"error",
			"-protocol_whitelist",
			"pipe",
			"-i",
			"pipe:0",
			"-map",
			"0:v:0",
			"-map",
			"0:a?",
			"-c",
			"copy",
			"-f",
			format,
			partial,
		],
		{ stdio: ["pipe", "ignore", "pipe"], windowsHide: true },
	);
	let diagnostic = "";
	child.stderr.on("data", (chunk) => {
		diagnostic = (diagnostic + chunk).slice(-4000);
	});
	const closed = new Promise<Error | null>((resolve) => {
		child.once("error", resolve);
		child.once("close", (code) =>
			resolve(
				code === 0
					? null
					: new Error(diagnostic.trim() || `Recording muxer exited (${code})`),
			),
		);
	});
	// 失败的混流器会关闭 stdin，写入回调会将该错误回传给录制器
	child.stdin.on("error", () => {
		// 忽略重复的管道错误，统一由 write 回调和 closed Promise 上报
	});
	return {
		async append(chunk: ArrayBuffer) {
			await new Promise<void>((resolve, reject) => {
				let settled = false;
				const finishWrite = (error?: Error | null) => {
					if (settled) return;
					settled = true;
					child.stdin.off("drain", onDrain);
					child.stdin.off("error", onPipeError);
					if (error) reject(error);
					else resolve();
				};
				const onDrain = () => finishWrite(null);
				const onPipeError = (error: Error) => finishWrite(error);
				const needsDrain = !child.stdin.write(Buffer.from(chunk), (error) => {
					if (error) {
						finishWrite(error);
					} else if (!needsDrain) {
						finishWrite(null);
					}
				});
				if (needsDrain) {
					// 尊重管道背压，防止高速录屏 chunk 在主进程内存无限堆积
					child.stdin.once("drain", onDrain);
					child.stdin.once("error", onPipeError);
				}
			});
		},
		async finish() {
			child.stdin.end();
			const error = await closed;
			if (error) {
				await fs.rm(partial, { force: true }).catch(() => undefined);
				throw error;
			}
			await fs.rename(partial, destination);
			return destination;
		},
		async discard() {
			if (child.exitCode === null && !child.killed) {
				child.kill();
			}
			await closed;
			await fs.rm(partial, { force: true }).catch(() => undefined);
		},
	};
}
