import { afterEach, expect, it, vi } from "vitest";
import { rememberRecentProject, saveProjectThumbnail } from "./manager";
import { updateSavedProjectMetadata } from "./saveMetadata";

vi.mock("./manager", () => ({ rememberRecentProject: vi.fn(), saveProjectThumbnail: vi.fn() }));
afterEach(() => {
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

it("keeps a committed save successful and still updates history when the cover cannot be written", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.mocked(saveProjectThumbnail).mockRejectedValueOnce(new Error("cover is read-only"));
	await expect(updateSavedProjectMetadata("lesson.recordly", "cover")).resolves.toContain(
		"cover",
	);
	expect(rememberRecentProject).toHaveBeenCalledWith("lesson.recordly");
});

it("preserves the old cover when capture fails and reports both missing updates", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.mocked(rememberRecentProject).mockRejectedValueOnce(new Error("history is read-only"));
	const warning = await updateSavedProjectMetadata("lesson.recordly", null);
	expect(warning).toContain("cover");
	expect(warning).toContain("recent projects");
	expect(saveProjectThumbnail).not.toHaveBeenCalled();
});
