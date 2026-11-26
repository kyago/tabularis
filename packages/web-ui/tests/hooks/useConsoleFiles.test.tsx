import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {act, renderHook} from '@testing-library/react';
import {useCallback, useState} from 'react';
import {useConsoleFiles, type UseConsoleFilesOptions} from '@/hooks/useConsoleFiles';
import type {Tab} from '@/types/editor';

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function consoleTab(overrides: Partial<Tab> = {}): Tab {
    return {
        id: 't1',
        title: 'Console',
        type: 'console',
        query: '',
        result: null,
        error: '',
        executionTime: null,
        page: 1,
        activeTable: null,
        pkColumns: null,
        connectionId: 'c1',
        ...overrides,
    };
}

const linkedTab = (overrides: Partial<Tab> = {}) =>
    consoleTab({
        query: 'ab',
        sourceFilePath: '/r/Santa BO/x.sql',
        sourceFileContent: 'a',
        sourceFileDirty: true,
        sourceFileLink: {folderId: 'root', relativePath: 'Santa BO/x.sql', version: 'v1'},
        ...overrides,
    });

function setup(initialTabs: Tab[], handlers: Record<string, Handler>, rootFolderId = 'root') {
    const call = vi.fn((command: string, args: Record<string, unknown>) => {
        const handler = handlers[command];
        if (!handler) return Promise.reject(new Error(`unexpected ${command}`));
        return handler(args);
    });
    const setFolderName = vi.fn().mockResolvedValue(undefined);
    const onConflict = vi.fn();
    const onError = vi.fn();
    const hook = renderHook(
        ({root}: {root: string | undefined}) => {
            const [tabs, setTabs] = useState(initialTabs);
            const updateTab = useCallback<UseConsoleFilesOptions['updateTab']>(
                (id, patch) =>
                    setTabs((current) =>
                        current.map((tab) =>
                            tab.id === id
                                ? {...tab, ...(typeof patch === 'function' ? patch(tab) : patch)}
                                : tab,
                        ),
                    ),
                [],
            );
            const files = useConsoleFiles({
                client: {call} as unknown as UseConsoleFilesOptions['client'],
                tabs,
                activeTabId: tabs[0]?.id ?? null,
                connectionId: 'c1',
                connectionName: 'Santa BO',
                rootFolderId: root,
                folderNames: undefined,
                setFolderName,
                updateTab,
                onConflict,
                onError,
            });
            return {tabs, setTabs, files};
        },
        {initialProps: {root: rootFolderId as string | undefined}},
    );
    const type = async (query: string, id = 't1') => {
        await act(async () => {
            hook.result.current.setTabs((current) =>
                current.map((tab) =>
                    tab.id === id
                        ? {
                              ...tab,
                              query,
                              ...(tab.sourceFilePath
                                  ? {sourceFileDirty: query !== tab.sourceFileContent}
                                  : {}),
                          }
                        : tab,
                ),
            );
        });
    };
    const tick = (ms = 0) =>
        act(async () => {
            await vi.advanceTimersByTimeAsync(ms);
        });
    const tab = (id = 't1') => hook.result.current.tabs.find((t) => t.id === id)!;
    const calls = (command: string) =>
        call.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
    return {hook, call, calls, setFolderName, onConflict, onError, type, tick, tab};
}

const saved = (path: string, version = 'v2') => Promise.resolve({path, version});

describe('useConsoleFiles', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('creates a file for a console once it has text', async () => {
        const t = setup([consoleTab({query: 'select 1'})], {
            create_linked_sql_file: () => saved('/r/Santa BO/Console.sql'),
        });
        await t.tick();
        expect(t.calls('create_linked_sql_file')).toEqual([
            {id: 'root', relativePath: 'Santa BO/Console.sql', content: 'select 1'},
        ]);
        expect(t.setFolderName).toHaveBeenCalledWith('c1', 'Santa BO');
        expect(t.tab().sourceFileLink?.folderId).toBe('root');
        expect(t.tab().sourceFilePath).toBe('/r/Santa BO/Console.sql');
        expect(t.tab().sourceFileDirty).toBe(false);
        expect(t.tab().title).toBe('Console');
    });

    it('leaves empty consoles alone', async () => {
        const t = setup([consoleTab({query: '  '})], {});
        await t.tick(5000);
        expect(t.call).not.toHaveBeenCalled();
    });

    it('picks the next name when the file exists', async () => {
        const create = vi
            .fn()
            .mockRejectedValueOnce(new Error('linked_file_exists'))
            .mockImplementation(() => saved('/r/Santa BO/Console 2.sql'));
        const t = setup([consoleTab({query: 'select 1'})], {create_linked_sql_file: create});
        await t.tick();
        expect(t.calls('create_linked_sql_file').map((args) => args.relativePath)).toEqual([
            'Santa BO/Console.sql',
            'Santa BO/Console 2.sql',
        ]);
        expect(t.tab().title).toBe('Console 2');
    });

    it('creates one file while typing during an in-flight create', async () => {
        let finish!: (value: unknown) => void;
        const t = setup([consoleTab({query: 'select 1'})], {
            create_linked_sql_file: () => new Promise((resolve) => (finish = resolve)),
            write_linked_sql_file: () => saved('/r/Santa BO/Console.sql', 'v3'),
        });
        await t.tick();
        await t.type('select 12');
        await t.type('select 123');
        expect(t.calls('create_linked_sql_file')).toHaveLength(1);
        await act(async () => finish({path: '/r/Santa BO/Console.sql', version: 'v2'}));
        expect(t.tab().sourceFileDirty).toBe(true);
        await t.tick(1000);
        expect(t.calls('write_linked_sql_file')).toEqual([
            {
                id: 'root',
                relativePath: 'Santa BO/Console.sql',
                content: 'select 123',
                expectedVersion: 'v2',
                overwrite: false,
            },
        ]);
        expect(t.tab().sourceFileDirty).toBe(false);
    });

    it('autosaves a dirty console-root tab after the debounce', async () => {
        const t = setup([linkedTab()], {
            write_linked_sql_file: () => saved('/r/Santa BO/x.sql'),
        });
        await t.tick(999);
        expect(t.calls('write_linked_sql_file')).toHaveLength(0);
        await t.tick(1);
        expect(t.calls('write_linked_sql_file')).toEqual([
            {
                id: 'root',
                relativePath: 'Santa BO/x.sql',
                content: 'ab',
                expectedVersion: 'v1',
                overwrite: false,
            },
        ]);
        expect(t.tab().sourceFileDirty).toBe(false);
        expect(t.tab().sourceFileLink?.version).toBe('v2');
    });

    it('does not autosave files from other linked folders', async () => {
        const t = setup(
            [
                linkedTab({
                    sourceFileLink: {folderId: 'other', relativePath: 'x.sql', version: 'v1'},
                }),
            ],
            {},
        );
        await t.tick(5000);
        expect(t.call).not.toHaveBeenCalled();
    });

    it('reschedules a dirty tab after its file moves', async () => {
        const t = setup([linkedTab()], {
            write_linked_sql_file: () => saved('/r/Santa BO/y.sql'),
        });
        // The editor pauses while renaming, resumes, then points the tab at the new path.
        act(() => t.hook.result.current.files.pause('t1'));
        act(() => t.hook.result.current.files.resume('t1'));
        await act(async () => {
            t.hook.result.current.setTabs((current) =>
                current.map((tab) => ({
                    ...tab,
                    sourceFilePath: '/r/Santa BO/y.sql',
                    sourceFileLink: {...tab.sourceFileLink!, relativePath: 'Santa BO/y.sql'},
                })),
            );
        });
        await t.tick(1000);
        expect(t.calls('write_linked_sql_file').map((args) => args.relativePath)).toEqual([
            'Santa BO/y.sql',
        ]);
    });

    it('does not re-send a stale version when a flush follows an in-flight save', async () => {
        let finish!: (value: unknown) => void;
        const write = vi
            .fn()
            .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
            .mockImplementation(() => saved('/r/Santa BO/x.sql', 'v3'));
        const t = setup([linkedTab()], {write_linked_sql_file: write});
        await t.tick(1000);
        let flushed: Promise<boolean> | undefined;
        act(() => {
            flushed = t.hook.result.current.files.flushBeforeClose(['t1']);
        });
        // Outside act, like the app: the chained save runs before React re-renders.
        finish({path: '/r/Santa BO/x.sql', version: 'v2'});
        await flushed;
        await t.tick();
        expect(t.calls('write_linked_sql_file')).toHaveLength(1);
    });

    it('sends the version of an in-flight save to the save chained after it', async () => {
        let finish!: (value: unknown) => void;
        const write = vi
            .fn()
            .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
            .mockImplementation(() => saved('/r/Santa BO/x.sql', 'v3'));
        const t = setup([linkedTab()], {write_linked_sql_file: write});
        await t.tick(1000);
        await t.type('abc');
        let flushed: Promise<boolean> | undefined;
        act(() => {
            flushed = t.hook.result.current.files.flushBeforeClose(['t1']);
        });
        // Outside act, like the app: the chained save runs before React re-renders.
        finish({path: '/r/Santa BO/x.sql', version: 'v2'});
        await flushed;
        await t.tick();
        expect(
            t.calls('write_linked_sql_file').map((args) => [args.content, args.expectedVersion]),
        ).toEqual([
            ['ab', 'v1'],
            ['abc', 'v2'],
        ]);
    });

    it('saves a pending edit of a tab that left the list', async () => {
        const t = setup([linkedTab()], {
            write_linked_sql_file: () => saved('/r/Santa BO/x.sql'),
        });
        // Switching connection removes the tab from this editor's list before the debounce.
        await act(async () => t.hook.result.current.setTabs([]));
        await t.tick(1000);
        expect(t.calls('write_linked_sql_file').map((args) => args.content)).toEqual(['ab']);
    });

    it('resume reschedules a dirty tab', async () => {
        const t = setup([linkedTab()], {
            write_linked_sql_file: () => saved('/r/Santa BO/x.sql'),
        });
        act(() => t.hook.result.current.files.pause('t1'));
        await t.tick(5000);
        expect(t.calls('write_linked_sql_file')).toHaveLength(0);
        act(() => t.hook.result.current.files.resume('t1'));
        await t.tick(1000);
        expect(t.calls('write_linked_sql_file')).toHaveLength(1);
    });

    it('whenIdle waits for an in-flight save', async () => {
        let finish!: (value: unknown) => void;
        const t = setup([linkedTab()], {
            write_linked_sql_file: () => new Promise((resolve) => (finish = resolve)),
        });
        await t.tick(1000);
        let idle = false;
        act(() => {
            void t.hook.result.current.files.whenIdle('t1').then(() => (idle = true));
        });
        await t.tick();
        expect(idle).toBe(false);
        await act(async () => finish({path: '/r/Santa BO/x.sql', version: 'v2'}));
        await t.tick();
        expect(idle).toBe(true);
    });

    it('reports a conflict and stops autosaving that tab', async () => {
        const t = setup([linkedTab()], {
            write_linked_sql_file: () => Promise.reject(new Error('linked_file_conflict_modified')),
        });
        await t.tick(1000);
        expect(t.onConflict).toHaveBeenCalledWith('t1', 'modified');
        await t.type('abc');
        await t.tick(5000);
        expect(t.calls('write_linked_sql_file')).toHaveLength(1);
        act(() => t.hook.result.current.files.resume('t1'));
        await t.type('abcd');
        await t.tick(1000);
        expect(t.calls('write_linked_sql_file')).toHaveLength(2);
    });

    it('reports an unavailable root once and keeps the text', async () => {
        const t = setup([consoleTab({query: 'select 1'})], {
            create_linked_sql_file: () => Promise.reject(new Error('linked_folder_unavailable')),
        });
        await t.tick();
        await t.type('select 12');
        await t.tick();
        expect(t.calls('create_linked_sql_file').length).toBeGreaterThanOrEqual(2);
        expect(t.onError).toHaveBeenCalledTimes(1);
        expect(t.tab().query).toBe('select 12');
        expect(t.tab().sourceFilePath).toBeUndefined();
    });

    it('does nothing once the root is cleared', async () => {
        // The dirty file tab is waiting on its debounce when the root is cleared.
        const t = setup([linkedTab(), consoleTab({id: 't2'})], {}, 'root');
        t.hook.rerender({root: undefined});
        await t.type('select 1', 't2');
        await t.type('abc', 't1');
        await t.tick(5000);
        expect(t.call).not.toHaveBeenCalled();
    });

    it('flushBeforeClose resolves false when the save conflicts', async () => {
        const t = setup([linkedTab()], {
            write_linked_sql_file: () => Promise.reject(new Error('linked_file_conflict_missing')),
        });
        let ok: boolean | undefined;
        await act(async () => {
            ok = await t.hook.result.current.files.flushBeforeClose(['t1']);
        });
        expect(ok).toBe(false);
        expect(t.onConflict).toHaveBeenCalledWith('t1', 'missing');
    });

    it('flushBeforeClose retries a paused tab so its dialog shows again', async () => {
        const t = setup([linkedTab()], {
            write_linked_sql_file: () => Promise.reject(new Error('linked_file_conflict_modified')),
        });
        await t.tick(1000);
        await act(async () => {
            await t.hook.result.current.files.flushBeforeClose(['t1']);
        });
        expect(t.onConflict).toHaveBeenCalledTimes(2);
    });

    it('flushBeforeClose resolves true for tabs that are not console-root tabs', async () => {
        const t = setup([consoleTab()], {});
        let ok: boolean | undefined;
        await act(async () => {
            ok = await t.hook.result.current.files.flushBeforeClose(['t1']);
        });
        expect(ok).toBe(true);
        expect(t.call).not.toHaveBeenCalled();
    });
});
