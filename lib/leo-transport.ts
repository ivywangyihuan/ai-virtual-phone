export type SSEEvent = { event: string; data: Record<string, unknown> };

function parseSseFrame(frame: string): SSEEvent | null {
    const event = frame.match(/^event:\s?(.*)$/m)?.[1] ?? "message";
    const data = frame.split(/\r?\n/)
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).replace(/^ /, ""))
        .join("\n");
    if (!data) return null;
    return { event, data: JSON.parse(data) as Record<string, unknown> };
}

async function* parseSseStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<SSEEvent> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
        while (true) {
            const { done, value } = await reader.read();
            buffer += decoder.decode(value, { stream: !done });
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop() ?? "";
            for (const frame of frames) {
                const parsed = parseSseFrame(frame);
                if (parsed) yield parsed;
            }
            if (done) break;
        }
        if (buffer.trim()) {
            const parsed = parseSseFrame(buffer);
            if (parsed) yield parsed;
        }
    } finally {
        reader.releaseLock();
    }
}

export type LeoConversationEvent = {
    event_id: string;
    role: "ivy" | "leo";
    content: string;
    occurred_at: string;
    sequence_no: number;
};

export type LeoHistoryPage = {
    messages: LeoConversationEvent[];
    next_before_sequence_no: number | null;
};

export type LeoUiMessage = {
    id: string;
    eventId: string;
    role: "user" | "assistant";
    content: string;
    createdAt: string;
    status: "sent";
};

export type LeoPendingRequest = {
    clientMessageId: string;
    content: string;
    createdAt: string;
};

export type LeoConversationStatus = {
    status: "generating" | "completed" | "failed_retryable";
    event_id: string | null;
    content: string | null;
};

export type LeoCompletion = {
    clientMessageId: string;
    eventId: string;
};

export class LeoGatewayError extends Error {
    readonly status: number;
    readonly detail?: string;
    readonly retryable: boolean;

    constructor(message: string, status: number, detail?: string, retryable = false) {
        super(message);
        this.name = "LeoGatewayError";
        this.status = status;
        this.detail = detail;
        this.retryable = retryable;
    }
}

export const LEO_PENDING_STORAGE_KEY = "leo.gateway.pending-request";
const BUSY_DETAIL = "conversation generation already active";

type LeoTransportOptions = {
    fetchImpl?: typeof fetch;
    storage?: Storage | null;
    basePath?: string;
    pollIntervalMs?: number;
    timeoutMs?: number;
    uuid?: () => string;
};

function browserSessionStorage(): Storage | null {
    try {
        return typeof globalThis.sessionStorage === "undefined" ? null : globalThis.sessionStorage;
    } catch {
        return null;
    }
}

function makeUuid(): string {
    const randomUuid = globalThis.crypto?.randomUUID;
    if (typeof randomUuid === "function") return randomUuid.call(globalThis.crypto);
    return `leo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

async function readError(response: Response): Promise<{ detail?: string }> {
    try {
        const body = await response.clone().json() as { detail?: unknown };
        return typeof body.detail === "string" ? { detail: body.detail } : {};
    } catch {
        return {};
    }
}

function ensureHistoryEvent(value: unknown): LeoConversationEvent {
    if (typeof value !== "object" || value === null) throw new LeoGatewayError("Invalid Leo history event", 502);
    const item = value as Record<string, unknown>;
    if (typeof item.event_id !== "string" || (item.role !== "ivy" && item.role !== "leo") || typeof item.content !== "string" || typeof item.occurred_at !== "string" || typeof item.sequence_no !== "number") {
        throw new LeoGatewayError("Invalid Leo history event", 502);
    }
    return {
        event_id: item.event_id,
        role: item.role,
        content: item.content,
        occurred_at: item.occurred_at,
        sequence_no: item.sequence_no,
    };
}

function parseHistory(value: unknown): LeoHistoryPage {
    if (typeof value !== "object" || value === null) throw new LeoGatewayError("Invalid Leo history response", 502);
    const item = value as Record<string, unknown>;
    if (!Array.isArray(item.messages) || (item.next_before_sequence_no !== null && typeof item.next_before_sequence_no !== "number")) {
        throw new LeoGatewayError("Invalid Leo history response", 502);
    }
    return {
        messages: item.messages.map(ensureHistoryEvent),
        next_before_sequence_no: item.next_before_sequence_no as number | null,
    };
}

function parseStatus(value: unknown): LeoConversationStatus {
    if (typeof value !== "object" || value === null) throw new LeoGatewayError("Invalid Leo request status", 502);
    const item = value as Record<string, unknown>;
    if (item.status !== "generating" && item.status !== "completed" && item.status !== "failed_retryable") {
        throw new LeoGatewayError("Invalid Leo request status", 502);
    }
    if (item.event_id !== null && typeof item.event_id !== "string") throw new LeoGatewayError("Invalid Leo request status", 502);
    if (item.content !== null && typeof item.content !== "string") throw new LeoGatewayError("Invalid Leo request status", 502);
    return {
        status: item.status,
        event_id: item.event_id as string | null,
        content: item.content as string | null,
    };
}

function completedEvent(clientMessageId: string, value: Record<string, unknown>): LeoCompletion | null {
    const eventId = typeof value.event_id === "string" ? value.event_id : null;
    if (!eventId) return null;
    return { clientMessageId, eventId };
}

export function mapCanonicalEvents(events: LeoConversationEvent[]): LeoUiMessage[] {
    const seen = new Set<string>();
    return [...events]
        .sort((a, b) => a.sequence_no - b.sequence_no)
        .filter(event => {
            if (seen.has(event.event_id)) return false;
            seen.add(event.event_id);
            return true;
        })
        .map(event => ({
            id: event.event_id,
            eventId: event.event_id,
            role: event.role === "ivy" ? "user" : "assistant",
            content: event.content,
            createdAt: event.occurred_at,
            status: "sent" as const,
        }));
}

export function createOptimisticLeoMessage(sessionId: string, pending: LeoPendingRequest): {
    id: string;
    eventId: string;
    sessionId: string;
    role: "user";
    content: string;
    createdAt: string;
    status: "sending";
} {
    return {
        id: pending.clientMessageId,
        eventId: "",
        sessionId,
        role: "user",
        content: pending.content,
        createdAt: pending.createdAt,
        status: "sending",
    };
}

export function mergeCanonicalWithPending(
    canonical: LeoUiMessage[],
    pending: LeoPendingRequest | null,
): Array<LeoUiMessage | ReturnType<typeof createOptimisticLeoMessage>> {
    if (!pending) return canonical;
    const pendingTime = new Date(pending.createdAt).getTime();
    const alreadyCanonical = canonical.some(message =>
        message.role === "user"
        && message.content === pending.content
        && (Number.isNaN(pendingTime) || new Date(message.createdAt).getTime() >= pendingTime - 60_000),
    );
    return alreadyCanonical ? canonical : [...canonical, createOptimisticLeoMessage("leo", pending)];
}

export class LeoTransport {
    private readonly fetchImpl: typeof fetch;
    private readonly storage: Storage | null;
    private readonly basePath: string;
    private readonly pollIntervalMs: number;
    private readonly timeoutMs: number;
    private readonly uuid: () => string;

    constructor(options: LeoTransportOptions = {}) {
        // Keep the browser's required Window receiver when the transport
        // invokes fetch through its stored implementation.
        this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
        this.storage = options.storage === undefined ? browserSessionStorage() : options.storage;
        this.basePath = (options.basePath ?? "/v1").replace(/\/$/, "");
        this.pollIntervalMs = options.pollIntervalMs ?? 500;
        this.timeoutMs = options.timeoutMs ?? 120_000;
        this.uuid = options.uuid ?? makeUuid;
    }

    createClientMessageId(): string {
        return this.uuid();
    }

    readPendingRequest(): LeoPendingRequest | null {
        try {
            const raw = this.storage?.getItem(LEO_PENDING_STORAGE_KEY);
            if (!raw) return null;
            const value = JSON.parse(raw) as Partial<LeoPendingRequest>;
            if (typeof value.clientMessageId !== "string" || typeof value.content !== "string" || typeof value.createdAt !== "string") return null;
            return { clientMessageId: value.clientMessageId, content: value.content, createdAt: value.createdAt };
        } catch {
            return null;
        }
    }

    rememberPendingRequest(request: LeoPendingRequest): void {
        try { this.storage?.setItem(LEO_PENDING_STORAGE_KEY, JSON.stringify(request)); } catch { /* optional reconnect aid */ }
    }

    clearPendingRequest(clientMessageId?: string): void {
        try {
            if (!clientMessageId || this.readPendingRequest()?.clientMessageId === clientMessageId) this.storage?.removeItem(LEO_PENDING_STORAGE_KEY);
        } catch { /* optional reconnect aid */ }
    }

    async createOrRestoreSession(accessSecret?: string, signal?: AbortSignal): Promise<void> {
        if (accessSecret !== undefined) {
            await this.requestJson(`${this.basePath}/gateway/session`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ access_secret: accessSecret }),
                signal,
            });
        }
        await this.loadCanonicalHistory(signal);
    }

    /** Ask the same-origin server proxy to inject its server-only login secret. */
    async restoreWithServerSession(signal?: AbortSignal): Promise<void> {
        await this.requestJson(`${this.basePath}/gateway/session`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal,
        });
        await this.loadCanonicalHistory(signal);
    }

    async loadCanonicalHistory(signal?: AbortSignal): Promise<LeoConversationEvent[]> {
        const all: LeoConversationEvent[] = [];
        let before: number | undefined;
        for (let page = 0; page < 100; page += 1) {
            const params = new URLSearchParams({ limit: "100" });
            if (before !== undefined) params.set("before_sequence_no", String(before));
            const result = parseHistory(await this.requestJson(`${this.basePath}/conversation/history?${params.toString()}`, { signal }));
            all.push(...result.messages);
            if (result.next_before_sequence_no === null || result.messages.length === 0) break;
            before = result.next_before_sequence_no;
        }
        const seen = new Set<string>();
        return all.filter(event => {
            if (seen.has(event.event_id)) return false;
            seen.add(event.event_id);
            return true;
        }).sort((a, b) => a.sequence_no - b.sequence_no);
    }

    async getRequestStatus(clientMessageId: string, signal?: AbortSignal): Promise<LeoConversationStatus> {
        const params = new URLSearchParams({ client_message_id: clientMessageId });
        return parseStatus(await this.requestJson(`${this.basePath}/conversation/messages/status?${params.toString()}`, { signal }));
    }

    async reconcile(clientMessageId: string, signal?: AbortSignal): Promise<LeoCompletion> {
        const historyCompletion = await this.findCanonicalCompletion(clientMessageId, signal);
        if (historyCompletion) return historyCompletion;
        let status: LeoConversationStatus;
        try {
            status = await this.getRequestStatus(clientMessageId, signal);
        } catch (error) {
            if (!(error instanceof LeoGatewayError) || error.status !== 404) throw error;
            const pending = this.readPendingRequest();
            const history = await this.loadCanonicalHistory(signal);
            const ivyIndex = pending ? history.map(event => event.role === "ivy" && event.content === pending.content).lastIndexOf(true) : -1;
            const candidate = ivyIndex >= 0 ? history.slice(ivyIndex + 1).find(event => event.role === "leo") : undefined;
            if (candidate) return { clientMessageId, eventId: candidate.event_id };
            throw error;
        }
        if (status.status === "generating") status = await this.waitForTerminalStatus(clientMessageId, signal);
        if (status.status === "failed_retryable") throw new LeoGatewayError("Leo response failed and can be retried", 503, "failed_retryable", true);
        if (!status.event_id || !status.content?.trim()) throw new LeoGatewayError("Completed Leo status was incomplete", 502);
        return { clientMessageId, eventId: status.event_id };
    }

    async sendMessage(content: string, clientMessageId: string, signal?: AbortSignal): Promise<LeoCompletion> {
        const response = await this.fetchImpl(`${this.basePath}/conversation/messages`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
            credentials: "include",
            body: JSON.stringify({ content, client_message_id: clientMessageId }),
            signal,
        });
        if (!response.ok) {
            const { detail } = await readError(response);
            if (response.status === 409 && detail === BUSY_DETAIL) return this.reconcile(clientMessageId, signal);
            throw new LeoGatewayError(`Leo conversation request failed (${response.status})`, response.status, detail, response.status >= 500);
        }
        if (!response.body) return this.reconcile(clientMessageId, signal);
        try {
            for await (const event of parseSseStream(response.body)) {
                const completion = event.event === "completed" ? completedEvent(clientMessageId, event.data) : null;
                if (completion) return completion;
                if (event.event === "pending") return this.reconcile(clientMessageId, signal);
                if (event.event === "error") throw new LeoGatewayError("Leo conversation request failed", 503, "failed_retryable", true);
            }
        } catch (error) {
            if (signal?.aborted) throw error;
            if (error instanceof LeoGatewayError && !error.retryable) throw error;
            return this.reconcile(clientMessageId, signal);
        }
        return this.reconcile(clientMessageId, signal);
    }

    private async waitForTerminalStatus(clientMessageId: string, signal?: AbortSignal): Promise<LeoConversationStatus> {
        const started = Date.now();
        while (true) {
            if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
            const historyCompletion = await this.findCanonicalCompletion(clientMessageId, signal);
            if (historyCompletion) {
                return { status: "completed", event_id: historyCompletion.eventId, content: "canonical-history" };
            }
            const status = await this.getRequestStatus(clientMessageId, signal);
            if (status.status !== "generating") return status;
            if (Date.now() - started >= this.timeoutMs) throw new LeoGatewayError("Leo conversation response timed out", 504, undefined, true);
            await this.delay(signal);
        }
    }

    private async findCanonicalCompletion(clientMessageId: string, signal?: AbortSignal): Promise<LeoCompletion | null> {
        const pending = this.readPendingRequest();
        if (!pending || pending.clientMessageId !== clientMessageId) return null;
        const history = await this.loadCanonicalHistory(signal);
        const pendingTime = new Date(pending.createdAt).getTime();
        const ivyIndex = history.map(event => event.role === "ivy"
            && event.content === pending.content
            && (Number.isNaN(pendingTime) || new Date(event.occurred_at).getTime() >= pendingTime - 60_000)).lastIndexOf(true);
        if (ivyIndex < 0) return null;
        const candidate = history.slice(ivyIndex + 1).find(event => event.role === "leo");
        return candidate ? { clientMessageId, eventId: candidate.event_id } : null;
    }

    private async delay(signal?: AbortSignal): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener("abort", onAbort);
                resolve();
            };
            const onAbort = () => {
                if (settled) return;
                settled = true;
                globalThis.clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
            };
            const timer = globalThis.setTimeout(finish, this.pollIntervalMs);
            signal?.addEventListener("abort", onAbort, { once: true });
            if (signal?.aborted) onAbort();
        });
    }

    private async requestJson(input: RequestInfo | URL, init: RequestInit = {}): Promise<unknown> {
        const response = await this.fetchImpl(input, { ...init, credentials: "include" });
        if (!response.ok) {
            const { detail } = await readError(response);
            throw new LeoGatewayError(`Leo Gateway request failed (${response.status})`, response.status, detail, response.status >= 500);
        }
        return response.json();
    }
}

export function isLeoCompletionEvent(event: SSEEvent): boolean {
    return event.event === "completed" && typeof event.data.event_id === "string";
}
