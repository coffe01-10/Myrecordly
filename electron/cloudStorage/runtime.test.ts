import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	root: "",
	appPath: process.cwd(),
	encryptionAvailable: true,
	spawn: vi.fn(),
}));
vi.mock("electron", () => ({
	app: { getAppPath: () => fixture.appPath },
	safeStorage: {
		isEncryptionAvailable: () => fixture.encryptionAvailable,
		getSelectedStorageBackend: () => "kwallet",
		encryptString: (value: string) => Buffer.from(value),
		decryptString: (value: Buffer) => value.toString(),
	},
}));
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: (...args: Parameters<typeof actual.spawn>) =>
			fixture.spawn(...args) ?? actual.spawn(...args),
	};
});
vi.mock("../appPaths", () => ({
	get USER_DATA_PATH() {
		return fixture.root;
	},
}));
import { CloudStorage, cloudRuntimePath } from "./runtime";
const run = promisify(execFile);
beforeEach(async () => {
	fixture.root = await fs.mkdtemp(path.join(os.tmpdir(), "recordly-cloud-storage-"));
	fixture.appPath = process.cwd();
	fixture.encryptionAvailable = true;
	fixture.spawn.mockReset();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(fixture.root, { recursive: true, force: true });
});

function fakeRuntimeChild(signal?: AbortSignal) {
	const child = Object.assign(new EventEmitter(), {
		stdout: new EventEmitter(),
		stderr: new EventEmitter(),
		stdin: { end: vi.fn() },
	});
	signal?.addEventListener("abort", () => child.emit("close", 1), { once: true });
	return child;
}

it("retries loading accounts after a transient read error", async () => {
	const read = vi.spyOn(fs, "readFile").mockRejectedValueOnce(
		Object.assign(new Error("accounts file is temporarily busy"), { code: "EBUSY" }),
	);
	const storage = new CloudStorage(() => {});
	await expect(storage.state()).rejects.toThrow("temporarily busy");
	await expect(storage.state()).resolves.toMatchObject({ accounts: [] });
	expect(read).toHaveBeenCalledTimes(2);
});

it("keeps new session-only accounts in memory and preserves existing accounts on disk", async () => {
	fixture.encryptionAvailable = false;
	const directory = path.join(fixture.root, "cloud-storage");
	const existing = { id: "old", mode: "oauth", provider: "onedrive" };
	await fs.mkdir(directory);
	await fs.writeFile(path.join(directory, "accounts.json"), JSON.stringify([existing]));
	fixture.spawn.mockImplementation((_file, _args, options) => {
		const child = fakeRuntimeChild(options.signal);
		queueMicrotask(() => {
			child.stdout.emit("data", "null");
			child.emit("close", 0);
		});
		return child;
	});

	const storage = new CloudStorage(() => {});
	try {
		const session = await storage.connect("dropbox");
		const website = await storage.connectWeb("baidu", async () => {});
		await storage.rename(session.id, "Temporary Dropbox");
		expect((await storage.state()).accounts).toEqual([
			existing, { ...session, name: "Temporary Dropbox" }, website,
		]);
		expect((await new CloudStorage(() => {}).state()).accounts).toEqual([existing, website]);
	} finally {
		await storage.close();
	}
});

it("cancels by operation ID or by account ID, including a queued transfer", async () => {
	const directory = path.join(fixture.root, "cloud-storage");
	await fs.mkdir(directory);
	await fs.writeFile(path.join(directory, "key.bin"), "test-password");
	await fs.writeFile(path.join(directory, "accounts.json"), JSON.stringify([
		{ id: "account", mode: "oauth", provider: "dropbox" },
	]));
	fixture.spawn.mockImplementation((_file, _args, options) => fakeRuntimeChild(options.signal));
	const storage = new CloudStorage(() => {});

	const queued = storage.copy("account", "queued.mp4", "local.mp4", false, "queued");
	storage.cancel("queued");
	await expect(queued).rejects.toThrow("操作已取消");
	expect(fixture.spawn).not.toHaveBeenCalled();

	const uploading = storage.copy("account", "upload.mp4", "local.mp4", true);
	const listing = storage.list("account", "");
	const importing = storage.copy("account", "import.mp4", "local.mp4", false, "import");
	const rejected = Promise.allSettled([uploading, listing, importing]);
	await vi.waitFor(() => expect(fixture.spawn).toHaveBeenCalledTimes(3));
	const importingCall = fixture.spawn.mock.calls.find(([, args]) => args.includes("account:/import.mp4"));
	storage.cancel("import");
	expect(importingCall?.[2].signal.aborted).toBe(true);
	expect(fixture.spawn.mock.calls.filter(([, , { signal }]) => signal.aborted)).toHaveLength(1);
	storage.cancel("account");
	expect((await rejected).map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
});

it("reuses website sessions, creates another only on request, and saves only after opening", async () => {
	const storage = new CloudStorage(() => {});
	const first = await storage.connectWeb("baidu", async () => {});
	expect((await storage.connectWeb("baidu", async () => {})).id).toBe(first.id);
	const second = await storage.connectWeb("baidu", async () => {}, true);
	await expect(
		storage.connectWeb("quark", async () => {
			throw new Error("ERR_FAILED");
		}),
	).rejects.toThrow("ERR_FAILED");
	expect((await storage.state()).accounts).toHaveLength(2);
	expect(first.id).not.toBe(second.id);
	await storage.rename(first.id, "工作资料");
	await storage.remove(second.id);
	const reopened = new CloudStorage(() => {});
	expect((await reopened.state()).accounts).toEqual([{ ...first, name: "工作资料" }]);
});

it("clears authorizing after a missing runtime so another provider can still be added", async () => {
	fixture.appPath = path.join(fixture.root, "no-runtime");
	const storage = new CloudStorage(() => {});
	await expect(storage.connect("dropbox")).rejects.toBeDefined();
	expect((await storage.state()).authorizing).toBeUndefined();
	expect((await storage.connectWeb("quark", async () => {})).mode).toBe("web");
});

it("preserves an existing config when its key is missing until the last direct account is explicitly removed", async () => {
	const dir = path.join(fixture.root, "cloud-storage");
	const config = path.join(dir, "accounts.conf");
	await fs.mkdir(dir);
	await fs.writeFile(config, "RCLONE_ENCRYPT_V0:original encrypted data");
	await fs.writeFile(
		path.join(dir, "accounts.json"),
		JSON.stringify([
			{ id: "old", mode: "oauth", provider: "onedrive" },
			{ id: "other", mode: "oauth", provider: "dropbox" },
		]),
	);
	const storage = new CloudStorage(() => {});
	await expect(storage.connect("dropbox")).rejects.toThrow("密钥缺失");
	await storage.remove("old");
	expect(await fs.readFile(config, "utf8")).toBe("RCLONE_ENCRYPT_V0:original encrypted data");
	expect(existsSync(path.join(dir, "key.bin"))).toBe(false);
	await storage.remove("other");
	expect(existsSync(config)).toBe(false);
});

it.skipIf(!existsSync(cloudRuntimePath()))(
	"uses the real runtime with encrypted config for listing, uploading and account removal",
	async () => {
		const directory = path.join(fixture.root, "cloud-storage"),
			remote = path.join(fixture.root, "remote");
		await fs.mkdir(directory);
		await fs.mkdir(remote);
		const config = path.join(directory, "accounts.conf");
		const password = "local-fixture-password";
		await fs.writeFile(config, `[fixture]\ntype = alias\nremote = ${remote}\n`);
		await fs.writeFile(path.join(directory, "key.bin"), password);
		await fs.writeFile(
			path.join(directory, "accounts.json"),
			JSON.stringify([
				{
					id: "fixture",
					provider: "dropbox",
					mode: "oauth",
					name: "Fixture",
					connectedAt: "",
				},
			]),
		);
		await new Promise<void>((resolve, reject) => {
			const child = execFile(
				cloudRuntimePath(),
				["config", "encryption", "set", "--config", config],
				{ windowsHide: true },
				(error) => (error ? reject(error) : resolve()),
			);
			child.stdin!.end(`${password}\n${password}\n`);
		});
		await fs.writeFile(path.join(remote, "existing.txt"), "previous");
		const local = path.join(fixture.root, "new.txt");
		await fs.writeFile(local, "new content");
		const storage = new CloudStorage(() => {});
		expect((await storage.list("fixture", "")).map((file) => file.Name)).toEqual([
			"existing.txt",
		]);
		await storage.copy("fixture", "nested/new.txt", local, true);
		expect(await fs.readFile(path.join(remote, "nested/new.txt"), "utf8")).toBe("new content");
		await storage.copy("fixture", "existing.txt", local, true);
		expect(await fs.readFile(path.join(remote, "existing.txt"), "utf8")).toBe("new content");
		expect(await fs.readFile(config, "utf8")).toContain("RCLONE_ENCRYPT_V0");
		await storage.remove("fixture");
		const remotes = await run(cloudRuntimePath(), ["listremotes", "--config", config], {
			env: { ...process.env, RCLONE_CONFIG_PASS: password },
			windowsHide: true,
		});
		expect(remotes.stdout.trim()).toBe("");
	},
	30_000,
);
