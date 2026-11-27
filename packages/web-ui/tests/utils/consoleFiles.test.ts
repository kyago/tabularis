import {describe, expect, it} from 'vitest';
import {
    consoleFileName,
    consoleFileOwner,
    isConsoleRootTab,
    pickConsoleFolderName,
    renamedSqlPath,
    sanitizeFileName,
    titleFromSqlPath,
} from '@/utils/consoleFiles';

describe('consoleFiles', () => {
    it('sanitizes path separators and dot prefixes', () => {
        expect(sanitizeFileName('../a/b:c', 'x')).toBe('_a_b_c');
        expect(sanitizeFileName('  ', 'x')).toBe('x');
        expect(sanitizeFileName('.env', 'x')).toBe('env');
        expect(sanitizeFileName('..', 'x')).toBe('x');
        expect(sanitizeFileName('a\u0001b', 'x')).toBe('a_b');
    });

    it('picks a data source folder name and de-duplicates it case-insensitively', () => {
        expect(pickConsoleFolderName('Santa BO 3 PROD', 'c1', [])).toBe('Santa BO 3 PROD');
        expect(pickConsoleFolderName('Santa BO 3 PROD', 'c1', ['santa bo 3 prod'])).toBe(
            'Santa BO 3 PROD (2)',
        );
        expect(
            pickConsoleFolderName('Santa BO 3 PROD', 'c1', [
                'santa bo 3 prod',
                'Santa BO 3 PROD (2)',
            ]),
        ).toBe('Santa BO 3 PROD (3)');
        expect(pickConsoleFolderName('///', 'c1', [])).toBe('___');
        expect(pickConsoleFolderName('', 'c1', [])).toBe('c1');
    });

    it('names console files with a numeric suffix after the first', () => {
        expect(consoleFileName('Console', 1)).toBe('Console.sql');
        expect(consoleFileName('Console', 3)).toBe('Console 3.sql');
        expect(consoleFileName('daily.sql', 1)).toBe('daily.sql');
        expect(consoleFileName('', 1)).toBe('Console.sql');
    });

    it('derives titles and rename targets from relative paths', () => {
        expect(titleFromSqlPath('A/b/daily.sql')).toBe('daily');
        expect(titleFromSqlPath('x.PSQL')).toBe('x');
        expect(renamedSqlPath('A/x.sql', 'y')).toBe('A/y.sql');
        expect(renamedSqlPath('x.sql', 'y.sql')).toBe('y.sql');
        expect(renamedSqlPath('A/x.sql', 'a/b')).toBe('A/a_b.sql');
    });

    it('recognises tabs whose file lives in the console root', () => {
        const link = {folderId: 'r', relativePath: 'a/x.sql', version: 'v'};
        expect(isConsoleRootTab({sourceFileLink: link}, 'r')).toBe(true);
        expect(isConsoleRootTab({sourceFileLink: link}, 'other')).toBe(false);
        expect(isConsoleRootTab({sourceFileLink: link}, undefined)).toBe(false);
        expect(isConsoleRootTab({}, 'r')).toBe(false);
    });

    it('finds the connection that owns a file in the console folder', () => {
        const names = {c1: 'Santa BO', c2: 'Santa DWH'};
        expect(consoleFileOwner('r', 'Santa DWH/report.sql', 'r', names)).toBe('c2');
        expect(consoleFileOwner('r', 'Santa BO/a/b.sql', 'r', names)).toBe('c1');
        expect(consoleFileOwner('r', 'loose.sql', 'r', names)).toBeUndefined();
        expect(consoleFileOwner('r', 'Unknown/x.sql', 'r', names)).toBeUndefined();
        expect(consoleFileOwner('other', 'Santa BO/x.sql', 'r', names)).toBeUndefined();
        expect(consoleFileOwner('r', 'Santa BO/x.sql', undefined, names)).toBeUndefined();
    });
});
