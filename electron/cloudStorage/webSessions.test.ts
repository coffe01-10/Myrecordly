import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { expect, it, vi } from "vitest";

vi.mock("electron", () => ({ session: {} }));
import { configureCloudWebsite } from "./webSessions";

function website(session: object) {
	const contents = Object.assign(new EventEmitter(), {
		session,
		setWindowOpenHandler: vi.fn(),
		loadURL: vi.fn(),
	});
	configureCloudWebsite(contents as unknown as WebContents);
	return contents;
}

it("keeps login popups and blank callback windows in the original account session", () => {
	const session = {};
	const parent = website(session);
	const handler = parent.setWindowOpenHandler.mock.calls[0][0];
	for (const url of [
		"https://example.test/login",
		"about:blank",
		"blob:https://example.test/video",
	]) {
		expect(handler({ url })).toMatchObject({
			action: "allow",
			overrideBrowserWindowOptions: {
				webPreferences: {
					session,
					sandbox: true,
					contextIsolation: true,
					nodeIntegration: false,
				},
			},
		});
	}
	expect(parent.loadURL).not.toHaveBeenCalled();
	expect(handler({ url: "file:///C:/private.txt" })).toEqual({ action: "deny" });
});

it("lets a login popup open its own callback window with the same session", () => {
	const session = {};
	const parent = website(session);
	const child = Object.assign(new EventEmitter(), { session, setWindowOpenHandler: vi.fn() });
	parent.emit("did-create-window", { webContents: child });
	const handler = child.setWindowOpenHandler.mock.calls[0][0];
	expect(
		handler({ url: "about:blank" }).overrideBrowserWindowOptions.webPreferences.session,
	).toBe(session);
});

it("blocks unsafe navigation/redirects and malformed popup URLs without throwing", () => {
	const parent = website({});
	const handler = parent.setWindowOpenHandler.mock.calls[0][0];
	expect(handler({ url: "not a valid url" })).toEqual({ action: "deny" });
	expect(handler({ url: "http://127.0.0.1:43123/video?path=secret" })).toEqual({ action: "deny" });

	const blockedEvent = { preventDefault: vi.fn() };
	parent.emit("will-navigate", blockedEvent, "http://127.0.0.1:43123/video");
	expect(blockedEvent.preventDefault).toHaveBeenCalledTimes(1);

	const allowedEvent = { preventDefault: vi.fn() };
	parent.emit("will-redirect", allowedEvent, "https://example.test/oauth/done");
	expect(allowedEvent.preventDefault).not.toHaveBeenCalled();
});
