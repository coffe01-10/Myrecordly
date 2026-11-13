import { expect, it, vi } from "vitest";
import { createBrowserRecordingWriter } from "./browserRecordingWriter";

it("waits for an in-flight write and discards the queued and final chunks after Cancel", async () => {
	let started!: () => void, written!: () => void;
	const writing = new Promise<void>((resolve) => {
		started = resolve;
	});
	const api = {
		beginBrowserRecording: vi.fn(async () => "id"),
		appendBrowserRecording: vi.fn(async () => {
			started();
			await new Promise<void>((resolve) => {
				written = resolve;
			});
		}),
		endBrowserRecording: vi.fn(async () => ({ success: true })),
	};
	const writer = createBrowserRecordingWriter(api, 123, vi.fn());
	const chunk = new Blob(["test"]);
	writer.append(chunk, "video/webm");
	await writing;
	writer.append(chunk, "video/webm");
	writer.discard();
	writer.append(chunk, "video/webm");
	const finishing = writer.finish();
	expect(api.endBrowserRecording).not.toHaveBeenCalled();
	written();
	expect(await finishing).toBeNull();
	expect(api.appendBrowserRecording).toHaveBeenCalledTimes(1);
	expect(api.endBrowserRecording).toHaveBeenCalledWith("id", true);
});
