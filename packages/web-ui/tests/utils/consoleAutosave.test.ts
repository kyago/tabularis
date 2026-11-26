import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {ConsoleAutosaver, type AutosaveOutcome} from '@/utils/consoleAutosave';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return {promise, resolve};
}

describe('ConsoleAutosaver', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('debounces edits into one save', async () => {
        const save = vi.fn().mockResolvedValue('saved');
        const saver = new ConsoleAutosaver(save);
        saver.schedule('t1');
        await vi.advanceTimersByTimeAsync(200);
        saver.schedule('t1');
        await vi.advanceTimersByTimeAsync(200);
        saver.schedule('t1');
        await vi.advanceTimersByTimeAsync(999);
        expect(save).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(save).toHaveBeenCalledTimes(1);
        expect(save).toHaveBeenCalledWith('t1');
    });

    it('saves again when edited during an in-flight save', async () => {
        const first = deferred<AutosaveOutcome>();
        let active = 0;
        let maxActive = 0;
        const save = vi.fn(async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            const outcome = save.mock.calls.length === 1 ? await first.promise : 'saved';
            active--;
            return outcome;
        });
        const saver = new ConsoleAutosaver(save);
        saver.schedule('t1');
        await vi.advanceTimersByTimeAsync(1000);
        saver.schedule('t1');
        await vi.advanceTimersByTimeAsync(1000);
        expect(save).toHaveBeenCalledTimes(1);
        first.resolve('saved');
        await vi.advanceTimersByTimeAsync(0);
        expect(save).toHaveBeenCalledTimes(2);
        expect(maxActive).toBe(1);
    });

    it('pauses on conflict and ignores schedule until resume', async () => {
        const save = vi.fn().mockResolvedValueOnce('conflict').mockResolvedValue('saved');
        const saver = new ConsoleAutosaver(save);
        saver.schedule('t1');
        await vi.advanceTimersByTimeAsync(1000);
        expect(saver.isPaused('t1')).toBe(true);
        saver.schedule('t1');
        await vi.advanceTimersByTimeAsync(5000);
        expect(save).toHaveBeenCalledTimes(1);
        saver.resume('t1');
        saver.schedule('t1');
        await vi.advanceTimersByTimeAsync(1000);
        expect(save).toHaveBeenCalledTimes(2);
    });

    it('flush saves immediately and reports the outcome', async () => {
        const save = vi
            .fn()
            .mockResolvedValueOnce('saved')
            .mockResolvedValueOnce('error')
            .mockResolvedValueOnce('conflict');
        const saver = new ConsoleAutosaver(save);
        saver.schedule('t1');
        await expect(saver.flush('t1')).resolves.toBe(true);
        expect(save).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(2000);
        expect(save).toHaveBeenCalledTimes(1);
        await expect(saver.flush('t1')).resolves.toBe(false);
        await expect(saver.flush('t1')).resolves.toBe(false);
    });

    it('flush waits for an in-flight save, then saves the latest edit', async () => {
        const first = deferred<AutosaveOutcome>();
        const save = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue('saved');
        const saver = new ConsoleAutosaver(save);
        saver.schedule('t1');
        await vi.advanceTimersByTimeAsync(1000);
        const flushed = saver.flush('t1');
        first.resolve('saved');
        await expect(flushed).resolves.toBe(true);
        expect(save).toHaveBeenCalledTimes(2);
    });

    it('flush on a paused tab returns false without saving', async () => {
        const save = vi.fn().mockResolvedValue('saved');
        const saver = new ConsoleAutosaver(save);
        saver.pause('t1');
        await expect(saver.flush('t1')).resolves.toBe(false);
        expect(save).not.toHaveBeenCalled();
    });

    it('flushAll saves every scheduled tab', async () => {
        const save = vi.fn().mockResolvedValue('saved');
        const saver = new ConsoleAutosaver(save);
        saver.schedule('t1');
        saver.schedule('t2');
        await saver.flushAll();
        expect(save.mock.calls.map(([id]) => id).sort()).toEqual(['t1', 't2']);
    });

    it('dispose cancels pending timers', async () => {
        const save = vi.fn().mockResolvedValue('saved');
        const saver = new ConsoleAutosaver(save);
        saver.schedule('t1');
        saver.dispose();
        await vi.advanceTimersByTimeAsync(5000);
        expect(save).not.toHaveBeenCalled();
    });
});
