import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import type {TabularisClient} from '@/api/client';
import type {Tab} from '@/types/editor';
import type {LinkedFileSaved} from '@/types/linkedFolders';
import {ConsoleAutosaver, type AutosaveOutcome} from '@/utils/consoleAutosave';
import {
    consoleFileName,
    isConsoleRootTab,
    pickConsoleFolderName,
    titleFromSqlPath,
} from '@/utils/consoleFiles';
import {
    createLinkedSqlFile,
    getLinkedFileConflict,
    getLinkedFolderErrorCode,
    savedLinkedFileTab,
    writeLinkedSqlFile,
    type LinkedFileConflictKind,
} from '@/utils/linkedFolders';

/** Attempts at a free `<title> <n>.sql` name before giving up. */
const MAX_NAME_ATTEMPTS = 50;

export interface UseConsoleFilesOptions {
    client: Pick<TabularisClient, 'call'>;
    tabs: Tab[];
    activeTabId: string | null;
    connectionId: string | null;
    connectionName: string | null;
    /** `settings.consoleRootFolderId`; unset turns the feature off. */
    rootFolderId: string | undefined;
    folderNames: Record<string, string> | undefined;
    setFolderName: (connectionId: string, name: string) => Promise<void>;
    updateTab: (id: string, patch: Partial<Tab> | ((tab: Tab) => Partial<Tab>)) => void;
    onConflict: (tabId: string, kind: LinkedFileConflictKind) => void;
    /** Called once per tab until a later save of that tab succeeds. */
    onError: (tabId: string, error: unknown) => void;
}

export interface ConsoleFiles {
    /** True when every console-root tab among `tabIds` is on disk. */
    flushBeforeClose(tabIds: string[]): Promise<boolean>;
    pause(tabId: string): void;
    /** Resumes autosave and schedules a save if the tab has unsaved edits. */
    resume(tabId: string): void;
    /** Resolves once the tab has no save in flight. */
    whenIdle(tabId: string): Promise<void>;
    isConsoleRootTab(tab: Tab): boolean;
}

/**
 * Backs the connection's query consoles with `.sql` files in
 * `<console root>/<data source folder>/` and autosaves them. Edits, restored
 * tabs and consoles that predate the feature all go through the same effect.
 */
export function useConsoleFiles(options: UseConsoleFilesOptions): ConsoleFiles {
    const optionsRef = useRef(options);
    useLayoutEffect(() => {
        optionsRef.current = options;
    });
    const creating = useRef(new Set<string>());
    const reported = useRef(new Set<string>());
    const lastQueries = useRef(new Map<string, string>());
    // Last console-root state seen per tab, so a tab that left `tabs` (connection
    // switch) still gets its pending edit saved.
    const snapshots = useRef(new Map<string, Tab>());
    // What a save just wrote, until a render carries it into `tabs`: a save chained
    // right behind another reads the tabs of the render before that one finished.
    const synced = useRef(
        new Map<string, {relativePath: string; content: string; version: string}>(),
    );

    const report = useCallback((tabId: string, error: unknown) => {
        if (reported.current.has(tabId)) return;
        reported.current.add(tabId);
        optionsRef.current.onError(tabId, error);
    }, []);

    const saveTab = useCallback(
        async (tabId: string): Promise<AutosaveOutcome> => {
            const {client, tabs, rootFolderId, updateTab, onConflict} = optionsRef.current;
            const tab = tabs.find((t) => t.id === tabId) ?? snapshots.current.get(tabId);
            const tabLink = tab?.sourceFileLink;
            if (!tab || !tabLink || !isConsoleRootTab(tab, rootFolderId) || !tab.sourceFileDirty) {
                return 'saved';
            }
            const last = synced.current.get(tabId);
            const fresh = last?.relativePath === tabLink.relativePath ? last : undefined;
            if (fresh?.content === tab.query) return 'saved';
            const link = fresh ? {...tabLink, version: fresh.version} : tabLink;
            const content = tab.query;
            try {
                const saved = await writeLinkedSqlFile(client, link, content);
                synced.current.set(tabId, {
                    relativePath: link.relativePath,
                    content,
                    version: saved.version,
                });
                updateTab(tabId, (current) =>
                    savedLinkedFileTab(
                        current.sourceFileLink ?? link,
                        saved,
                        content,
                        current.query,
                    ),
                );
                if (!optionsRef.current.tabs.some((t) => t.id === tabId)) {
                    snapshots.current.delete(tabId);
                }
                reported.current.delete(tabId);
                return 'saved';
            } catch (error) {
                const kind = getLinkedFileConflict(error);
                if (kind) {
                    onConflict(tabId, kind);
                    return 'conflict';
                }
                report(tabId, error);
                return 'error';
            }
        },
        [report],
    );

    const [saver] = useState(() => new ConsoleAutosaver((tabId) => saveTab(tabId)));

    const createFile = useCallback(
        async (tabId: string) => {
            creating.current.add(tabId);
            try {
                const {client, tabs, rootFolderId, connectionId, connectionName, folderNames} =
                    optionsRef.current;
                const tab = tabs.find((t) => t.id === tabId);
                if (!rootFolderId || !connectionId || !tab) return;
                let folder = folderNames?.[connectionId];
                if (!folder) {
                    folder = pickConsoleFolderName(
                        connectionName ?? '',
                        connectionId,
                        Object.values(folderNames ?? {}),
                    );
                    await optionsRef.current.setFolderName(connectionId, folder);
                }
                const content = tab.query;
                let created: {relativePath: string; saved: LinkedFileSaved} | null = null;
                for (let n = 1; n <= MAX_NAME_ATTEMPTS && !created; n++) {
                    const relativePath = `${folder}/${consoleFileName(tab.title, n)}`;
                    try {
                        const saved = await createLinkedSqlFile(
                            client,
                            rootFolderId,
                            relativePath,
                            content,
                        );
                        created = {relativePath, saved};
                    } catch (error) {
                        if (getLinkedFolderErrorCode(error) !== 'linked_file_exists') throw error;
                    }
                }
                if (!created) throw new Error('linked_file_exists');
                const {relativePath, saved} = created;
                optionsRef.current.updateTab(tabId, (current) => ({
                    ...savedLinkedFileTab(
                        {folderId: rootFolderId, relativePath, version: saved.version},
                        saved,
                        content,
                        current.query,
                    ),
                    title: titleFromSqlPath(relativePath),
                }));
                reported.current.delete(tabId);
            } catch (error) {
                report(tabId, error);
            } finally {
                creating.current.delete(tabId);
            }
        },
        [report],
    );

    const {tabs, rootFolderId, connectionId, activeTabId} = options;

    useEffect(() => {
        if (!rootFolderId || !connectionId) return;
        for (const tab of tabs) {
            if (tab.type !== 'console' || tab.connectionId !== connectionId) continue;
            if (!tab.sourceFilePath) {
                if (tab.query.trim() && !creating.current.has(tab.id)) void createFile(tab.id);
                continue;
            }
            if (!isConsoleRootTab(tab, rootFolderId)) continue;
            snapshots.current.set(tab.id, tab);
            if (synced.current.get(tab.id)?.version === tab.sourceFileLink?.version) {
                synced.current.delete(tab.id);
            }
            // A moved file (rename) counts as a change, so pending edits follow it.
            const seen = `${tab.sourceFileLink?.relativePath}\n${tab.query}`;
            const changed = lastQueries.current.get(tab.id) !== seen;
            lastQueries.current.set(tab.id, seen);
            // Restored dirty tabs count as changed, so edits made before a quit are saved.
            if (changed && tab.sourceFileDirty) saver.schedule(tab.id);
        }
    }, [tabs, rootFolderId, connectionId, createFile, saver]);

    // Switching tabs or the root off: pending edits are not left on a timer.
    const previousActive = useRef(activeTabId);
    useEffect(() => {
        const previous = previousActive.current;
        previousActive.current = activeTabId;
        if (previous && previous !== activeTabId) void saver.flush(previous);
    }, [activeTabId, saver]);

    useEffect(() => {
        if (!rootFolderId) return;
        const seenQueries = lastQueries.current;
        const seenSnapshots = snapshots.current;
        const onBlur = () => void saver.flushAll();
        window.addEventListener('blur', onBlur);
        return () => {
            window.removeEventListener('blur', onBlur);
            saver.dispose();
            seenQueries.clear();
            seenSnapshots.clear();
        };
    }, [rootFolderId, saver]);

    return useMemo<ConsoleFiles>(
        () => ({
            async flushBeforeClose(tabIds) {
                const {tabs: current, rootFolderId: root} = optionsRef.current;
                const targets = current.filter(
                    (tab) => tabIds.includes(tab.id) && isConsoleRootTab(tab, root),
                );
                const results = await Promise.all(
                    targets.map((tab) => {
                        // A close is an explicit retry: show the dialog or error again.
                        saver.resume(tab.id);
                        reported.current.delete(tab.id);
                        return saver.flush(tab.id);
                    }),
                );
                return results.every(Boolean);
            },
            pause: (tabId) => saver.pause(tabId),
            resume(tabId) {
                saver.resume(tabId);
                // Edits made while paused would otherwise wait for the next keystroke.
                const {tabs: current, rootFolderId: root} = optionsRef.current;
                const tab = current.find((t) => t.id === tabId) ?? snapshots.current.get(tabId);
                if (tab && isConsoleRootTab(tab, root) && tab.sourceFileDirty)
                    saver.schedule(tabId);
            },
            whenIdle: (tabId) => saver.idle(tabId),
            isConsoleRootTab: (tab) => isConsoleRootTab(tab, optionsRef.current.rootFolderId),
        }),
        [saver],
    );
}
