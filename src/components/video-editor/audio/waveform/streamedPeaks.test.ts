import { BufferSource, Input, WAVE } from "mediabunny";
import { expect, it } from "vitest";
import { readLongTrackPeaks } from "./streamedPeaks";

it("places peaks from either channel in their timeline bins across a five-minute WAV", async () => {
	const seconds = 300,
		rate = 1000;
	const wav = Buffer.alloc(44 + seconds * rate * 4);
	wav.write("RIFF");
	wav.writeUInt32LE(wav.length - 8, 4);
	wav.write("WAVEfmt ", 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(2, 22);
	wav.writeUInt32LE(rate, 24);
	wav.writeUInt32LE(rate * 4, 28);
	wav.writeUInt16LE(4, 32);
	wav.writeUInt16LE(16, 34);
	wav.write("data", 36);
	wav.writeUInt32LE(wav.length - 44, 40);
	wav.writeInt16LE(16384, 44);
	wav.writeInt16LE(-24576, wav.length - 2);
	const input = new Input({ formats: [WAVE], source: new BufferSource(wav) });
	try {
		const result = await readLongTrackPeaks(input, 100);
		expect(result?.durationMs).toBe(300000);
		expect(result?.peaks[0]).toBeCloseTo(0.5);
		expect(result?.peaks.at(-1)).toBeCloseTo(0.75);
		expect(result?.peaks.filter((p) => p > 0)).toHaveLength(2);
	} finally {
		input.dispose();
	}
});
