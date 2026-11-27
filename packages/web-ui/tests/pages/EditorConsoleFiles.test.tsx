import {useCallback, useRef, useState} from 'react';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {createAutoRefreshSchedule, type AutoRefreshSchedule} from '@/utils/autoRefresh';
import type {Tab} from '@/types/editor';

// Console tabs backed by files in the console root folder: closing flushes
// first, renaming renames the file, and conflicts are shown one at a time.

const mocks = vi.hoisted(() => ({
    noop: vi.fn(),
    guard: vi.fn().mockResolvedValue(true),
    location: {state: null, pathname: '/editor', key: 'test'},
    settings: {
        resultPageSize: 100,
        csvIncludeHeaders: true,
        consoleRootFolderId: 'r',
        consoleFolderNames: {'connection-1': 'Santa BO'},
    },
    showAlert: vi.fn(),
    closeTab: vi.fn(),
    capabilities: {schemas: true, sql_dialect: 'postgres', identifier_quote: '"'} as Record<
        string,
        unknown
    >,
    selectedDatabases: [] as string[],
    t: (key: string) => key,
}));
vi.mock('@/hooks/useTabularisClient', () => import('../support/tauriBackedHooks'));
vi.mock('@/hooks/usePlatformCapabilities', () => import('../support/tauriBackedHooks'));
vi.mock('react-i18next', () => ({useTranslation: () => ({t: mocks.t})}));
vi.mock('lucide-react', async (importOriginal) => await importOriginal());
vi.mock('react-router-dom', () => ({
    useLocation: () => mocks.location,
    useNavigate: () => mocks.noop,
}));
vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn().mockResolvedValue(() => {}),
    emit: vi.fn(),
}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeConnectionId: 'connection-1',
        activeDriver: 'postgres',
        activeSchema: 'public',
        activeCapabilities: mocks.capabilities,
        activeDatabaseName: 'testdb',
        activeConnectionName: 'Test',
        connections: [],
        tables: [],
        views: [],
        materializedViews: [],
        selectedDatabases: mocks.selectedDatabases,
    }),
}));
vi.mock('@/hooks/useDrivers', () => ({useDrivers: () => ({allDrivers: []})}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: mocks.settings, updateSetting: mocks.noop}),
}));
vi.mock('@/hooks/useConnectionLayoutContext', () => ({
    useConnectionLayoutContext: () => ({explorerConnectionId: null}),
}));
vi.mock('@/hooks/useSavedQueries', () => ({
    useSavedQueries: () => ({saveQuery: mocks.noop}),
}));
vi.mock('@/hooks/useQueryHistory', () => ({
    useQueryHistory: () => ({addEntry: mocks.noop}),
}));
vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: () => ({matchesShortcut: mocks.noop, isMac: false}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: mocks.showAlert})}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: mocks.noop})}));
vi.mock('@/hooks/useProductionGuard', () => ({useProductionGuard: () => mocks.guard}));
vi.mock('@/hooks/useQueryGuards', () => ({
    useQueryGuards: () => ({guardQuery: mocks.guard, pending: null, resolve: mocks.noop}),
}));
vi.mock('@/hooks/useSqlAutocompleteRegistration', () => ({
    useSqlAutocompleteRegistration: () => {},
}));
vi.mock('@/components/modals/AiQueryModal', () => ({AiQueryModal: () => null}));
vi.mock('@/components/modals/AiExplainModal', () => ({AiExplainModal: () => null}));
vi.mock('@/components/modals/VisualExplainModal', () => ({VisualExplainModal: () => null}));
vi.mock('@/components/modals/NewRowModal', () => ({NewRowModal: () => null}));
vi.mock('@/components/modals/QuerySelectionModal', () => ({
    QuerySelectionModal: () => null,
}));
vi.mock('@/components/modals/ConfirmModal', () => ({ConfirmModal: () => null}));
vi.mock('@/components/modals/ExplainSelectionModal', () => ({
    ExplainSelectionModal: () => null,
}));
vi.mock('@/components/modals/TabSwitcherModal', () => ({TabSwitcherModal: () => null}));
vi.mock('@/components/modals/QueryModal', () => ({QueryModal: () => null}));
vi.mock('@/components/modals/QueryParamsModal', () => ({QueryParamsModal: () => null}));
vi.mock('@/components/modals/ErrorModal', () => ({ErrorModal: () => null}));
vi.mock('@/components/modals/ExportProgressModal', () => ({
    ExportProgressModal: () => null,
}));
vi.mock('@/components/ui/AiDropdownButton', () => ({AiDropdownButton: () => null}));
vi.mock('@/components/ui/MultiResultPanel', () => ({MultiResultPanel: () => null}));
vi.mock('@/components/ui/VisualQueryBuilder', () => ({VisualQueryBuilder: () => null}));
vi.mock('@/components/ui/ContextMenu', () => ({ContextMenu: () => null}));
vi.mock('@/components/ui/SqlEditorWrapper', () => ({SqlEditorWrapper: () => null}));
vi.mock('@/components/ui/TableToolbar', () => ({TableToolbar: () => null}));
vi.mock('@/components/ui/RelatedRecordsPanel', () => ({RelatedRecordsPanel: () => null}));
vi.mock('@/components/ui/DataGrid', () => ({DataGrid: () => null}));
vi.mock('@/components/notebook/NotebookView', () => ({NotebookView: () => null}));
vi.mock('@/components/users/UserManagementView', () => ({UserManagementView: () => null}));
vi.mock('@/components/layout/CommandPaletteScopeBridge', () => ({
    CommandPaletteScopeBridge: () => null,
}));

const rootTab = (id: string, title: string, overrides: Partial<Tab> = {}): Tab => ({
    id,
    connectionId: 'connection-1',
    title,
    type: 'console',
    query: 'select 1',
    result: null,
    error: '',
    executionTime: null,
    page: 1,
    activeTable: null,
    pkColumns: null,
    isEditorOpen: false,
    sourceFilePath: `/sql/Santa BO/${title}.sql`,
    sourceFileContent: 'select 1',
    sourceFileDirty: false,
    sourceFileLink: {folderId: 'r', relativePath: `Santa BO/${title}.sql`, version: 'v1'},
    ...overrides,
});
const dirty = {query: 'select 2', sourceFileDirty: true};

function Harness({initialTabs}: {initialTabs: Tab[]}) {
    const [tabs, setTabs] = useState(initialTabs);
    const [activeTabId, setActiveTabId] = useState(initialTabs[0].id);
    const schedules = useRef(new Map<string, AutoRefreshSchedule>());
    const getAutoRefreshSchedule = useCallback((id: string) => {
        let schedule = schedules.current.get(id);
        if (!schedule) {
            schedule = createAutoRefreshSchedule();
            schedules.current.set(id, schedule);
        }
        return schedule;
    }, []);
    const updateTab = useCallback(
        (id: string, patch: Partial<Tab> | ((tab: Tab) => Partial<Tab>)) =>
            setTabs((current) =>
                current.map((tab) =>
                    tab.id === id
                        ? {...tab, ...(typeof patch === 'function' ? patch(tab) : patch)}
                        : tab,
                ),
            ),
        [],
    );
    const value = {
        tabs,
        activeTabId,
        activeTab: tabs.find((tab) => tab.id === activeTabId) ?? null,
        getAutoRefreshSchedule,
        updateTab,
        setActiveTabId,
        addTab: mocks.noop,
        openNotebook: mocks.noop,
        closeTab: mocks.closeTab,
        closeAllTabs: mocks.noop,
        closeOtherTabs: mocks.noop,
        closeTabsToLeft: mocks.noop,
        closeTabsToRight: mocks.noop,
        reorderTab: mocks.noop,
        updateResultEntry: mocks.noop,
        getSchema: mocks.noop,
        reopenClosedTab: mocks.noop,
        canReopenClosedTab: false,
    } as EditorContextType;
    return (
        <EditorContext.Provider value={value}>
            <Editor />
        </EditorContext.Provider>
    );
}

type Handler = (args: Record<string, unknown>) => Promise<unknown>;
function backend(handlers: Record<string, Handler>) {
    vi.mocked(invoke).mockImplementation(((command: string, args?: Record<string, unknown>) =>
        handlers[command] ? handlers[command](args ?? {}) : Promise.resolve([])) as never);
}
const calls = (command: string) =>
    vi
        .mocked(invoke)
        .mock.calls.filter(([name]) => name === command)
        .map(([, args]) => args);
const conflict = () => Promise.reject(new Error('linked_file_conflict_modified'));

describe('Editor console files', () => {
    beforeEach(() => {
        vi.mocked(invoke).mockReset();
        mocks.showAlert.mockReset();
        mocks.closeTab.mockReset();
    });

    it('keeps a tab open when its flush fails', async () => {
        backend({write_linked_sql_file: conflict});
        render(<Harness initialTabs={[rootTab('t1', 'Console', dirty)]} />);
        fireEvent.click(screen.getByRole('button', {name: 'editor.closeTab'}));
        expect(await screen.findByText('linkedFolders.conflict.reload')).toBeInTheDocument();
        expect(mocks.closeTab).not.toHaveBeenCalled();
    });

    it('closes a console-root tab without the unsaved prompt after a successful flush', async () => {
        backend({
            write_linked_sql_file: () =>
                Promise.resolve({path: '/sql/Santa BO/Console.sql', version: 'v2'}),
        });
        render(<Harness initialTabs={[rootTab('t1', 'Console', dirty)]} />);
        fireEvent.click(screen.getByRole('button', {name: 'editor.closeTab'}));
        await waitFor(() => expect(mocks.closeTab).toHaveBeenCalledWith('t1'));
        expect(calls('write_linked_sql_file')).toHaveLength(1);
    });

    it('renames the file when a console-root tab is renamed', async () => {
        backend({
            rename_linked_sql_file: () =>
                Promise.resolve({path: '/sql/Santa BO/daily.sql', version: 'v1'}),
        });
        render(<Harness initialTabs={[rootTab('t1', 'Console')]} />);
        fireEvent.doubleClick(screen.getByText('Console'));
        const input = screen.getByRole('textbox', {name: 'editor.renameTab'});
        fireEvent.change(input, {target: {value: 'daily'}});
        fireEvent.keyDown(input, {key: 'Enter'});
        await waitFor(() =>
            expect(calls('rename_linked_sql_file')).toEqual([
                {id: 'r', from: 'Santa BO/Console.sql', to: 'Santa BO/daily.sql'},
            ]),
        );
        expect(await screen.findByText('daily')).toBeInTheDocument();
    });

    it('waits for an in-flight save before renaming the file', async () => {
        let finish!: (value: unknown) => void;
        backend({
            write_linked_sql_file: () => new Promise((resolve) => (finish = resolve)),
            rename_linked_sql_file: () =>
                Promise.resolve({path: '/sql/Santa BO/daily.sql', version: 'v2'}),
        });
        render(<Harness initialTabs={[rootTab('t1', 'Console', dirty)]} />);
        await waitFor(() => expect(calls('write_linked_sql_file')).toHaveLength(1), {
            timeout: 3000,
        });
        fireEvent.doubleClick(screen.getByText('Console'));
        const input = screen.getByRole('textbox', {name: 'editor.renameTab'});
        fireEvent.change(input, {target: {value: 'daily'}});
        fireEvent.keyDown(input, {key: 'Enter'});
        await act(async () => {});
        expect(calls('rename_linked_sql_file')).toHaveLength(0);
        await act(async () => finish({path: '/sql/Santa BO/Console.sql', version: 'v2'}));
        await waitFor(() => expect(calls('rename_linked_sql_file')).toHaveLength(1));
    });

    it('reverts the title when the rename fails', async () => {
        backend({rename_linked_sql_file: () => Promise.reject(new Error('linked_file_exists'))});
        render(<Harness initialTabs={[rootTab('t1', 'Console')]} />);
        fireEvent.doubleClick(screen.getByText('Console'));
        const input = screen.getByRole('textbox', {name: 'editor.renameTab'});
        fireEvent.change(input, {target: {value: 'daily'}});
        fireEvent.keyDown(input, {key: 'Enter'});
        await waitFor(() => expect(mocks.showAlert).toHaveBeenCalled());
        expect(screen.getByText('Console')).toBeInTheDocument();
        expect(screen.queryByText('daily')).toBeNull();
    });

    it('refuses to run a console file that belongs to another connection', async () => {
        mocks.settings.consoleFolderNames = {
            'connection-1': 'Santa BO',
            'connection-2': 'Santa DWH',
        };
        backend({});
        render(
            <Harness
                initialTabs={[
                    rootTab('t1', 'report', {
                        sourceFileLink: {
                            folderId: 'r',
                            relativePath: 'Santa DWH/report.sql',
                            version: 'v1',
                        },
                    }),
                ]}
            />,
        );
        fireEvent.click(screen.getByRole('button', {name: /^editor\.run/}));
        await waitFor(() => expect(mocks.showAlert).toHaveBeenCalled());
        expect(String(mocks.showAlert.mock.calls[0][0])).toContain('consoleFiles.otherConnection');
        expect(calls('execute_query')).toHaveLength(0);
        mocks.settings.consoleFolderNames = {'connection-1': 'Santa BO'};
    });

    it('shows queued conflicts one after another', async () => {
        backend({
            write_linked_sql_file: conflict,
            read_linked_sql_file: (args) =>
                Promise.resolve({path: `/sql/${args.relativePath}`, content: 'x', version: 'v9'}),
        });
        render(
            <Harness
                initialTabs={[rootTab('t1', 'Console', dirty), rootTab('t2', 'Other', dirty)]}
            />,
        );
        await waitFor(() => expect(calls('write_linked_sql_file')).toHaveLength(2), {
            timeout: 3000,
        });
        fireEvent.click(await screen.findByText('linkedFolders.conflict.reload'));
        await waitFor(() => expect(calls('read_linked_sql_file')).toHaveLength(1));
        fireEvent.click(await screen.findByText('linkedFolders.conflict.reload'));
        await waitFor(() =>
            expect(calls('read_linked_sql_file').map((args) => args?.relativePath)).toEqual([
                'Santa BO/Console.sql',
                'Santa BO/Other.sql',
            ]),
        );
        await act(async () => {});
        expect(screen.queryByText('linkedFolders.conflict.reload')).toBeNull();
    });
});
