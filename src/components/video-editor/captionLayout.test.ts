import { describe, expect, it } from "vitest";
import {
	buildActiveCaptionLayout,
	flattenCaptionWords,
	getCaptionPreviewTimeMs,
} from "./captionLayout";
import { type CaptionCue, DEFAULT_AUTO_CAPTION_SETTINGS } from "./types";

it("keeps the real caption position when pausing during its first animation frame", () => {
	const cues: CaptionCue[] = [{ id: "cue", startMs: 1010, endMs: 2500, text: "hello" }];
	const settings = { ...DEFAULT_AUTO_CAPTION_SETTINGS, enabled: true };
	const pausedTime = getCaptionPreviewTimeMs(cues, settings, 1020, false);
	expect(pausedTime).toBe(1020);
	expect(getCaptionPreviewTimeMs(cues, settings, 1020, true)).toBeGreaterThanOrEqual(1010);
	expect(
		buildActiveCaptionLayout({
			cues,
			settings,
			timeMs: pausedTime,
			maxWidthPx: 200,
			measureText: (text) => text.length * 10,
		})?.cue.id,
	).toBe("cue");
});

describe("flattenCaptionWords", () => {
	it("forces a break at every cue boundary so each phrase shows on its own", () => {
		const cues: CaptionCue[] = [
			{
				id: "a",
				startMs: 0,
				endMs: 1_000,
				text: "hello world",
				words: [
					{ text: "hello", startMs: 0, endMs: 500 },
					{ text: "world", startMs: 500, endMs: 1_000, leadingSpace: true },
				],
			},
			{
				// back-to-back with cue "a" (no gap) — would previously be re-packed by width
				id: "b",
				startMs: 1_000,
				endMs: 2_000,
				text: "next one",
				words: [
					{ text: "next", startMs: 1_000, endMs: 1_500 },
					{ text: "one", startMs: 1_500, endMs: 2_000, leadingSpace: true },
				],
			},
		];

		const flattened = flattenCaptionWords(cues);
		const firstWordOfSecondCue = flattened.find(
			(word) => word.cueId === "b" && word.cueWordIndex === 0,
		);

		expect(firstWordOfSecondCue?.forcedBreakBefore).toBe(true);
		expect(firstWordOfSecondCue?.leadingSpace).toBe(false);
		// the very first word of the first cue never forces a break
		expect(flattened[0].forcedBreakBefore).toBe(false);
	});
});
