import type {Tab} from '@/types/editor';
import {isConnectCancelled} from '@/utils/connections';

const SQL_EXTENSION = /\.(sql|psql|pgsql)$/i;
// Characters no file system accepts in a name, plus path separators and controls.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARACTERS = /[/\\:*?"<>|\u0000-\u001f\u007f]/g;

/** A single path segment safe on every OS: never a separator, `..` or a dotfile. */
export function sanitizeFileName(name: string, fallback: string): string {
    const safe = name.replace(UNSAFE_CHARACTERS, '_').trim().replace(/^\.+/, '').trim();
    return safe || fallback;
}

/** Folder for a data source's consoles, unique (case-insensitively) among `taken`. */
export function pickConsoleFolderName(
    connectionName: string,
    connectionId: string,
    taken: readonly string[],
): string {
    const base = sanitizeFileName(connectionName, connectionId);
    const used = new Set(taken.map((name) => name.toLowerCase()));
    let candidate = base;
    for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${base} (${n})`;
    return candidate;
}

/** `<title>.sql` for the first attempt, `<title> <n>.sql` after that. */
export function consoleFileName(title: string, n: number): string {
    const base = sanitizeFileName(title.trim().replace(SQL_EXTENSION, ''), 'Console');
    return n <= 1 ? `${base}.sql` : `${base} ${n}.sql`;
}

export function titleFromSqlPath(relativePath: string): string {
    const name = relativePath.split('/').pop() ?? relativePath;
    return name.replace(SQL_EXTENSION, '');
}

/** The same directory with the file renamed after `newTitle`. */
export function renamedSqlPath(relativePath: string, newTitle: string): string {
    const slash = relativePath.lastIndexOf('/');
    const directory = slash === -1 ? '' : relativePath.slice(0, slash + 1);
    return directory + consoleFileName(newTitle, 1);
}

export function isConsoleRootTab(
    tab: Pick<Tab, 'sourceFileLink'>,
    rootId: string | undefined,
): boolean {
    return rootId !== undefined && tab.sourceFileLink?.folderId === rootId;
}

/** The connection whose console folder holds a file, if the file is in one. */
export function consoleFileOwner(
    folderId: string,
    relativePath: string,
    rootId: string | undefined,
    folderNames: Readonly<Record<string, string>> | undefined,
): string | undefined {
    const slash = relativePath.indexOf('/');
    if (!rootId || folderId !== rootId || slash === -1) return undefined;
    const folder = relativePath.slice(0, slash);
    return Object.entries(folderNames ?? {}).find(([, name]) => name === folder)?.[0];
}

export interface OpenOnOwnerDeps {
    /** The owner connection is already open in this window. */
    isOpen: boolean;
    /** A connection is active here, so the file can fall back to it. */
    canOpenHere: boolean;
    switchConnection: (connectionId: string) => void;
    connect: (connectionId: string) => Promise<void>;
    openFileTab: (connectionId: string) => void;
    openHere: () => void;
    onConnectFailed: (error: unknown, openedHere: boolean) => void;
}

/**
 * Opens a console-folder file on the connection that owns it. When that
 * connection cannot connect, the file still opens on the current connection;
 * the editor refuses to run it there.
 */
export async function openOnOwnerConnection(ownerId: string, deps: OpenOnOwnerDeps): Promise<void> {
    if (deps.isOpen) {
        deps.switchConnection(ownerId);
        deps.openFileTab(ownerId);
        return;
    }
    try {
        await deps.connect(ownerId);
    } catch (error) {
        if (isConnectCancelled(error)) return;
        if (deps.canOpenHere) deps.openHere();
        deps.onConnectFailed(error, deps.canOpenHere);
        return;
    }
    deps.openFileTab(ownerId);
}
