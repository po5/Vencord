/*
 * Vencord, a Discord client mod
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { app, IpcMainInvokeEvent, WebContents } from "electron";

let enabled = false;
const installed = new WeakSet<WebContents>();

function installHandler(contents: WebContents) {
    if (installed.has(contents)) return;
    installed.add(contents);

    const setHandler = contents.setWindowOpenHandler.bind(contents);
    contents.setWindowOpenHandler = handler => setHandler(details => {
        const target = new URL(details.url, "https://discord.com");
        if (enabled
            && /^https:\/\/(?:canary\.|ptb\.)?discord\.com$/.test(target.origin)
            && target.pathname === "/popout") {
            return { action: "allow" };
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
