import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { toast } from "@/components/ui/toast";
import { useI18n } from "@/contexts/I18nContext";
import { moveProjectShareLink } from "../cloud/projectShareLinks";
import { moveProjectFolderReferences } from "../dashboard/useProjectFolders";
import { createProjectData, type EditorProjectData } from "../projectPersistence";
import type { useProjectState } from "../state/useProjectState";
import { cloneStructured, getErrorMessage } from "../videoEditorUtils";

const PROJECT_AUTOSAVE_DELAY_MS = 500;

type SaveProjectOptions = {
	silent?: boolean;
	refreshLibraryAfterSave?: boolean;
	captureThumbnail?: boolean;
};

type UseProjectSaveActionsInput = {
	project: ReturnType<typeof useProjectState>;
	currentSourcePath: string | null;
	currentProjectSnapshot: EditorProjectData | null;
	currentPersistedEditorState: Parameters<typeof createProjectData>[1];
	projectDisplayName: string;
	hasUnsavedChanges: boolean;
	projectSaveDialogInputRef: RefObject<HTMLInputElement | null>;
	projectNameInputRef: RefObject<HTMLInputElement | null>;
	openProjectSaveDialog: (initialName: string) => Promise<boolean>;
	resolveProjectSaveDialog: (saved: boolean) => void;
	captureProjectThumbnail: () => Promise<string | null>;
	refreshProjectLibrary: () => Promise<void>;
};

export function useProjectSaveActions({
	project,
	currentSourcePath,
	currentProjectSnapshot,
	currentPersistedEditorState,
	projectDisplayName,
	hasUnsavedChanges,
	projectSaveDialogInputRef,
	projectNameInputRef,
	openProjectSaveDialog,
	resolveProjectSaveDialog,
	captureProjectThumbnail,
	refreshProjectLibrary,
}: UseProjectSaveActionsInput) {
	const { t } = useI18n();
	const captureCover = useCallback(async () => {
		try {
			return await captureProjectThumbnail();
		} catch (error) {
			console.warn("Unable to capture project cover", error);
			return null;
		}
	}, [captureProjectThumbnail]);
	const {
		currentProjectPath,
		lastSavedSnapshot,
		projectSaveDialogDraft,
		projectNameDraft,
		setCurrentProjectPath,
		setLastSavedSnapshot,
		setIsSavingProjectDialog,
		setProjectNameDraft,
		setIsEditingProjectName,
		setIsSavingProjectName,
		setProjectBrowserOpen,
	} = project;
	const savingNameRef = useRef(false);
	// First save and rename can change the target path for the same queued project.
	const activeProjectRef = useRef({
		path: currentProjectPath,
		source: currentSourcePath,
		id: lastSavedSnapshot?.projectId ?? null,
	});
	useLayoutEffect(() => {
		const active = activeProjectRef.current;
		const id = lastSavedSnapshot?.projectId ?? null;
		if (active.path !== currentProjectPath || active.source !== currentSourcePath) {
			activeProjectRef.current = { path: currentProjectPath, source: currentSourcePath, id };
		} else if (id) {
			active.id = id;
		}
	}, [currentProjectPath, currentSourcePath, lastSavedSnapshot?.projectId]);
	const getProjectDataForSave = useCallback(
		(source: string, id: string | null) => {
			if (currentProjectSnapshot?.videoPath === source) {
				return id && currentProjectSnapshot.projectId !== id
					? { ...currentProjectSnapshot, projectId: id }
					: currentProjectSnapshot;
			}
			return createProjectData(source, currentPersistedEditorState, id);
		},
		[currentPersistedEditorState, currentProjectSnapshot],
	);
	const autosaveTimeoutRef = useRef<number | null>(null);
	const saveQueueRef = useRef<Promise<unknown>>(Promise.resolve());
	const clearPendingAutosave = useCallback(() => {
		if (autosaveTimeoutRef.current !== null) {
			window.clearTimeout(autosaveTimeoutRef.current);
			autosaveTimeoutRef.current = null;
		}
	}, []);
	const queueSave = useCallback(<T>(task: () => Promise<T>) => {
		const run = saveQueueRef.current.catch(() => undefined).then(task);
		saveQueueRef.current = run.catch(() => undefined);
		return run;
	}, []);
	const deleteProjectFiles = useCallback(
		(paths: string[]) => {
			return queueSave(async () => {
				// An in-flight save must finish before Trash, or it can recreate the file.
				const result = await window.electronAPI.trashProjectFiles(paths);
				const activePath = activeProjectRef.current.path;
				const currentProjectDeleted = Boolean(activePath && result.deleted.includes(activePath));
				if (currentProjectDeleted) {
					clearPendingAutosave();
					// Invalidate saves queued with the deleted project's source before React rerenders.
					activeProjectRef.current = { path: null, source: null, id: null };
				}
				return { ...result, currentProjectDeleted };
			});
		},
		[clearPendingAutosave, queueSave],
	);

	const saveProject = useCallback(
		async (forceSaveAs: boolean, options?: SaveProjectOptions) => {
			clearPendingAutosave();
			if (forceSaveAs)
				return openProjectSaveDialog(
					projectDisplayName || t("editor.project.untitledProject", "Untitled Project"),
				);
			const session = activeProjectRef.current;
			if (session.path !== currentProjectPath || session.source !== currentSourcePath) {
				return false;
			}
			return queueSave(async () => {
				if (activeProjectRef.current !== session) return false;
				if (!currentSourcePath) {
					if (!options?.silent)
						toast.error(t("editor.project.noVideoLoaded", "No video loaded"));
					return false;
				}
				const captureThumbnail = options?.captureThumbnail ?? true;
				const refreshLibrary = options?.refreshLibraryAfterSave ?? true;
				try {
					const projectData = getProjectDataForSave(currentSourcePath, session.id);
					const fileNameBase =
						currentSourcePath
							.split(/[\\/]/)
							.pop()
							?.replace(/\.[^.]+$/, "") || `project-${Date.now()}`;
					const thumbnail = captureThumbnail ? await captureCover() : undefined;
					if (activeProjectRef.current !== session) return false;
					const targetPath = session.path;
					const result = !targetPath
						? await window.electronAPI.createProjectFile(projectData, thumbnail)
						: await window.electronAPI.saveProjectFile(
								projectData,
								fileNameBase,
								targetPath,
								thumbnail,
							);
					if (result.canceled) {
						if (!options?.silent)
							toast.info(t("editor.project.saveCanceled", "Project save canceled"));
						return false;
					}
					if (!result.success) {
						toast.error(
							result.message ||
								t("editor.project.saveFailed", "Failed to save project"),
						);
						return false;
					}

					if (activeProjectRef.current !== session) return true;
					if (result.warning && !options?.silent) toast.warning(result.warning);
					session.id = result.projectId ?? projectData.projectId ?? null;
					if (result.path) {
						session.path = result.path;
						setCurrentProjectPath(result.path);
					}
					setLastSavedSnapshot(
						cloneStructured(
							createProjectData(projectData.videoPath, projectData.editor, session.id),
						),
					);
					if (refreshLibrary) await refreshProjectLibrary();

					return true;
				} catch (error) {
					toast.error(
						t("editor.project.saveError", "Could not save project: {{error}}", {
							error: getErrorMessage(error),
						}),
					);
					return false;
				}
			});
		},
		[
			clearPendingAutosave,
			queueSave,
			currentProjectPath,
			currentSourcePath,
			getProjectDataForSave,
			setCurrentProjectPath,
			setLastSavedSnapshot,
			openProjectSaveDialog,
			projectDisplayName,
			captureCover,
			refreshProjectLibrary,
			t,
		],
	);

	useEffect(() => {
		window.electronAPI.setHasUnsavedChanges(hasUnsavedChanges);
	}, [hasUnsavedChanges]);
	useEffect(
		() => window.electronAPI.onRequestSaveBeforeClose(() => saveProject(false)),
		[saveProject],
	);
	useEffect(() => {
		if (project.loading || !currentSourcePath || !hasUnsavedChanges) {
			clearPendingAutosave();
			return;
		}
		autosaveTimeoutRef.current = window.setTimeout(() => {
			autosaveTimeoutRef.current = null;
			void saveProject(false, {
				silent: true,
				refreshLibraryAfterSave: false,
				captureThumbnail: false,
			});
		}, PROJECT_AUTOSAVE_DELAY_MS);
		return clearPendingAutosave;
	}, [clearPendingAutosave, hasUnsavedChanges, saveProject, project.loading, currentSourcePath]);
	useEffect(() => clearPendingAutosave, [clearPendingAutosave]);

	const saveProjectWithName = useCallback(
		async (name: string, mode: "rename" | "copy" = "rename") => {
			const trimmedName = name.trim();
			if (!trimmedName) {
				toast.error(t("editor.project.nameRequired", "Project name is required"));
				return false;
			}
			if (!currentSourcePath) {
				toast.error(t("editor.project.noVideoLoaded", "No video loaded"));
				return false;
			}
			clearPendingAutosave();
			const session = activeProjectRef.current;
			if (session.path !== currentProjectPath || session.source !== currentSourcePath) {
				return false;
			}
			return queueSave(async () => {
				if (activeProjectRef.current !== session) return false;
				const projectData = getProjectDataForSave(currentSourcePath, session.id);
				const thumbnail = await captureCover();
				if (activeProjectRef.current !== session) return false;
				const previousPath = session.path;
				const result = await window.electronAPI.saveProjectFileNamed(
					projectData,
					trimmedName,
					thumbnail,
					mode,
					previousPath,
				);
				if (result.canceled) {
					toast.info(t("editor.project.saveCanceled", "Project save canceled"));
					return false;
				}
				if (!result.success) {
					toast.error(
						result.message || t("editor.project.saveFailed", "Failed to save project"),
					);
					return false;
				}
				if (result.warning) toast.warning(result.warning);
				if (
					mode === "rename" &&
					previousPath &&
					result.path &&
					previousPath !== result.path
				) {
					try {
						moveProjectFolderReferences(previousPath, result.path);
						moveProjectShareLink(previousPath, result.path);
					} catch {
						toast.error(
							t(
								"editor.project.renamePreferencesFailed",
								"Project renamed, but library preferences could not be updated",
							),
						);
					}
				}
				if (activeProjectRef.current !== session) return true;
				const projectId = result.projectId ?? projectData.projectId ?? null;
				if (result.path) {
					if (mode === "copy" && previousPath !== result.path) {
						activeProjectRef.current = {
							path: result.path,
							source: currentSourcePath,
							id: projectId,
						};
					} else {
						session.path = result.path;
						session.id = projectId;
					}
					setCurrentProjectPath(result.path);
				}
				setLastSavedSnapshot(
					cloneStructured(
						createProjectData(
							projectData.videoPath,
							projectData.editor,
							projectId,
						),
					),
				);
				await refreshProjectLibrary();

				return true;
			});
		},
		[
			clearPendingAutosave,
			queueSave,
			currentProjectPath,
			currentSourcePath,
			getProjectDataForSave,
			setCurrentProjectPath,
			setLastSavedSnapshot,
			captureCover,
			refreshProjectLibrary,
			t,
		],
	);

	const handleProjectSaveDialogSubmit = useCallback(
		async (event?: React.FormEvent<HTMLFormElement>) => {
			event?.preventDefault();
			const name = projectSaveDialogDraft.trim();
			if (!name) {
				toast.error(t("editor.project.nameRequired", "Project name is required"));
				projectSaveDialogInputRef.current?.focus();
				return;
			}
			setIsSavingProjectDialog(true);
			let saved = false;
			try {
				saved = await saveProjectWithName(name, "copy");
			} catch (error) {
				toast.error(getErrorMessage(error));
			} finally {
				setIsSavingProjectDialog(false);
			}
			if (saved) resolveProjectSaveDialog(true);
			else {
				projectSaveDialogInputRef.current?.focus();
				projectSaveDialogInputRef.current?.select();
			}
		},
		[
			projectSaveDialogDraft,
			setIsSavingProjectDialog,
			projectSaveDialogInputRef,
			resolveProjectSaveDialog,
			saveProjectWithName,
			t,
		],
	);

	const closeProjectNameEditor = useCallback(() => {
		setProjectNameDraft(projectDisplayName);
		setIsEditingProjectName(false);
	}, [setProjectNameDraft, setIsEditingProjectName, projectDisplayName]);
	const handleProjectNameSubmit = useCallback(
		async (event?: React.FormEvent<HTMLFormElement>) => {
			event?.preventDefault();
			const name = projectNameDraft.trim();
			if (savingNameRef.current) return;
			if (!name || name === projectDisplayName) return closeProjectNameEditor();
			savingNameRef.current = true;
			setIsSavingProjectName(true);
			let saved = false;
			try {
				saved = await saveProjectWithName(name, "rename");
			} catch (error) {
				toast.error(getErrorMessage(error));
			} finally {
				setIsSavingProjectName(false);
				savingNameRef.current = false;
			}
			if (saved) setIsEditingProjectName(false);
			else {
				projectNameInputRef.current?.focus();
				projectNameInputRef.current?.select();
			}
		},
		[
			projectNameDraft,
			projectDisplayName,
			setIsSavingProjectName,
			setIsEditingProjectName,
			projectNameInputRef,
			closeProjectNameEditor,
			saveProjectWithName,
		],
	);
	const handleSaveProject = useCallback(() => saveProject(false), [saveProject]);
	const handleSaveProjectAs = useCallback(async () => {
		if (await saveProject(true)) setProjectBrowserOpen(false);
	}, [saveProject, setProjectBrowserOpen]);

	return {
		deleteProjectFiles,
		saveProject,
		handleSaveProject,
		handleSaveProjectAs,
		handleProjectSaveDialogSubmit,
		closeProjectNameEditor,
		handleProjectNameSubmit,
	};
}
