import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { app, safeStorage } from "electron";
import { USER_DATA_PATH } from "../appPaths";
import { configureRemote } from "./configureRemote";
import {
	cloudProviders,
	type CloudAccount,
	type CloudEntry,
	type CloudProvider,
} from "../../src/types/cloudStorage";

const SESSION_ACCOUNT_PREFIX = "cloud_session_";

export function cloudRuntimePath() {
	const base = app.getAppPath().replace(/app\.asar$/, "app.asar.unpacked");
	return path.join(
		base,
		"electron/native/bin",
		`${process.platform}-${process.arch}`,
		process.platform === "win32" ? "rclone.exe" : "rclone",
	);
}
export class CloudStorage {
	private directory = path.join(USER_DATA_PATH, "cloud-storage");
	private config = path.join(this.directory, "accounts.conf");
	private accounts: CloudAccount[] = [];
	private password = "";
	private initialized?: Promise<void>;
	private queue: Promise<unknown> = Promise.resolve();
	private saves: Promise<void> = Promise.resolve();
	private keyUnavailable = false;
	private operations = new Set<{
		id: string;
		accountId?: string;
		controller: AbortController;
	}>();
	private authorizing?: CloudProvider;
	private authorizingStage?: "browser" | "drive";
	private sessionOnly = false;
	private loginCanceled = false;
	private openingWeb = new Map<CloudProvider, Promise<CloudAccount>>();
	constructor(private changed: () => void) {}
	private async initialize() {
		if (!this.initialized) {
			const loadPromise = (async () => {
				await fs.mkdir(this.directory, { recursive: true });
				try {
					this.accounts = JSON.parse(
						await fs.readFile(path.join(this.directory, "accounts.json"), "utf8"),
					);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			})();
			this.initialized = loadPromise.catch((error) => {
				this.initialized = undefined;
				throw error;
			});
		}
		await this.initialized;
	}
	private async unlock() {
		if (this.password) return;
		const keyPath = path.join(this.directory, "key.bin");
		const encrypted =
			safeStorage.isEncryptionAvailable() &&
			!(
				process.platform === "linux" &&
				safeStorage.getSelectedStorageBackend() === "basic_text"
			);
		if (encrypted) {
			try {
				this.password = safeStorage.decryptString(await fs.readFile(keyPath));
				this.keyUnavailable = false;
				return;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					this.keyUnavailable = true;
					throw new Error("无法解锁本机网盘会话，请移除全部直连账号后重新登录。");
				}
			}
		}
		this.sessionOnly = !encrypted;
		if (!encrypted) this.config = path.join(this.directory, `session-${randomUUID()}.conf`);
		try {
			await fs.writeFile(this.config, "", { mode: 0o600, flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			this.keyUnavailable = true;
			throw new Error("网盘密钥缺失。已有配置已保留，请恢复密钥或移除直连账号后重新登录。");
		}
		this.password = randomBytes(32).toString("base64url");
		try {
			await this.command(
				["config", "encryption", "set"],
				undefined,
				`${this.password}\n${this.password}\n`,
			);
			if (encrypted)
				await fs.writeFile(keyPath, safeStorage.encryptString(this.password), {
					mode: 0o600,
				});
		} catch (error) {
			this.password = "";
			await fs.rm(this.config, { force: true });
			throw error;
		}
	}
	private ordered<T>(run: () => Promise<T>): Promise<T> {
		const next = this.queue.then(run);
		this.queue = next.catch(() => undefined);
		return next;
	}
	private async runOperation<T>(
		id: string,
		accountId: string | undefined,
		run: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		const operation = { id, accountId, controller: new AbortController() };
		this.operations.add(operation);
		try {
			return await run(operation.controller.signal);
		} finally {
			this.operations.delete(operation);
		}
	}
	private command(args: string[], signal?: AbortSignal, input?: string): Promise<string> {
		return new Promise((resolve, reject) => {
			const child = spawn(cloudRuntimePath(), ["--config", this.config, ...args], {
				windowsHide: true,
				signal,
				env: { ...process.env, RCLONE_CONFIG_PASS: this.password },
				stdio: ["pipe", "pipe", "pipe"],
			});
			let stdout = "",
				stderr = "";
			child.stdout.on("data", (chunk) => {
				stdout += chunk.toString();
			});
			child.stderr.on("data", (chunk) => {
				stderr += chunk.toString();
			});
			child.stdin.end(input);
			let processError: Error | undefined;
			child.on("error", (error) => {
				processError = error;
			});
			child.on("close", (code) => {
				if (signal?.aborted) reject(new Error("操作已取消"));
				else if (processError) reject(processError);
				else if (code === 0) resolve(stdout);
				else reject(new Error(stderr.trim() || `网盘操作失败 (${code})`));
			});
		});
	}
	private async save() {
		const persistedAccounts = this.accounts.filter(
			(account) => account.mode === "web" || !account.id.startsWith(SESSION_ACCOUNT_PREFIX),
		);
		const contents = JSON.stringify(persistedAccounts, null, 2);
		const targetPath = path.join(this.directory, "accounts.json");
		const next = this.saves.then(async () => {
			const tempPath = `${targetPath}.${randomUUID()}.tmp`;
			try {
				await fs.writeFile(tempPath, contents);
				await fs.rename(tempPath, targetPath);
			} catch (error) {
				await fs.rm(tempPath, { force: true }).catch(() => undefined);
				throw error;
			}
		});
		this.saves = next.catch(() => undefined);
		await next;
		this.changed();
	}
	async state() {
		await this.initialize();
		const runtimeAvailable = await fs.access(cloudRuntimePath()).then(
			() => true,
			() => false,
		);
		return {
			accounts: this.accounts,
			authorizing: this.authorizing,
			authorizingStage: this.authorizingStage,
			runtimeAvailable,
			sessionOnly: this.sessionOnly,
		};
	}
	async connectWeb(
		provider: CloudProvider,
		open: (account: CloudAccount) => Promise<void>,
		newSession = false,
	) {
		await this.initialize();
		const definition = cloudProviders.find(
			(item) => item.id === provider && item.mode === "web",
		);
		if (!definition) throw new Error("不支持的网页登录服务");
		if (!newSession && this.openingWeb.has(provider)) return this.openingWeb.get(provider)!;
		const connection = (async () => {
			const existing =
				!newSession &&
				this.accounts.find((item) => item.provider === provider && item.mode === "web");
			if (existing) {
				await open(existing);
				return existing;
			}
			const count = this.accounts.filter((item) => item.provider === provider).length;
			const account: CloudAccount = {
				id: `cloud_${randomUUID().replace(/-/g, "")}`,
				provider,
				name: count ? `${definition.name} · ${count + 1}` : definition.name,
				mode: "web",
				connectedAt: new Date().toISOString(),
			};
			await open(account);
			this.accounts.push(account);
			await this.save();
			return account;
		})();
		if (newSession) return connection;
		this.openingWeb.set(provider, connection);
		try {
			return await connection;
		} finally {
			this.openingWeb.delete(provider);
		}
	}
	async connect(provider: CloudProvider) {
		await this.initialize();
		if (provider !== "onedrive" && provider !== "dropbox")
			throw new Error("请使用网盘的网页登录入口");
		if (this.authorizing) throw new Error("请先完成或取消当前浏览器授权");
		this.authorizing = provider;
		this.authorizingStage = "browser";
		this.loginCanceled = false;
		this.changed();
		return this.ordered(async () => {
			let account: CloudAccount | undefined;
			try {
				await this.unlock();
				if (this.loginCanceled) throw new Error("操作已取消");
				const prefix = this.sessionOnly ? SESSION_ACCOUNT_PREFIX : "cloud_";
				const accountId = `${prefix}${randomUUID().replace(/-/g, "")}`;
				account = {
					id: accountId,
					provider,
					name: provider === "onedrive" ? "OneDrive" : "Dropbox",
					mode: "oauth",
					connectedAt: new Date().toISOString(),
				};
				await this.runOperation("login", undefined, (signal) =>
					configureRemote(
						(args) => {
							signal.throwIfAborted();
							return this.command(args, signal);
						},
						accountId,
						provider,
						() => {
							if (this.authorizingStage === "browser") {
								this.authorizingStage = "drive";
								this.changed();
							}
						},
					),
				);
				if (this.loginCanceled) throw new Error("操作已取消");
				this.accounts.push(account);
				await this.save();
				return account;
			} catch (error) {
				if (account) {
					this.accounts = this.accounts.filter((entry) => entry !== account);
					await this.command(["config", "delete", account.id]).catch(() => undefined);
				}
				throw error;
			} finally {
				this.authorizing = undefined;
				this.authorizingStage = undefined;
				this.changed();
			}
		});
	}
	async rename(id: string, name: string) {
		await this.initialize();
		const account = this.accounts.find((item) => item.id === id);
		if (!account || !name.trim()) throw new Error("请输入账号名称");
		account.name = name.trim();
		await this.save();
	}
	async remove(id: string) {
		await this.initialize();
		this.cancel(id);
		return this.ordered(async () => {
			const account = this.accounts.find((item) => item.id === id);
			if (account?.mode === "oauth") {
				try {
					await this.unlock();
					await this.command(["config", "delete", id]);
				} catch (error) {
					// An OS keyring reset must not trap an unusable account in the UI.
					if (!this.keyUnavailable) throw error;
				}
			}
			this.accounts = this.accounts.filter((item) => item.id !== id);
			if (this.keyUnavailable && !this.accounts.some((item) => item.mode === "oauth")) {
				await fs.rm(this.config, { force: true });
				await fs.rm(path.join(this.directory, "key.bin"), { force: true });
				this.keyUnavailable = false;
			}
			await this.save();
		});
	}
	async getAccount(id: string) {
		await this.initialize();
		const account = this.accounts.find((item) => item.id === id);
		if (!account) throw new Error("网盘账号已移除，请重新选择");
		return account;
	}
	private remote(account: CloudAccount, relative: string) {
		// Dropbox's leading slash selects the account root, including team folders.
		const root = account.provider === "dropbox" ? "/" : "";
		return `${account.id}:${root}${path.posix.normalize(`/${relative}`).slice(1)}`;
	}
	private async prepareAccountOperation(id: string, signal: AbortSignal): Promise<CloudAccount> {
		const account = await this.ordered(async () => {
			signal.throwIfAborted();
			const account = await this.getAccount(id);
			await this.unlock();
			return account;
		});
		signal.throwIfAborted();
		return account;
	}
	async list(id: string, directory: string): Promise<CloudEntry[]> {
		return this.runOperation(randomUUID(), id, async (signal) => {
			const account = await this.prepareAccountOperation(id, signal);
			return JSON.parse(
				await this.command(
					["lsjson", this.remote(account, directory), "--max-depth", "1"],
					signal,
				),
			);
		});
	}
	async copy(
		id: string,
		remotePath: string,
		localPath: string,
		upload: boolean,
		operationId: string = randomUUID(),
	) {
		// 大文件传输脱离配置写队列，避免上传/下载 2GB 视频期间冻结所有账号的目录浏览
		return this.runOperation(operationId, id, async (signal) => {
			const account = await this.prepareAccountOperation(id, signal);
			const remote = this.remote(account, remotePath);
			await this.command(
				["copyto", "--", ...(upload ? [localPath, remote] : [remote, localPath])],
				signal,
			);
		});
	}
	cancel(id = "login") {
		if (id === "login") this.loginCanceled = true;
		for (const operation of this.operations) {
			if (operation.id === id || operation.accountId === id) {
				operation.controller.abort(new Error("操作已取消"));
			}
		}
	}
	async close() {
		this.loginCanceled = true;
		for (const { controller } of this.operations) controller.abort(new Error("操作已取消"));
		await this.queue;
		await this.saves;
		if (this.sessionOnly) await fs.rm(this.config, { force: true });
	}
}
