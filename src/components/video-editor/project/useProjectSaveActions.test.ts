import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProjectData } from "../projectPersistence";
import { useProjectSaveActions } from "./useProjectSaveActions";

const hooks = vi.hoisted(() => ({ refs: [] as { current: unknown }[], cursor: 0 }));

vi.mock("react", async (importOriginal) => ({
	...(await importOriginal<typeof import("react")>()),
	useCallback: (callback: unknown) => callback,
	useEffect: vi.fn(),
	useLayoutEffect: (effect: () => void) => effect(),
	useRef: (current: unknown) => {
		const index = hooks.cursor++;
		const ref = hooks.refs[index] ?? { current };
		hooks.refs[index] = ref;
		return ref;
	},
}));
vi.mock("@/components/ui/toast", () => ({ toast: { error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/contexts/I18nContext", () => ({
	useI18n: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

function renderProject(
	path: string | null,
	padding: number,
	captureProjectThumbnail = async (): Promise<string | null> => null,
) {
	hooks.cursor = 0;
	const currentSourcePath = "source.mp4";
	const editor = { padding } as Parameters<typeof createProjectData>[1];
	return useProjectSaveActions({
		project: {
			currentProjectPath: path,
			projectNameDraft: "Renamed",
			setCurrentProjectPath: vi.fn(),
			setLastSavedSnapshot: vi.fn(),
			setIsSavingProjectName: vi.fn(),
			setIsEditingProjectName: vi.fn(),
		},
		currentSourcePath,
		projectDisplayName: "Original",
		currentPersistedEditorState: editor,
		currentProjectSnapshot: createProjectData(currentSourcePath, editor),
		captureProjectThumbnail,
		refreshProjectLibrary: async () => {},
	} as Parameters<typeof useProjectSaveActions>[0]);
}

beforeEach(() => { hooks.refs = []; });
afterEach(() => vi.unstubAllGlobals());

it("does not write a queued save from another project using the same video", async () => {
	let finishFirst!: () => void;
	const firstWrite = new Promise<void>((resolve) => { finishFirst = resolve; });
	const save = vi.fn(async (_data, _name, path: string) => {
		await firstWrite;
		return { success: true, path };
	});
	vi.stubGlobal("window", { electronAPI: { saveProjectFile: save } });
	const { saveProject } = renderProject("A.recordly", 10);
	const first = saveProject(false, { captureThumbnail: false });
	const second = saveProject(false, { captureThumbnail: false });
	await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
	renderProject("B.recordly", 20);
	finishFirst();
	await expect(Promise.all([first, second])).resolves.toEqual([true, false]);
	expect(save).toHaveBeenCalledExactlyOnceWith(expect.anything(), "source", "A.recordly", undefined);
});

it("reuses the first created path and project ID for another save already in the queue", async () => {
	const create = vi.fn(async () => ({ success: true, path: "Created.recordly", projectId: "new-id" }));
	const save = vi.fn(async () => ({ success: true, path: "Created.recordly", projectId: "new-id" }));
	vi.stubGlobal("window", { electronAPI: { createProjectFile: create, saveProjectFile: save } });
	const first = renderProject(null, 10).saveProject(false, { captureThumbnail: false });
	const second = renderProject(null, 20).saveProject(false, { captureThumbnail: false });
	await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
	expect(create).toHaveBeenCalledOnce();
	expect(save).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ projectId: "new-id", editor: expect.objectContaining({ padding: 20 }) }),
		"source",
		"Created.recordly",
		undefined,
	);
});

it("skips writing after the project changes while its thumbnail is being captured", async () => {
	let finishCapture!: (thumbnail: null) => void;
	const capture = vi.fn(() => new Promise<null>((resolve) => { finishCapture = resolve; }));
	const save = vi.fn();
	vi.stubGlobal("window", { electronAPI: { saveProjectFile: save } });
	const pending = renderProject("A.recordly", 10, capture).saveProject(false);
	await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
	renderProject("B.recordly", 20);
	finishCapture(null);
	await expect(pending).resolves.toBe(false);
	expect(save).not.toHaveBeenCalled();
});

it("sends the current project path as the expected source of a rename", async () => {
	const rename = vi.fn(async () => ({ success: true, path: "Renamed.recordly" }));
	vi.stubGlobal("window", { electronAPI: { saveProjectFileNamed: rename } });
	await renderProject("A.recordly", 10).handleProjectNameSubmit();
	expect(rename).toHaveBeenCalledExactlyOnceWith(expect.anything(), "Renamed", null, "rename", "A.recordly");
});
