import { t } from "../../i18n";
import { rememberRecentProject, saveProjectThumbnail } from "./manager";
import { persistRecentMetadata } from "./recentMetadata";

// Called only after the project itself has been committed. Missing previews leave
// the previous cover in place; they do not invalidate the saved edits.
export async function updateSavedProjectMetadata(
	projectPath: string,
	thumbnail: string | null | undefined,
	updateHistory = () => rememberRecentProject(projectPath),
): Promise<string | undefined> {
	let coverUnavailable = thumbnail === null;
	if (thumbnail) {
		try {
			await saveProjectThumbnail(projectPath, thumbnail);
		} catch (error) {
			console.warn("Could not save project thumbnail", error);
			coverUnavailable = true;
		}
	}
	const historyWarning = await persistRecentMetadata(updateHistory);
	const warnings = [];
	if (coverUnavailable)
		warnings.push(
			t("error.savedWithoutCover", "Project saved, but the cover could not be updated."),
		);
	if (historyWarning)
		warnings.push(
			t(
				"error.savedWithoutHistory",
				"Project saved, but the recent projects list could not be updated.",
			),
		);
	return warnings.length ? warnings.join("\n") : undefined;
}
