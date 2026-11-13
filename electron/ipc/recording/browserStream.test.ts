import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import ffmpeg from "ffmpeg-static";
import { expect, it } from "vitest";
import { openBrowserRecording } from "./browserStream";

const run = promisify(execFile);
it.skipIf(!ffmpeg).each([
	["libvpx", "webm", "webm"],
	["libx264", "matroska", "mp4"],
])(
	"stores live %s chunks with a readable duration and cleans up a discarded session",
	async (codec, container, ext) => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-stream-"));
		try {
			const { stdout } = await run(
				ffmpeg!,
				[
					"-loglevel",
					"error",
					"-f",
					"lavfi",
					"-i",
					"testsrc2=size=96x64:rate=10:duration=2",
					"-f",
					"lavfi",
					"-i",
					"sine=frequency=440:duration=2",
					"-c:v",
					codec,
					"-c:a",
					"libopus",
					"-f",
					container,
					"pipe:1",
				],
				{ encoding: "buffer", windowsHide: true },
			);
			const dest = path.join(dir, "recording." + ext);
			const stream = openBrowserRecording(ffmpeg!, dest);
			try {
				for (let offset = 0; offset < stdout.length; offset += 3000)
					await stream.append(
						Uint8Array.from(stdout.subarray(offset, offset + 3000)).buffer,
					);
				await stream.finish();
			} finally {
				await stream.discard();
			}
			const { stderr } = await run(
				ffmpeg!,
				["-i", dest, "-map", "0:v", "-map", "0:a", "-f", "null", "-"],
				{ windowsHide: true },
			);
			expect(stderr).toMatch(/Duration: 00:00:02\./);
			const canceled = openBrowserRecording(ffmpeg!, path.join(dir, "discarded." + ext));
			try {
				await canceled.append(Uint8Array.from(stdout).buffer);
			} finally {
				await canceled.discard();
			}
			expect(await fs.readdir(dir)).toEqual([path.basename(dest)]);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	},
);
