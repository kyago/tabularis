export type AutosaveOutcome = 'saved' | 'conflict' | 'error';

interface TabState {
    timer: ReturnType<typeof setTimeout> | null;
    /** Last save in the tab's chain; the next save starts only after it settles. */
    tail: Promise<unknown>;
    /** A save that is chained but has not started yet; further requests join it. */
    queued: Promise<AutosaveOutcome> | null;
    paused: boolean;
}

/**
 * Debounced per-tab saves for console files. Saves of one tab never overlap;
 * edits made while a save runs are saved once more after it. A conflict pauses
 * the tab until `resume`, so the conflict dialog decides what happens next.
 */
export class ConsoleAutosaver {
    private readonly tabs = new Map<string, TabState>();
    private readonly save: (tabId: string) => Promise<AutosaveOutcome>;
    private readonly delayMs: number;

    constructor(save: (tabId: string) => Promise<AutosaveOutcome>, delayMs = 1000) {
        this.save = save;
        this.delayMs = delayMs;
    }

    schedule(tabId: string): void {
        const state = this.state(tabId);
        if (state.paused) return;
        this.clearTimer(state);
        state.timer = setTimeout(() => {
            state.timer = null;
            void this.enqueue(tabId);
        }, this.delayMs);
    }

    async flush(tabId: string): Promise<boolean> {
        const state = this.state(tabId);
        this.clearTimer(state);
        if (state.paused) return false;
        return (await this.enqueue(tabId)) === 'saved';
    }

    async flushAll(): Promise<void> {
        const pending = [...this.tabs].filter(([, state]) => state.timer || state.queued);
        await Promise.all(pending.map(([tabId]) => this.flush(tabId)));
    }

    /** Resolves once every save chained for the tab has settled. */
    async idle(tabId: string): Promise<void> {
        await this.tabs.get(tabId)?.tail;
    }

    pause(tabId: string): void {
        const state = this.state(tabId);
        this.clearTimer(state);
        state.paused = true;
    }

    resume(tabId: string): void {
        this.state(tabId).paused = false;
    }

    isPaused(tabId: string): boolean {
        return this.tabs.get(tabId)?.paused ?? false;
    }

    forget(tabId: string): void {
        const state = this.tabs.get(tabId);
        if (state) this.clearTimer(state);
        this.tabs.delete(tabId);
    }

    dispose(): void {
        for (const state of this.tabs.values()) this.clearTimer(state);
        this.tabs.clear();
    }

    private enqueue(tabId: string): Promise<AutosaveOutcome> {
        const state = this.state(tabId);
        if (state.queued) return state.queued;
        const run = state.tail.then(async (): Promise<AutosaveOutcome> => {
            state.queued = null;
            if (state.paused) return 'conflict';
            const outcome = await this.save(tabId).catch((): AutosaveOutcome => 'error');
            if (outcome === 'conflict') state.paused = true;
            return outcome;
        });
        state.queued = run;
        state.tail = run;
        return run;
    }

    private state(tabId: string): TabState {
        let state = this.tabs.get(tabId);
        if (!state) {
            state = {timer: null, tail: Promise.resolve(), queued: null, paused: false};
            this.tabs.set(tabId, state);
        }
        return state;
    }

    private clearTimer(state: TabState): void {
        if (state.timer) clearTimeout(state.timer);
        state.timer = null;
    }
}
