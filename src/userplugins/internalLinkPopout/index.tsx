/*
 * Vencord, a Discord modification
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { getIntlMessageFromHash } from "@utils/discord";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { extractAndLoadChunksLazy, findComponentByCodeLazy, findModuleId, wreq } from "@webpack";
import { GuildChannelStore, PopoutActions, PopoutWindowStore, React } from "@webpack/common";

const Native = VencordNative.pluginHelpers.InternalLinkPopout as PluginNative<typeof import("./native")>;

const settings = definePluginSettings({
    middleClick: {
        type: OptionType.BOOLEAN,
        description: "Open popouts on middle click",
        default: true
    },
    ctrlClick: {
        type: OptionType.BOOLEAN,
        description: "Open popouts on Ctrl/Cmd + click",
        default: true
    }
});

const PopoutWindow = findComponentByCodeLazy("Missing guestWindow reference");
const ChannelView = findComponentByCodeLazy("channelViewSource", "closeChannelSidebar");
const GuildSidebar = findComponentByCodeLazy("favorite-guild-header-context");

const loadPopoutChunks = extractAndLoadChunksLazy(['name:"PopoutWindowChannelCall"']);
const loadGuildSidebarChunks = extractAndLoadChunksLazy(['name:"GuildSidebar"']);

const STYLE_ID = "vencord-internal-link-popout";
const DRAG_CSS = `
[data-vencord-server-sidebar] > nav {
    min-width: 0;
    width: 100%;
}

[data-vencord-popout] section:has(> [class*="upperContainer_"]) {
    -webkit-app-region: drag;
}

[data-vencord-popout] section:has(> [class*="upperContainer_"]) a,
[data-vencord-popout] section:has(> [class*="upperContainer_"]) button,
[data-vencord-popout] section:has(> [class*="upperContainer_"]) input,
[data-vencord-popout] section:has(> [class*="upperContainer_"]) [class*="toolbar_"],
[data-vencord-popout] section:has(> [class*="upperContainer_"]) [role="button"] {
    -webkit-app-region: no-drag;
}
`;

interface PopoutTarget {
    guildId?: string;
    channelId: string;
    withSidebar: boolean;
}

function ServerSidebar({ guildId, channelId }: { guildId: string; channelId: string; }) {
    const drag = React.useRef<{ x: number; width: number; } | null>(null);
    const [width, setWidth] = React.useState(() => {
        const normalWidth = document.querySelector('[class*="sidebarList_"]')?.getBoundingClientRect().width;
        return Math.min(356, Math.max(188, normalWidth || 268));
    });

    return (
        <div data-vencord-server-sidebar style={{ width, flex: "0 0 auto", position: "relative", display: "flex", minWidth: 188, maxWidth: 356 }}>
            <GuildSidebar guildId={guildId} selectedChannelId={channelId} />
            <div
                role="separator"
                tabIndex={0}
                aria-label="Resize channel list"
                aria-orientation="vertical"
                aria-valuenow={width}
                aria-valuemin={188}
                aria-valuemax={356}
                onPointerDown={e => {
                    if (e.button !== 0) return;
                    e.preventDefault();
                    drag.current = { x: e.clientX, width };
                    e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={e => {
                    if (!drag.current) return;
                    setWidth(Math.min(356, Math.max(188, drag.current.width + e.clientX - drag.current.x)));
                }}
                onPointerUp={e => {
                    drag.current = null;
                    e.currentTarget.releasePointerCapture(e.pointerId);
                }}
                onLostPointerCapture={() => { drag.current = null; }}
                onKeyDown={e => {
                    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                    e.preventDefault();
                    setWidth(w => Math.min(356, Math.max(188, w + (e.key === "ArrowRight" ? 10 : -10))));
                }}
                style={{ position: "absolute", right: -3, top: 0, bottom: 0, width: 6, cursor: "col-resize", zIndex: 10 }}
            />
        </div>
    );
}

function usePopoutStyle(windowKey: string) {
    React.useEffect(() => {
        const doc = PopoutWindowStore?.getWindow(windowKey)?.document;
        if (!doc || doc.getElementById(STYLE_ID)) return;

        const style = doc.createElement("style");
        style.id = STYLE_ID;
        style.textContent = DRAG_CSS;
        doc.head.appendChild(style);
    }, [windowKey]);
}

function PopoutContent({ windowKey, target }: { windowKey: string; target: PopoutTarget; }) {
    usePopoutStyle(windowKey);
    const [channelId, setChannelId] = React.useState(target.channelId);

    const Shell = PopoutWindow.$$vencordGetWrappedComponent();
    function closeFromHeader(e: React.MouseEvent | React.KeyboardEvent) {
        const button = (e.target as Element).closest('section:has(> [class*="upperContainer_"]) [class*="toolbar_"] [role="button"]');
        if (button?.getAttribute("aria-label") !== getIntlMessageFromHash("cpT0Cq")) return false;
        e.preventDefault();
        e.stopPropagation();
        PopoutActions.close(windowKey);
        return true;
    }

    const content = (
        <div
            data-vencord-popout
            onAuxClickCapture={e => onClick(e.nativeEvent)}
            onClickCapture={e => {
                if (e.ctrlKey || e.metaKey) {
                    onClick(e.nativeEvent);
                    return;
                }
                if (closeFromHeader(e)) return;
                if (!target.withSidebar || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
                const href = (e.target as Element).closest("a[href]")?.getAttribute("href");
                const next = href && parseTarget(href);
                if (!next || next.guildId !== target.guildId) return;
                e.preventDefault();
                e.stopPropagation();
                setChannelId(next.channelId);
            }}
            onKeyDownCapture={e => {
                if (e.key === "Enter" || e.key === " ") closeFromHeader(e);
            }}
            style={{ display: "flex", width: "100%", height: "100%", overflow: "hidden" }}
        >
            {target.withSidebar && target.guildId && (
                <ServerSidebar guildId={target.guildId} channelId={channelId} />
            )}
            <div style={{ display: "flex", flex: "1 1 auto", flexDirection: "column", minWidth: 0, height: "100%" }}>
                <ChannelView channelId={channelId} baseChannelId={channelId} />
            </div>
        </div>
    );

    return Shell
        ? <Shell windowKey={windowKey} withTitleBar={false}>{content}</Shell>
        : content;
}

function parseTarget(href: string): PopoutTarget | null {
    let url: URL;
    try {
        url = new URL(href, window.location.origin);
    } catch {
        return null;
    }

    if (url.origin !== window.location.origin) return null;

    const [, guildOrMe, channelId] = /^\/channels\/([^/]+)(?:\/([^/]+))?\/?$/.exec(url.pathname) ?? [];
    if (!guildOrMe) return null;

    if (guildOrMe === "@me") {
        return channelId ? { channelId, withSidebar: false } : null;
    }

    if (!channelId) {
        const defaultChannel = GuildChannelStore.getDefaultChannel(guildOrMe);
        return defaultChannel ? { guildId: guildOrMe, channelId: defaultChannel.id, withSidebar: true } : null;
    }

    return { guildId: guildOrMe, channelId, withSidebar: false };
}

async function openPopout(target: PopoutTarget) {
    const key = `VENCORD_CHANNEL_POPOUT_${target.guildId ?? "dm"}_${target.withSidebar ? "server" : target.channelId}`;

    try {
        await Promise.all([
            loadPopoutChunks(),
            target.withSidebar ? loadGuildSidebarChunks() : undefined
        ]);
        const channelViewId = findModuleId("channelViewSource", "closeChannelSidebar");
        if (channelViewId == null) return;
        wreq(channelViewId);
    } catch (e) {
        console.error("[InternalLinkPopout] Failed to load popout modules", e);
    }

    PopoutActions.open(key, windowKey => (
        <PopoutContent windowKey={windowKey} target={target} />
    ), {
        defaultWidth: 900,
        defaultHeight: 640,
        frame: false
    });
}

function onClick(e: MouseEvent) {
    if (e.shiftKey || e.altKey) return;

    const middleClick = e.type === "auxclick" && e.button === 1;
    const ctrlClick = e.type === "click" && e.button === 0 && (e.ctrlKey || e.metaKey);

    if (middleClick && !settings.store.middleClick) return;
    if (ctrlClick && !settings.store.ctrlClick) return;
    if (!middleClick && !ctrlClick) return;

    const element = e.target as Element | null;
    const guildItem = element?.closest?.('[data-list-item-id^="guildsnav___"]');
    const guildId = guildItem?.getAttribute("data-list-item-id")?.match(/^guildsnav___(\d+)$/)?.[1];
    const anchor = element?.closest?.("a[href]");
    const href = guildId ? `/channels/${guildId}` : anchor?.getAttribute("href");
    if (!href) return;

    const target = parseTarget(href);
    if (!target) return;

    e.preventDefault();
    e.stopPropagation();

    void openPopout(target);
}

export default definePlugin({
    name: "InternalLinkPopout",
    description: "Open channels, servers and DMs in a popout window when middle clicking or Ctrl clicking internal links",
    authors: [{ name: "eva", id: 0n }],
    enabledByDefault: true,
    settings,

    openLink(href: string) {
        const target = parseTarget(href);
        if (target) return openPopout(target);
    },

    start() {
        void Native.setEnabled(true);
        document.addEventListener("auxclick", onClick, true);
        document.addEventListener("click", onClick, true);
    },

    stop() {
        void Native.setEnabled(false);
        document.removeEventListener("auxclick", onClick, true);
        document.removeEventListener("click", onClick, true);
    }
});
