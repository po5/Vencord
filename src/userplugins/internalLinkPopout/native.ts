/*
 * Vencord, a Discord client mod
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { app, BrowserWindow, IpcMainInvokeEvent, WebContents } from "electron";

let enabled = false;
const installed = new WeakSet<WebContents>();
const popouts = new WeakMap<WebContents, Map<string, BrowserWindow>>();

function installHandler(contents: WebContents) {
    if (installed.has(contents)) return;
    installed.add(contents);
    const windows = new Map<string, BrowserWindow>();
    popouts.set(contents, windows);
    contents.on("did-create-window", (window, details) => {
        if (!details.frameName.startsWith("VENCORD_CHANNEL_POPOUT_")) return;
        windows.set(details.frameName, window);
        window.once("closed", () => windows.delete(details.frameName));
    });

    const setHandler = contents.setWindowOpenHandler.bind(contents);
    contents.setWindowOpenHandler = handler => setHandler(details => {
        const target = new URL(details.url, "https://discord.com");
        if (enabled
            && /^https:\/\/(?:canary\.|ptb\.)?discord\.com$/.test(target.origin)
            && target.pathname === "/popout") {
            return {
                action: "allow",
                overrideBrowserWindowOptions: details.frameName.startsWith("VENCORD_CHANNEL_POPOUT_")
                    ? { show: false, webPreferences: { backgroundThrottling: false } }
                    : undefined
            };
        }
        if (enabled
            && /^https:\/\/(?:canary\.|ptb\.)?discord\.com$/.test(target.origin)
            && /^\/channels\//.test(target.pathname)) {
            void contents.executeJavaScript(`Vencord.Plugins.plugins.InternalLinkPopout.openLink(${JSON.stringify(details.url)})`);
            return { action: "deny" };
        }
        return handler(details);
    });
}

// Capture Discord's handler before it is registered, rather than after renderer startup.
app.on("web-contents-created", (_event, contents) => installHandler(contents));

export function setEnabled(_event: IpcMainInvokeEvent, value: boolean) {
    enabled = value;
}

export function showPopout(event: IpcMainInvokeEvent, windowKey: string) {
    const window = popouts.get(event.sender)?.get(windowKey);
    if (window && !window.isDestroyed()) window.show();
}
