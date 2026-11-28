/*
 * Vencord, a Discord modification
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { RenderModalProps } from "@vencord/discord-types";
import ErrorBoundary from "@components/ErrorBoundary";
import { filters, findByCodeLazy, findByPropsLazy, findModuleId, mapMangledModuleLazy, wreq } from "@webpack";
import { ChannelActionCreators, ChannelStore, GuildChannelStore, openModal, React, UserStore } from "@webpack/common";

interface QuickResult {
    type: string;
    record: { id: string; path?: string; };
    score?: number;
}

interface QuickState {
    query: string;
    queryMode: string | null;
    results: QuickResult[];
    selectedIndex: number;
    [key: string]: unknown;
}

interface QuickController {
    search(query: string): void;
    selectIndex(index: number): void;
    pick(result: QuickResult): Promise<void>;
    close(): void;
}

type QuickProps = QuickState & RenderModalProps & { vencordController?: QuickController; };
interface SearchEngine {
    setResultTypes(types: string[] | null): void;
    setLimit(limit: number): void;
    search(query: string): void;
    destroy(): void;
}
interface QuickView extends React.Component<QuickProps, { query: string; mouseFocusDisabled: boolean; }> {
    inputRef: React.RefObject<HTMLInputElement | null>;
    getRowId(index: number): string;
    search(query: string): void;
    close(): void;
    focusResult(result: QuickResult): void;
    selectResult(result: QuickResult): void;
    handleKeyDown(event: React.KeyboardEvent): void;
    handleContextMenu(event: React.KeyboardEvent): void;
    handleGlobalPaste(payload: { event: ClipboardEvent; }): void;
    renderResults(): React.ReactElement<Record<string, unknown>>;
    renderTutorial(): React.ReactElement<Record<string, unknown>> | null;
}

interface TutorialView extends React.Component<Record<string, unknown>> {
    handleResultFocus(payload: { node?: Node | null; }): void;
}

type QuickComponent = new (props: QuickProps) => QuickView;
let QuickSwitcher: QuickComponent | null = null;
const adapters = new WeakMap<QuickComponent, QuickComponent>();
const handleNavigation = findByCodeLazy("onAltEnter", "onSelectIndex");

const QuickStore = findByPropsLazy("getResultTotals", "getChannelHistory", "isTabPicker");
const PrivateChannels = findByPropsLazy("getPrivateChannelIds");
const VoiceActions = findByPropsLazy("selectVoiceChannel", "selectChannel");
const QuickSearch = mapMangledModuleLazy("refetchIfSingleCategoryResults(){", {
    Engine: filters.byCode("createSearchContext", "queryTextChannels")
});
const QuickActions = mapMangledModuleLazy(/\.track\(\i\.\i\.QUICKSWITCHER_OPENED,\{source:/, {
    parseQuery: filters.byCode("charAt(0)", "queryMode"),
    selectResult: filters.byCode("navigationReplace:!0", "getDMFromUserId")
});

export function captureQuickSwitcher(component: QuickComponent, onMouse: (event: React.MouseEvent, menu: QuickView) => void) {
    let adapted = adapters.get(component);
    if (!adapted) {
        // Adapt named component methods before React's first render, without rewriting their compiled bodies.
        adapted = new Proxy(component, {
            construct(target, args) {
                const view = Reflect.construct(target, args) as QuickView;
                const controller = view.props.vencordController;
                const methods = ["search", "close", "focusResult", "selectResult", "handleKeyDown", "handleContextMenu", "handleGlobalPaste", "renderResults", "renderTutorial", "getRowId"] as const;
                const missing = methods.filter(method => typeof view[method] !== "function");
                if (missing.length) {
                    const error = new Error(`Quick Switcher component changed: missing ${missing.join(", ")}`);
                    if (controller) throw error;
                    console.error("[InternalLinkPopout] Could not adapt Quick Switcher", error);
                    return view;
                }
                if (controller) {
                    view.search = query => {
                        view.setState({ query });
                        controller.search(query);
                    };
                    view.close = controller.close;
                    view.focusResult = result => {
                        if (!view.state.mouseFocusDisabled) controller.selectIndex(view.props.results.indexOf(result));
                    };
                    view.selectResult = result => {
                        void controller.pick(result).catch(error => console.error("[InternalLinkPopout] Failed to select Quick Switcher result", error));
                    };
                    view.handleKeyDown = event => {
                        if (!view.state.mouseFocusDisabled) view.setState({ mouseFocusDisabled: true });
                        handleNavigation(event, {
                            query: view.state.query,
                            results: view.props.results,
                            selectedIndex: view.props.selectedIndex,
                            onSearch: view.search,
                            onDismiss: controller.close,
                            onSelectIndex: controller.selectIndex,
                            onAltEnter: view.handleContextMenu,
                            onPick: view.selectResult
                        });
                    };
                    // The popout shell already owns its keyboard bindings; native temporary bindings affect every window.
                    view.componentDidMount = undefined;
                    view.componentWillUnmount = undefined;
                }
                const paste = view.handleGlobalPaste;
                view.handleGlobalPaste = payload => {
                    if ((payload.event.target as Node | null)?.ownerDocument === view.inputRef.current?.ownerDocument) paste(payload);
                };
                const renderResults = view.renderResults;
                view.renderResults = () => {
                    const handleMouse = (event: React.MouseEvent) => onMouse(event, view);
                    return React.cloneElement(renderResults.call(view), {
                        onMouseDownCapture: handleMouse,
                        onMouseUpCapture: handleMouse,
                        onAuxClickCapture: handleMouse
                    });
                };
                const renderTutorial = view.renderTutorial;
                const tutorials = new Map<React.ElementType, React.ElementType>();
                view.renderTutorial = () => {
                    const element = renderTutorial.call(view);
                    if (!element || typeof element.type !== "function") return element;
                    let scoped = tutorials.get(element.type);
                    if (!scoped) {
                        scoped = new Proxy(element.type as new (props: Record<string, unknown>) => TutorialView, {
                            construct(target, args) {
                                const tutorial = Reflect.construct(target, args) as TutorialView;
                                const focus = tutorial.handleResultFocus;
                                if (typeof focus === "function") tutorial.handleResultFocus = payload => {
                                    if (payload.node?.ownerDocument === view.inputRef.current?.ownerDocument) focus(payload);
                                };
                                return tutorial;
                            }
                        });
                        tutorials.set(element.type, scoped);
                    }
                    return React.createElement(scoped, { ...element.props, key: element.key });
                };
                return view;
            }
        });
        adapters.set(component, adapted);
    }
    QuickSwitcher = adapted;
    return adapted;
}

async function resolveChannelId(result: QuickResult) {
    if (result.type === "USER") {
        return ChannelStore.getDMFromUserId(result.record.id)
            ?? ChannelActionCreators.openPrivateChannel({ recipientIds: [result.record.id], location: "Quickswitcher", navigateToChannel: false });
    }
    if (result.type === "GUILD") return GuildChannelStore.getDefaultChannel(result.record.id)?.id;
    if (ChannelStore.getChannel(result.record.id)) return result.record.id;
    if (result.type === "LINK") return result.record.path?.match(/^\/channels\/(?:@me|\d+)\/(\d+)/)?.[1];
}

export function handleQuickSwitcherMouse(
    event: React.MouseEvent,
    menu: { props: { results: QuickResult[]; }; getRowId(index: number): string; },
    openLink: (href: string) => Promise<void> | void
) {
    if (event.button !== 1) return;
    const row = (event.target as Element).closest('[id^="quick-switcher-"]');
    const result = menu.props.results.find((_, index) => menu.getRowId(index) === row?.id);
    if (!result || !["USER", "GUILD", "TEXT_CHANNEL", "VOICE_CHANNEL", "GROUP_DM", "LINK"].includes(result.type)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.type !== "auxclick") return;
    void (async () => {
        if (result.type === "GUILD") {
            await openLink(`${location.origin}/channels/${result.record.id}`);
        } else {
            const channelId = await resolveChannelId(result);
            if (!channelId) return;
            const channel = ChannelStore.getChannel(channelId);
            await openLink(`${location.origin}/channels/${channel?.guild_id ?? "@me"}/${channelId}`);
        }
    })().catch(error => console.error("[InternalLinkPopout] Failed to open Quick Switcher result", error));
}

function initialState(): QuickState {
    const ids = new Set<string>([...QuickStore.getChannelHistory(), ...PrivateChannels.getPrivateChannelIds()]);
    const results: QuickResult[] = [];
    for (const id of ids) {
        const channel = ChannelStore.getChannel(id);
        if (!channel) continue;
        if (channel.isDM()) {
            const recipientId = channel.getRecipientId();
            const user = recipientId ? UserStore.getUser(recipientId) : undefined;
            if (user) results.push({ type: "USER", record: user, score: 0 });
        } else {
            results.push({ type: channel.isGroupDM() ? "GROUP_DM" : channel.isGuildVocal() ? "VOICE_CHANNEL" : "TEXT_CHANNEL", record: channel, score: 0 });
        }
        if (results.length >= 20) break;
    }
    return { ...QuickStore.getProps(), query: "", queryMode: null, results, selectedIndex: 0, isTabPicker: false };
}

function LocalQuickSwitcher({ navigate, ...modalProps }: RenderModalProps & { navigate: (channelId: string) => void; }) {
    const [initial] = React.useState(initialState);
    const [state, setState] = React.useState(initial);
    const engine = React.useRef<SearchEngine | null>(null);
    const parsedQuery = React.useRef("");

    React.useEffect(() => {
        let mounted = true;
        const search = new QuickSearch.Engine((results: QuickResult[], query: string) => {
            if (!mounted || query !== parsedQuery.current) return;
            const next = query ? results : initial.results;
            setState(s => {
                if (next.length === s.results.length && next.every((result, i) => result.type === s.results[i].type && result.record.id === s.results[i].record.id)) return s;
                const selected = s.results[s.selectedIndex];
                const selectedIndex = selected ? next.findIndex(result => result.type === selected.type && result.record.id === selected.record.id) : 0;
                return { ...s, results: next, selectedIndex: Math.max(0, selectedIndex) };
            });
        }, null, 5, {
            frecencyBoosters: true,
            allowSnowflake: true,
            blacklist: new Set([`user:${UserStore.getCurrentUser()?.id}`])
        }, 100);
        engine.current = search;
        return () => {
            mounted = false;
            search.destroy();
            engine.current = null;
        };
    }, [initial]);

    const controller: QuickController = {
        search(rawQuery) {
            const { query, queryMode } = QuickActions.parseQuery(rawQuery);
            parsedQuery.current = query;
            setState(s => ({ ...s, query, queryMode, selectedIndex: 0 }));
            engine.current?.setLimit(queryMode ? 100 : 5);
            engine.current?.setResultTypes(queryMode ? [queryMode === "USER_GLOBAL" ? "USER" : queryMode] : null);
            engine.current?.search(query);
        },
        selectIndex(selectedIndex) {
            setState(s => ({ ...s, selectedIndex }));
        },
        async pick(result) {
            const channelId = await resolveChannelId(result);
            if (channelId) {
                if (result.type === "VOICE_CHANNEL") VoiceActions.selectVoiceChannel(channelId);
                navigate(channelId);
            } else {
                QuickActions.selectResult(result);
            }
            modalProps.onClose();
        },
        close: modalProps.onClose
    };

    const Component = QuickSwitcher!;
    return <Component {...state} {...modalProps} vencordController={controller} />;
}

const SafeQuickSwitcher = ErrorBoundary.wrap(LocalQuickSwitcher, { noop: false });

export function openQuickSwitcher(windowKey: string, navigate: (channelId: string) => void) {
    const id = findModuleId('"QUICK_SWITCHER_MODAL_KEY"');
    if (id == null) return;
    wreq(id);
    if (!QuickSwitcher) throw new Error("Quick Switcher component was not captured");
    openModal(props => <SafeQuickSwitcher {...props} navigate={navigate} />, { modalKey: "QUICK_SWITCHER_MODAL_KEY" }, windowKey);
}
