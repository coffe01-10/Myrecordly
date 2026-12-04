import { session, type Session, type WebContents } from "electron";

const websiteSessions = new WeakSet<Session>();

export function cloudWebsiteSession(id: string) {
	const partition = session.fromPartition(`persist:${id}`);
	websiteSessions.add(partition);
	return partition;
}

export function isCloudWebsiteSession(partition: Session) {
	return websiteSessions.has(partition);
}

function isAllowedCloudWebsiteUrl(rawUrl: string): boolean {
	if (rawUrl === "about:blank") return true;
	try {
		const parsed = new URL(rawUrl);
		return parsed.protocol === "https:" || parsed.protocol === "blob:";
	} catch {
		return false;
	}
}

export function configureCloudWebsite(contents: WebContents) {
	contents.setWindowOpenHandler(({ url }) => {
		if (!isAllowedCloudWebsiteUrl(url)) return { action: "deny" };
		// Keep window.opener and the account's cookies for popup login callbacks.
		return {
			action: "allow",
			overrideBrowserWindowOptions: {
				autoHideMenuBar: true,
				webPreferences: {
					session: contents.session,
					sandbox: true,
					contextIsolation: true,
					nodeIntegration: false,
				},
			},
		};
	});
	// 安全加固：阻止网盘网页顶级导航或重定向到 file:// 或本地 loopback 端口
	const blockUnsafeNavigation = (event: Electron.Event, targetUrl: string) => {
		if (!isAllowedCloudWebsiteUrl(targetUrl)) {
			event.preventDefault();
		}
	};
	contents.on("will-navigate", blockUnsafeNavigation);
	contents.on("will-redirect", blockUnsafeNavigation);
	contents.on("did-create-window", (child) => configureCloudWebsite(child.webContents));
}
