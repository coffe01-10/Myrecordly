type RecordingBridge = Pick<
	Window["electronAPI"],
	"beginBrowserRecording" | "appendBrowserRecording" | "endBrowserRecording"
>;

export function createBrowserRecordingWriter(
	api: RecordingBridge,
	timestamp: number,
	onFailure: () => void,
) {
	let id: string | undefined;
	let pending = Promise.resolve();
	let failure: Error | undefined;
	let discarded = false;
	return {
		append(blob: Blob, mimeType: string) {
			if (!blob.size || discarded || failure) return;
			pending = pending
				.then(async () => {
					if (discarded || failure) return;
					// Chromium can put H.264 inside its WebM stream; remux it into MP4.
					const ext = /mp4|h264|avc1/i.test(mimeType) ? "mp4" : "webm";
					id ??= await api.beginBrowserRecording(`recording-${timestamp}.${ext}`);
					await api.appendBrowserRecording(id, await blob.arrayBuffer());
				})
				.catch((error) => {
					failure = error instanceof Error ? error : new Error(String(error));
					if (!discarded) onFailure();
				});
		},
		discard() {
			discarded = true;
		},
		async finish() {
			await pending;
			const result = id ? await api.endBrowserRecording(id, discarded || !!failure) : null;
			if (discarded) return null;
			if (failure) throw failure;
			return result;
		},
	};
}
