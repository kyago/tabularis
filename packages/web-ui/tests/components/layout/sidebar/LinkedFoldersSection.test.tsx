import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {LinkedFoldersSection} from '@/components/layout/sidebar/LinkedFoldersSection';

const mocks = vi.hoisted(() => ({
    settings: {} as {consoleRootFolderId?: string; consoleFolderNames?: Record<string, string>},
    updateSetting: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/hooks/useTabularisClient', () => import('../../../support/tauriBackedHooks'));
vi.mock('@/hooks/usePlatformCapabilities', () => import('../../../support/tauriBackedHooks'));
vi.mock('react-i18next', () => ({useTranslation: () => ({t: (key: string) => key})}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: mocks.settings, updateSetting: mocks.updateSetting}),
}));
vi.mock('@/hooks/useDatabase', () => ({useDatabase: () => ({activeConnectionId: 'c1'})}));
vi.mock('@/components/modals/LinkedFolderGitModal', () => ({LinkedFolderGitModal: () => null}));

function backend() {
    vi.mocked(invoke).mockImplementation(((command: string, args?: {relativePath?: string}) => {
        if (command === 'list_linked_folders') {
            return Promise.resolve([{id: 'r', name: 'sql', path: '/sql', available: true}]);
        }
        if (command === 'list_linked_directory') {
            return Promise.resolve({
                entries:
                    args?.relativePath === ''
                        ? [{name: 'Santa BO', relativePath: 'Santa BO', kind: 'directory'}]
                        : [],
                truncated: false,
            });
        }
        return Promise.resolve(undefined);
    }) as never);
}
const listedPaths = () =>
    vi
        .mocked(invoke)
        .mock.calls.filter(([name]) => name === 'list_linked_directory')
        .map(([, args]) => (args as {relativePath: string}).relativePath);

const renderSection = () =>
    render(<LinkedFoldersSection openFiles={new Map()} onOpenFile={vi.fn()} />);

describe('LinkedFoldersSection console folder', () => {
    beforeEach(() => {
        vi.mocked(invoke).mockReset();
        mocks.updateSetting.mockClear();
        mocks.settings = {};
        backend();
    });

    it('toggles the console folder setting', async () => {
        const {unmount} = renderSection();
        const button = await screen.findByRole('button', {
            name: 'linkedFolders.useAsConsoleFolder',
        });
        expect(button).toHaveAttribute('aria-pressed', 'false');
        fireEvent.click(button);
        expect(mocks.updateSetting).toHaveBeenCalledWith('consoleRootFolderId', 'r');
        unmount();

        mocks.settings = {consoleRootFolderId: 'r'};
        renderSection();
        const pressed = await screen.findByRole('button', {
            name: 'linkedFolders.useAsConsoleFolder',
        });
        expect(pressed).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(pressed);
        expect(mocks.updateSetting).toHaveBeenLastCalledWith('consoleRootFolderId', '');
    });

    it('clears the console folder when it is unlinked', async () => {
        mocks.settings = {consoleRootFolderId: 'r'};
        renderSection();
        fireEvent.click(await screen.findByRole('button', {name: 'linkedFolders.unlink'}));
        await waitFor(() =>
            expect(mocks.updateSetting).toHaveBeenCalledWith('consoleRootFolderId', ''),
        );
    });

    it('expands the active data source folder', async () => {
        mocks.settings = {consoleRootFolderId: 'r', consoleFolderNames: {c1: 'Santa BO'}};
        renderSection();
        await waitFor(() => expect(listedPaths()).toEqual(['', 'Santa BO']));
    });

    it('treats an empty console root as off', async () => {
        mocks.settings = {consoleRootFolderId: ''};
        renderSection();
        const button = await screen.findByRole('button', {
            name: 'linkedFolders.useAsConsoleFolder',
        });
        expect(button).toHaveAttribute('aria-pressed', 'false');
    });

    it('re-lists an expanded folder when a newly saved console file is missing from it', async () => {
        mocks.settings = {consoleRootFolderId: 'r', consoleFolderNames: {c1: 'Other'}};
        const {rerender} = renderSection();
        await waitFor(() => expect(listedPaths()).toEqual(['']));
        // A console was just saved as r:Other/Console.sql; the root listing predates it.
        rerender(
            <LinkedFoldersSection
                openFiles={new Map([['r:Other/Console.sql', {dirty: false}]])}
                onOpenFile={vi.fn()}
            />,
        );
        await waitFor(() => expect(listedPaths()).toEqual(['', '']));
        // Still missing after the re-list (fixture never lists "Other"): no endless reloads.
        await new Promise((resolve) => setTimeout(resolve, 20));
        rerender(
            <LinkedFoldersSection
                openFiles={new Map([['r:Other/Console.sql', {dirty: false}]])}
                onOpenFile={vi.fn()}
            />,
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(listedPaths()).toEqual(['', '']);
    });

    it('expands only the root while the data source has no folder yet', async () => {
        mocks.settings = {consoleRootFolderId: 'r', consoleFolderNames: {c1: 'Other'}};
        renderSection();
        await waitFor(() => expect(listedPaths()).toEqual(['']));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(listedPaths()).toEqual(['']);
    });
});
