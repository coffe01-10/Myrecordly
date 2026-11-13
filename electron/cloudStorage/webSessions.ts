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

export function configureCloudWebsite(contents: WebContents) {
	contents.setWindowOpenHandler(({ url }) => {
		const protocol = new URL(url).protocol;
		if (protocol !== "https:" && protocol !== "blob:" && url !== "about:blank")
			return { action: "deny" };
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
	contents.on("did-create-window", (child) => configureCloudWebsite(child.webContents));
}
