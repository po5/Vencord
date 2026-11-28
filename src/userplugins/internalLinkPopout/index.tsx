/*
 * Vencord, a Discord modification
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { getIntlMessageFromHash } from "@utils/discord";
import { makeLazy } from "@utils/lazy";
import { canonicalizeMatch } from "@utils/patches";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { DefaultExtractAndLoadChunksRegex, extractAndLoadChunksLazy, filters, findByPropsLazy, findComponentByCodeLazy, findModuleId, mapMangledModuleLazy, wreq } from "@webpack";
import { ChannelStore, GuildChannelStore, GuildStore, PopoutActions, PopoutWindowStore, React, useStateFromStores, UserStore } from "@webpack/common";

import { captureQuickSwitcher, handleQuickSwitcherMouse, openQuickSwitcher } from "./quickSwitcher";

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
const ChannelView = findComponentByCodeLazy("providedChannel:", "hideThreadCallUI");
const GuildSidebar = findComponentByCodeLazy("favorite-guild-header-context");
const ChannelSectionActions = findByPropsLazy("toggleMembersSection");
const MessageManager = findByPropsLazy("fetchMessages", "loadSelectedChannelIfNecessary");
const HeaderBar = findByPropsLazy("Icon", "ChannelIcon", "Title");
const Icons = findByPropsLazy("XSmallIcon");
const WindowContext = mapMangledModuleLazy(["windowDispatch", "getLastFocusedWindowId"], {
    Context: filters.byProps("Provider", "Consumer"),
    getFocused: filters.byCode("getFocusedWindowId", "getLastFocusedWindowId")
}, true);
const ModalState = mapMangledModuleLazy(/doesTopModalAllowNavigation:function\(\)\{/, {
    store: filters.byProps("getState", "setState", "subscribe")
}, true);
let modalContextKeys: string[] = [];
let modalEventWindow: Window | null = null;
let removeMainModalEvents: (() => void) | undefined;
const popoutNavigation = new Map<string, (channelId: string) => void>();

function listenForModalEvents(doc: Document) {
    const recordWindow = () => { modalEventWindow = doc.defaultView; };
    const events = ["pointerdown", "keydown", "focusin", "click"];
    for (const event of events) doc.addEventListener(event, recordWindow, true);
    return () => {
        for (const event of events) doc.removeEventListener(event, recordWindow, true);
        if (modalEventWindow === doc.defaultView) modalEventWindow = null;
    };
}

interface DiscordWindowContext {
    appContext: string;
    renderWindow: Window;
}

function modalContextForWindow(context: DiscordWindowContext | null | undefined) {
    const name = context?.renderWindow.name;
    if (name?.startsWith("VENCORD_CHANNEL_POPOUT_")) return name;
    return context?.appContext === AppContexts.POPOUT ? "popout" : modalContextKeys[0] ?? "default";
}

function modalContextForEventWindow() {
    if (!modalEventWindow || modalEventWindow.closed) return null;
    return modalEventWindow.name.startsWith("VENCORD_CHANNEL_POPOUT_") ? modalEventWindow.name : modalContextKeys[0] ?? "default";
}

function releaseModalContext(windowKey: string) {
    const state = ModalState.store.getState();
    const modals = state[windowKey] ?? [];
    const next = { ...state };
    delete next[windowKey];
    ModalState.store.setState(next, true);
    const index = modalContextKeys.indexOf(windowKey);
    if (index !== -1) modalContextKeys.splice(index, 1);
    for (const modal of modals) modal.onCloseCallback?.();
}
const AppContexts = findByPropsLazy("APP", "POPOUT");
const GlobalKeybinds = mapMangledModuleLazy(["getBindsFor(...): No bind for", "prefillCurrentChannel:"], {
    bindings: filters.byProps("QUICKSWITCHER_SHOW", "FOCUS_SEARCH", "TOGGLE_HOTKEYS")
}, true);

interface GlobalKeybind {
    binds: string[];
    comboKeysBindGlobal?: boolean;
    action?: (event: KeyboardEvent, combo: string) => unknown;
}

interface PopoutShell {
    _combokeys?: { eventHandler: (event: KeyboardEvent) => void; };
}

function useGlobalShortcuts(windowKey: string, shell: React.RefObject<PopoutShell | null>) {
    React.useEffect(() => {
        const doc = PopoutWindowStore.getWindow(windowKey)?.document;
        if (!doc) return;
        const handleKey = (event: KeyboardEvent) => {
            if (event.defaultPrevented || !(event.ctrlKey || event.metaKey || event.altKey)) return;
            shell.current?._combokeys?.eventHandler(event);
            if (event.defaultPrevented) event.stopImmediatePropagation();
        };
        doc.addEventListener("keydown", handleKey, true);
        return () => doc.removeEventListener("keydown", handleKey, true);
    }, [windowKey, shell]);
}

function getPopoutKeybinds(windowKey: string) {
    const headerActions: Record<string, string[]> = {
        TOGGLE_CHANNEL_PINS: ["mp1N/2"],
        TOGGLE_USERS: ["gxChDx", "Axvx8c", "niD64e", "+FAsHq", "YneDgF"]
    };
    return Object.entries(GlobalKeybinds.bindings as Record<string, GlobalKeybind>)
        .filter(([, binding]) => binding.comboKeysBindGlobal && binding.action)
        .map(([name, binding]) => {
            if (name === "QUICKSWITCHER_SHOW") return {
                ...binding,
                action: () => {
                    const navigate = popoutNavigation.get(windowKey);
                    if (navigate) openQuickSwitcher(windowKey, navigate);
                    return false;
                }
            };
            const labels = headerActions[name];
            if (!labels) return binding;
            return {
                ...binding,
                action: () => {
                    const doc = PopoutWindowStore.getWindow(windowKey)?.document;
                    const button = Array.from(doc?.querySelectorAll<HTMLElement>('section [role="button"][aria-label]') ?? [])
                        .find(e => labels.some(hash => e.getAttribute("aria-label") === getIntlMessageFromHash(hash)));
                    if (button?.getAttribute("aria-disabled") !== "true") button?.click();
                    return false;
                }
            };
        });
}
const SearchMessageStore = findByPropsLazy("hasSearchState", "getIsInitialFetchComplete");
const Sections = findByPropsLazy("SEARCH", "MEMBERS", "NONE");
const searchIds = new Map<string, string>();
const searchCallbacks = new WeakMap<Function, Function>();
const memberLists = new Map<string, boolean>();
const memberListListeners = new Set<() => void>();
const subscribeMemberList = (listener: () => void) => {
    memberListListeners.add(listener);
    return () => { memberListListeners.delete(listener); };
};
const getPopoutContext = makeLazy(() => React.createContext<string | null>(null));

interface SearchContext {
    type: string;
    guildId?: string;
    channelId?: string;
    vencordSearchId?: string;
}

function ChatWindowContext({ children }: { children: React.ReactNode; }) {
    const context = React.useContext(WindowContext.Context) as { appContext: string; };
    const value = React.useMemo(() => ({ ...context, appContext: AppContexts.APP }), [context]);
    return <WindowContext.Context.Provider value={value}>{children}</WindowContext.Context.Provider>;
}

function PopoutCloseButton() {
    const windowKey = React.useContext(getPopoutContext());
    if (!windowKey) return null;
    return <HeaderBar.Icon icon={Icons.XSmallIcon} tooltip={getIntlMessageFromHash("cpT0Cq")} onClick={() => PopoutActions.close(windowKey)} />;
}

function loadComponentChunksLazy(name: string) {
    const marker = `name:"${name}"`;
    return extractAndLoadChunksLazy([marker], new RegExp(`${DefaultExtractAndLoadChunksRegex.source}(?=[\\s\\S]{0,80}?webpackId:\\d+,${marker})`));
}

const loadPopoutChunks = loadComponentChunksLazy("PopoutWindowChannelCall");
const loadGuildSidebarChunks = loadComponentChunksLazy("GuildSidebar");
const loadChannelChunks = loadComponentChunksLazy("Channel");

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
    React.useLayoutEffect(() => {
        const doc = PopoutWindowStore?.getWindow(windowKey)?.document;
        if (!doc) return;
        if (doc.getElementById(STYLE_ID)) return;

        const style = doc.createElement("style");
        style.id = STYLE_ID;
        style.textContent = DRAG_CSS;
        doc.head.appendChild(style);
    }, [windowKey]);
}

function useStyledWindow(windowKey: string) {
    React.useEffect(() => {
        const win = PopoutWindowStore.getWindow(windowKey);
        if (!win) return;
        let cancelled = false;
        const settled = new WeakSet<HTMLLinkElement>();
        const pendingLoads = new Set<() => void>();
        const nextTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));
        const pendingStyles = () => Array.from(win.document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))
            .filter(link => !link.disabled && !link.sheet && !settled.has(link));
        async function showWhenStyled() {
            do {
                await Promise.all(pendingStyles().map(link => new Promise<void>(resolve => {
                    const done = () => {
                        settled.add(link);
                        link.removeEventListener("load", done);
                        link.removeEventListener("error", done);
                        pendingLoads.delete(done);
                        resolve();
                    };
                    pendingLoads.add(done);
                    link.addEventListener("load", done);
                    link.addEventListener("error", done);
                    if (link.sheet) done();
                })));
                if (cancelled || win!.closed) return;
                await nextTask();
                win!.document.documentElement.getBoundingClientRect();
                await win!.document.fonts.ready;
                await nextTask();
            } while (pendingStyles().length);
            if (!cancelled && !win!.closed) await Native.showPopout(windowKey);
        }
        void showWhenStyled();
        return () => {
            cancelled = true;
            for (const done of pendingLoads) done();
        };
    }, [windowKey]);
}

function useSearchShortcut(windowKey: string) {
    React.useEffect(() => {
        const doc = PopoutWindowStore.getWindow(windowKey)?.document;
        if (!doc) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "f") return;
            const input = doc.querySelector<HTMLElement>('section [role="combobox"][contenteditable="true"]');
            if (!input) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            input.focus();
        };
        doc.addEventListener("keydown", onKeyDown, true);
        return () => {
            doc.removeEventListener("keydown", onKeyDown, true);
            searchIds.delete(windowKey);
            memberLists.delete(windowKey);
        };
    }, [windowKey]);
}

function PopoutContent({ windowKey, target }: { windowKey: string; target: PopoutTarget; }) {
    usePopoutStyle(windowKey);
    useStyledWindow(windowKey);
    useSearchShortcut(windowKey);
    const shellRef = React.useRef<PopoutShell | null>(null);
    React.useEffect(() => {
        const doc = PopoutWindowStore.getWindow(windowKey)?.document;
        if (doc) return listenForModalEvents(doc);
    }, [windowKey]);
    useGlobalShortcuts(windowKey, shellRef);
    React.useEffect(() => () => releaseModalContext(windowKey), [windowKey]);
    const [channelId, setChannelId] = React.useState(target.channelId);
    React.useEffect(() => {
        popoutNavigation.set(windowKey, setChannelId);
        return () => { popoutNavigation.delete(windowKey); };
    }, [windowKey]);
    const PopoutContext = getPopoutContext();
    const { channel, title } = useStateFromStores([ChannelStore, GuildStore, UserStore], () => {
        const channel = ChannelStore.getChannel(channelId);
        const guild = GuildStore.getGuild(channel?.guild_id);
        const name = channel?.name || channel?.recipients.map(id => {
            const user = UserStore.getUser(id);
            return user?.globalName || user?.username;
        }).filter(Boolean).join(", ") || "Discord";
        return { channel, title: guild ? `#${name} | ${guild.name}` : name };
    }, [channelId]);

    React.useEffect(() => {
        if (!channel) return;
        void Promise.resolve(MessageManager.fetchMessages({ guildId: channel.guild_id, channelId: channel.id }))
            .catch(error => console.error("[InternalLinkPopout] Failed to load channel messages", error));
    }, [channel?.id, channel?.guild_id]);

    const Shell = PopoutWindow.$$vencordGetWrappedComponent();
    const keybinds = React.useMemo(() => getPopoutKeybinds(windowKey), [windowKey]);

    const content = (
        <div
            data-vencord-popout
            onAuxClickCapture={e => onClick(e.nativeEvent)}
            onClickCapture={e => {
                if (e.ctrlKey || e.metaKey) {
                    onClick(e.nativeEvent);
                    return;
                }
                if (!target.withSidebar || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
                const href = (e.target as Element).closest("a[href]")?.getAttribute("href");
                const next = href && parseTarget(href);
                if (!next || next.guildId !== channel?.guild_id) return;
                e.preventDefault();
                e.stopPropagation();
                setChannelId(next.channelId);
            }}
            style={{ display: "flex", width: "100%", height: "100%", overflow: "hidden" }}
        >
            {target.withSidebar && channel?.guild_id && (
                <ServerSidebar guildId={channel.guild_id} channelId={channelId} />
            )}
            <div data-vencord-channel-view style={{ position: "relative", display: "flex", flex: "1 1 auto", flexDirection: "column", minWidth: 0, height: "100%" }}>
                <PopoutContext.Provider value={windowKey}>
                    <ChatWindowContext>
                        <ChannelView providedChannel={channel} />
                    </ChatWindowContext>
                </PopoutContext.Provider>
            </div>
        </div>
    );

    return Shell
        ? <Shell ref={shellRef} windowKey={windowKey} title={title} channelId={channelId} keybinds={keybinds} withTitleBar={false}>{content}</Shell>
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
            loadChannelChunks(),
            target.withSidebar ? loadGuildSidebarChunks() : undefined
        ]);
        const channelViewId = findModuleId("providedChannel:", "hideThreadCallUI");
        if (channelViewId == null) return;
        wreq(channelViewId);
    } catch (e) {
        console.error("[InternalLinkPopout] Failed to load popout modules", e);
        return;
    }

    const modalState = ModalState.store.getState();
    if (!modalContextKeys.includes(key)) modalContextKeys.push(key);
    if (!modalState[key]) ModalState.store.setState({ [key]: [] });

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

function onMouseDown(e: MouseEvent) {
    if (e.button !== 1 || e.shiftKey || e.altKey || !settings.store.middleClick) return;
    const id = (e.target as Element | null)?.closest?.('[data-list-item-id^="guildsnav___"]')?.getAttribute("data-list-item-id");
    if (id && /^guildsnav___\d+$/.test(id)) e.preventDefault();
}

export default definePlugin({
    name: "InternalLinkPopout",
    description: "Open channels, servers and DMs in a popout window when middle clicking or Ctrl clicking internal links",
    authors: [{ name: "eva", id: 0n }],
    enabledByDefault: true,
    settings,
    patches: [{
        find: "providedChannel:",
        replacement: [{
            match: /(providedChannel:(\i)[\s\S]{0,250}?=>)(\i\.\i\.getChannelId\(\))/,
            replace: "$1($2?.id??$3)"
        }, {
            match: /(\{section:\i,channelSidebarState:\i\}=\(0,\i\.cf\)\()\[(\i\.\i)\]/,
            replace: "$1$self.getSearchStores($2)"
        }, {
            match: /(\{section:\i,channelSidebarState:\i\}=)(\(0,\i\.cf\)\([\s\S]{0,450}?\}\),\[\i,\i\]\))/,
            replace: "$1$self.usePopoutSection($2)"
        }, {
            match: /(\i)=(\i===\i\.\i\.MEMBERS);return(?=[\s\S]{0,500}?MEMBER_LIST_TOGGLED)/,
            replace: "[$1,vencordToggleMembers]=$self.useMemberList($2);return"
        }, {
            match: /(MEMBER_LIST_TOGGLED[\s\S]{0,200}?)\i\.\i\.toggleMembersSection\(\)/,
            replace: "$1vencordToggleMembers()"
        }]
    }, {
        find: "disableDoubleClick:",
        replacement: {
            match: /(toolbar:function\(\)\{[\s\S]{0,400}?children:\[[\s\S]{0,250}?:null)\]/,
            replace: "$1,$self.renderCloseButton()]"
        }
    }, {
        find: /useSetting\(\);return\(0,\i\.bG\)\(\[[^\]]+\],[\s\S]{0,500}?\.isPrivate\(\)/,
        replacement: {
            match: /return(\(0,\i\.bG\)\([\s\S]+)(?=\}\}\)\})/,
            replace: "return $self.useSearchContext($1)"
        }
    }, {
        find: /function \i\(\i\)\{switch\(\i\.type\)\{case \i\.\i\.GUILD:return \i\.guildId/,
        replacement: {
            match: /(function \i\((\i)\)\{)(?=switch\(\2\.type\)\{case \i\.\i\.GUILD:return \2\.guildId)/,
            replace: "$1if($2.vencordSearchId)return $2.vencordSearchId;"
        }
    }, {
        find: '"searchToken"',
        replacement: [{
            match: /(\i\.\i\.setSelectedSearchContext\((\i)\)),\(\)=>\{(\i\.\i\.setSelectedSearchContext\(null\))\}/,
            replace: "!$self.isPopoutSearchId($2)&&$1,()=>{if(!$self.isPopoutSearchId($2))$3}"
        }, {
            match: /(searchContext:(\i),isSearching:[\s\S]{0,14000}?)(\i\.useEffect\(\(\)=>\(\i\._\.subscribe\(\i\.jej\.PERFORM_SEARCH,[\s\S]{0,1200}?\}\),\[[^\]]+\]\))/,
            replace: (_match, prefix, context, effect) => prefix + effect.replace(
                canonicalizeMatch(/((?:un)?subscribe\(\i\.jej\.(?:PERFORM_SEARCH|SET_SEARCH_QUERY|FOCUS_SEARCH),)(\i)(\))/g),
                `$1$self.guardSearchCallback($2,${context})$3`
            )
        }]
    }, {
        find: /prevSearchRequestAnalyticsId:\i!==\i\.props\.searchRequestAnalyticsId/,
        replacement: {
            match: /(\(\)=>\{\i\.\i\.cleanUpSearchState\((\i)\)\},\[\2\]\);)(\i\.useEffect\(\(\)=>\(\i\._\.subscribe\(\i\.jej\.SEARCH_RESULTS_CLOSE,[\s\S]{0,400}?\}\),\[[^\]]+\]\))/,
            replace: (_match, prefix, context, effect) => prefix + effect.replace(
                canonicalizeMatch(/((?:un)?subscribe\(\i\.jej\.SEARCH_RESULTS_CLOSE,)(\i)(\))/g),
                `$1$self.guardSearchCallback($2,${context})$3`
            )
        }
    }, {
        find: /create\(\i\)\{let\{id:\i,searchType:\i,searchQuery:\i\}=\i;this.cancel\(\i\)/,
        replacement: {
            match: /(new \i\.\i\()(\i)(,\i,\i\))/,
            replace: "$1$self.getSearchRequestId($2)$3"
        }
    }, {
        find: /doesTopModalAllowNavigation:function\(\)\{/,
        replacement: [{
            match: /(\i)=\[(\i\.\i),"popout"\]/,
            replace: "$1=$self.trackModalContexts([$2,\"popout\"])"
        }, {
            match: /function (\i)\(\)\{let (\i)=\(0,\i\.\i\)\(\);return null!=\2\?\i\(\2\):\i\.\i\}/,
            replace: "function $1(){return $self.getFocusedModalContextKey()}"
        }, {
            match: /function (\i)\((\i)\)\{for\(let \i of \i\)\{let \i=\2\[\i\];if\(null!=\i&&\i\.length>0\)return!0\}return!1\}/,
            replace: "function $1($2){return $self.hasActiveModal($2)}"
        }, {
            match: /(function \i\(\i,\i\)\{let \i=arguments.length>2&&void 0!==arguments\[2\]\?arguments\[2\]:)\i\.\i,/,
            replace: "$1$self.getFocusedModalContextKey(),"
        }, {
            match: /function\((\i)\)\{let\{default:\i,popout:\i\}=\i\(\);return[\s\S]{0,120}?\}/,
            replace: "function($1){return $self.useIsTopModal($1)}"
        }, {
            match: /function\(\)\{return \i\(\i\(\)\)\}/,
            replace: "function(){return $self.useHasModal()}"
        }, {
            match: /function\((\i),(\i)\)\{return \i\(\i\(\),\1,\2\)\}/,
            replace: "function($1,$2){return $self.useIsModalOpen($1,$2)}"
        }]
    }, {
        find: "releaseCover=null",
        replacement: [{
            match: /function (\i)\(\)\{return\(0,\i\.\i\)\(\(0,\i\.\i\)\(\)\)\}/,
            replace: "function $1(){return $self.useModalContextKey()}"
        }, {
            match: /(function \i\(\)\{let (\i)=\i\.current;)(?=null!=\2&&null!=\2\.onCloseRequest)/,
            replace: "$1if(!$self.isActiveModal($2))return;"
        }]
    }, {
        find: /hasSubscribers\(\i\.\i\.POPOUT_CLOSE_AFTER_MODALS\)/,
        replacement: {
            match: /\i\._\.hasSubscribers\(\i\.\i\.MODAL_CLOSE\)/,
            replace: "$self.hasActiveModal()"
        }
    }, {
        find: '"QUICK_SWITCHER_MODAL_KEY"',
        replacement: [{
            match: /(onMouseMove:this\.handleMouseMove,)/,
            replace: "$1onMouseDownCapture:e=>$self.handleQuickSwitcherMouse(e,this),onMouseUpCapture:e=>$self.handleQuickSwitcherMouse(e,this),onAuxClickCapture:e=>$self.handleQuickSwitcherMouse(e,this),"
        }, {
            match: /(return\(0,\i\.jsx\)\((\i),\{\.\.\.\i,\.\.\.\i\}\)\})(?=let \i="QUICK_SWITCHER_MODAL_KEY")/,
            replace: "$1;$self.captureQuickSwitcher($2);"
        }, {
            match: /close\(\)\{(?=\(0,\i\.\i\)\(\)\}search\()/,
            replace: "close(){if(this.props.vencordController)return this.props.vencordController.close();"
        }, {
            match: /search\((\i)\)\{this\.setState\(\{query:\1\}\),/,
            replace: "search($1){this.setState({query:$1});if(this.props.vencordController)return this.props.vencordController.search($1);"
        }, {
            match: /(focusResult=(\i)=>\{this\.state\.mouseFocusDisabled\|\|)(\(0,\i\.\i\)\(this\.props\.results\.indexOf\(\2\)\))(\})/,
            replace: "$1(this.props.vencordController?this.props.vencordController.selectIndex(this.props.results.indexOf($2)):$3)$4"
        }, {
            match: /(selectResult=(\i)=>\{)/,
            replace: "$1if(this.props.vencordController)return this.props.vencordController.pick($2);"
        }, {
            match: /onDismiss:(\i\.\i),onSelectIndex:(\i\.\i)/,
            replace: "onDismiss:this.props.vencordController?.close??$1,onSelectIndex:this.props.vencordController?.selectIndex??$2"
        }, {
            match: /(onPick:\((\i),\i\)=>\{)/,
            replace: "$1if(this.props.vencordController)return this.props.vencordController.pick($2);"
        }, {
            match: /(handleResultFocus=(\i)=>\{let\{node:(\i)\}=\2;)/,
            replace: "$1if($3?.ownerDocument!==this.rootRef.current?.ownerDocument)return;"
        }, {
            match: /handleGlobalPaste=(\i)=>\{let\{event:(\i)\}=\1,/,
            replace: "handleGlobalPaste=$1=>{let{event:$2}=$1;if($2.target?.ownerDocument!==this.inputRef.current?.ownerDocument)return;let "
        }]
    }],

    captureQuickSwitcher,

    handleQuickSwitcherMouse(event: React.MouseEvent, menu: Parameters<typeof handleQuickSwitcherMouse>[1]) {
        if (settings.store.middleClick) handleQuickSwitcherMouse(event, menu, href => this.openLink(href));
    },

    trackModalContexts(keys: string[]) {
        modalContextKeys = keys;
        return keys;
    },

    getFocusedModalContextKey() {
        return modalContextForEventWindow() ?? modalContextForWindow(WindowContext.getFocused());
    },

    useModalContextKey() {
        return modalContextForWindow(React.useContext(WindowContext.Context) as DiscordWindowContext);
    },

    useIsTopModal(modalKey: string) {
        const key = this.useModalContextKey();
        return ModalState.store((state: Record<string, { key: string; }[]>) => state[key]?.at(-1)?.key === modalKey);
    },

    useHasModal() {
        const key = this.useModalContextKey();
        return ModalState.store((state: Record<string, unknown[]>) => (state[key]?.length ?? 0) > 0);
    },

    useIsModalOpen(modalKey: string, contextKey?: string) {
        const key = this.useModalContextKey();
        return ModalState.store((state: Record<string, { key: string; }[]>) => state[contextKey ?? key]?.some(modal => modal.key === modalKey) ?? false);
    },

    hasActiveModal(state = ModalState.store.getState()) {
        return (state[this.getFocusedModalContextKey()]?.length ?? 0) > 0;
    },

    isActiveModal(modal: unknown) {
        return ModalState.store.getState()[this.getFocusedModalContextKey()]?.includes(modal) ?? false;
    },

    getSearchRequestId(id: string) {
        return this.isPopoutSearchId(id) ? id.slice(id.lastIndexOf(":") + 1) : id;
    },

    useSearchContext(context: SearchContext | null) {
        const windowKey = React.useContext(getPopoutContext());
        return React.useMemo(() => {
            if (!context || !windowKey) return context;
            const vencordSearchId = `${windowKey}:${context.guildId ?? context.channelId ?? context.type}`;
            searchIds.set(windowKey, vencordSearchId);
            return { ...context, vencordSearchId };
        }, [context, windowKey]);
    },

    isPopoutSearchId(id: string) {
        return id.startsWith("VENCORD_CHANNEL_POPOUT_");
    },

    getSearchStores(store: unknown) {
        return [store, SearchMessageStore];
    },

    getSearchSection(windowKey: string | undefined, section: string) {
        if (!windowKey) return section;
        const id = searchIds.get(windowKey);
        if (id && SearchMessageStore.hasSearchState(id)) return Sections.SEARCH;
        return section === Sections.SEARCH ? Sections.NONE : section;
    },

    useMemberList(selected: boolean) {
        const windowKey = React.useContext(getPopoutContext());
        const open = React.useSyncExternalStore(subscribeMemberList, () => windowKey ? memberLists.get(windowKey) ?? false : false);
        return [windowKey ? open : selected, () => {
            if (!windowKey) return ChannelSectionActions.toggleMembersSection();
            memberLists.set(windowKey, !memberLists.get(windowKey));
            for (const listener of memberListListeners) listener();
        }] as const;
    },

    usePopoutSection<T extends { section: string; }>(state: T): T {
        const windowKey = React.useContext(getPopoutContext());
        const [open] = this.useMemberList(false);
        if (!windowKey) return state;
        const section = open ? Sections.MEMBERS : state.section === Sections.MEMBERS ? Sections.NONE : state.section;
        return { ...state, section: this.getSearchSection(windowKey, section) };
    },

    guardSearchCallback(callback: (...args: any[]) => any, context: SearchContext) {
        let guarded = searchCallbacks.get(callback);
        if (!guarded) {
            const windowKey = context.vencordSearchId?.split(":")[0];
            guarded = (...args: any[]) => {
                const doc = windowKey ? PopoutWindowStore.getWindow(windowKey)?.document : document;
                if (doc?.hasFocus()) return callback(...args);
            };
            searchCallbacks.set(callback, guarded);
        }
        return guarded;
    },

    renderCloseButton() {
        return <PopoutCloseButton />;
    },

    openLink(href: string) {
        const target = parseTarget(href);
        if (target) return openPopout(target);
    },

    start() {
        void Native.setEnabled(true);
        removeMainModalEvents = listenForModalEvents(document);
        document.addEventListener("auxclick", onClick, true);
        document.addEventListener("click", onClick, true);
        document.addEventListener("mousedown", onMouseDown, true);
    },

    stop() {
        void Native.setEnabled(false);
        removeMainModalEvents?.();
        document.removeEventListener("auxclick", onClick, true);
        document.removeEventListener("click", onClick, true);
        document.removeEventListener("mousedown", onMouseDown, true);
    }
});
