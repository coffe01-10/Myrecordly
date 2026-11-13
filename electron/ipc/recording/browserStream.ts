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
	// A failed muxer closes stdin; write callbacks report that error to the recorder.
	child.stdin.on("error", () => {});
	return {
		async append(chunk: ArrayBuffer) {
			await new Promise<void>((resolve, reject) => {
				child.stdin.write(Buffer.from(chunk), (error) =>
					error ? reject(error) : resolve(),
				);
			});
		},
		async finish() {
			child.stdin.end();
			const error = await closed;
			if (error) throw error;
			await fs.rename(partial, destination);
			return destination;
		},
		async discard() {
			child.kill();
			await closed;
			await fs.rm(partial, { force: true });
		},
	};
}
