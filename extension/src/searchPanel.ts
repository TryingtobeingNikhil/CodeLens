import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { CodeLensClient } from './client';
import type { ChunkResult, ExplainRequest, HealthResponse } from '../../shared/types';

type WebviewMessage =
    | { type: 'ready' }
    | { type: 'query'; text: string; live: boolean; seq: number }
    | { type: 'jumpTo'; seq: number; index: number }
    | { type: 'copy'; text: string }
    | { type: 'reindex'; force: boolean }
    | { type: 'explainSnippet'; reqId: string; code: string; file: string; symbol: string; language: string; query?: string }
    | { type: 'explainResults'; reqId: string; seq: number }
    | { type: 'openExternal'; url: string };

/** Links the webview may open: setup docs only. */
const EXTERNAL_LINKS = new Set([
    'https://ollama.com/download',
    'https://github.com/TryingtobeingNikhil/CodeLens#-ollama-optional',
]);

interface PendingExplain { reqId: string; title: string; body: ExplainRequest }

export class SearchPanelProvider implements vscode.WebviewViewProvider {
    private view?: vscode.WebviewView;
    private inFlight?: AbortController;
    private indexing = false;
    private pendingSearch?: string;
    private pendingExplain?: PendingExplain;
    private explainSeq = 0;
    private lastSuggestKey = '';
    private statusSeq = 0;
    private shown?: { seq: number; root: string; text: string; live: boolean; results: ChunkResult[] };
    private readonly flash = vscode.window.createTextEditorDecorationType({
        backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
        isWholeLine: true,
    });

    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly client: CodeLensClient,
        private readonly output: vscode.OutputChannel,
    ) {}

    resolveWebviewView(webviewView: vscode.WebviewView) {
        this.view = webviewView;
        webviewView.onDidDispose(() => {
            if (this.view !== webviewView) { return; }
            this.inFlight?.abort();
            this.view = undefined;
            this.shown = undefined;
        });
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'extension', 'media')],
        };
        webviewView.webview.html = this.getHtml(webviewView.webview);
        webviewView.webview.onDidReceiveMessage((msg: WebviewMessage) => this.onMessage(msg));
    }

    /** Workspace folder of the active editor, else the first folder. */
    repoRoot(): string | undefined {
        const uri = vscode.window.activeTextEditor?.document.uri;
        const folder = (uri && vscode.workspace.getWorkspaceFolder(uri)) ?? vscode.workspace.workspaceFolders?.[0];
        return folder?.uri.scheme === 'file' ? folder.uri.fsPath : undefined;
    }

    focus() {
        vscode.commands.executeCommand('codelens.sidebar.focus').then(() => this.post({ type: 'focus' }));
    }

    /** Run a search from outside the panel (e.g. "find similar code"). */
    search(text: string) {
        this.pendingSearch = text;
        this.focus();
        if (this.view) {
            this.post({ type: 'setQuery', text });
            this.pendingSearch = undefined;
        }
    }

    /**
     * Explain code without searching ("CodeLens: Explain Selection"). The answer appears
     * at the top of the sidebar.
     */
    explainSelection(code: string, file: string, language: string) {
        this.explainSeq += 1;
        const pending: PendingExplain = {
            reqId: `sel-${this.explainSeq}`,
            title: file ? `Selection in ${file}` : 'Selection',
            body: { code, file_path: file, language },
        };
        this.focus();
        if (this.view) {
            void this.runExplain(pending.reqId, pending.body, pending.title);
        } else {
            this.pendingExplain = pending;
        }
    }

    private post(message: unknown) {
        this.view?.webview.postMessage(message);
    }

    private async onMessage(msg: WebviewMessage) {
        switch (msg.type) {
            case 'ready':
                this.lastSuggestKey = '';   // a reloaded webview needs them again
                await this.refreshStatus();
                if (this.pendingSearch) {
                    this.post({ type: 'setQuery', text: this.pendingSearch });
                    this.pendingSearch = undefined;
                }
                if (this.pendingExplain) {
                    const p = this.pendingExplain;
                    this.pendingExplain = undefined;
                    void this.runExplain(p.reqId, p.body, p.title);
                }
                break;
            case 'query':
                await this.runQuery(msg.text, msg.live, msg.seq);
                break;
            case 'explainSnippet':
                await this.runExplain(msg.reqId, {
                    code: msg.code, file_path: msg.file, symbol_name: msg.symbol,
                    language: msg.language, query: msg.query,
                });
                break;
            case 'explainResults': {
                const shown = this.shown;
                if (shown && shown.seq === msg.seq) {
                    await this.runExplain(msg.reqId, { query: shown.text, repo_path: shown.root,
                        live: shown.live, keyword_only: shown.live, top_k: 10 }, `Top results for "${shown.text}"`);
                }
                break;
            }
            case 'openExternal':
                if (EXTERNAL_LINKS.has(msg.url)) { await vscode.env.openExternal(vscode.Uri.parse(msg.url)); }
                break;
            case 'jumpTo':
                if (this.shown?.seq === msg.seq) {
                    const result = this.shown.results[msg.index];
                    if (result) { await this.jumpTo(this.shown.root, result); }
                }
                break;
            case 'copy':
                await vscode.env.clipboard.writeText(msg.text);
                vscode.window.setStatusBarMessage('CodeLens: copied', 1500);
                break;
            case 'reindex':
                await this.reindex(msg.force);
                break;
        }
    }

    /**
     * Run an explanation and route the answer back to whoever asked (a result card,
     * or the box at the top when `title` is given).
     */
    private async runExplain(reqId: string, body: ExplainRequest, title?: string) {
        this.post({ type: 'explainStart', reqId, title });
        try {
            const res = await this.client.explain(body);
            this.post({ type: 'explainResult', reqId, title, text: res.explain_text, model: res.model, ms: res.ms });
        } catch (e: any) {
            this.post({ type: 'explainError', reqId, title, message: describeError(e) });
        }
    }

    private async runQuery(text: string, live: boolean, seq: number) {
        // A newer keystroke supersedes the request in flight
        this.inFlight?.abort();
        const repo = this.repoRoot();
        if (!repo) {
            this.post({ type: 'error', seq, message: 'Open a local workspace folder to search it.' });
            return;
        }
        const controller = new AbortController();
        this.inFlight = controller;
        try {
            const res = await this.client.query(
                { query: text, top_k: 10, live, keyword_only: live, repo_path: repo }, controller.signal);
            if (controller.signal.aborted) { return; }
            this.shown = { seq, root: repo, text, live, results: res.results };
            this.post({ type: 'results', seq, live, folder: path.basename(repo) || repo, ...res });
        } catch (e: any) {
            if (controller.signal.aborted) { return; }
            this.post({ type: 'error', seq, message: describeError(e) });
        } finally {
            if (this.inFlight === controller) { this.inFlight = undefined; }
        }
    }

    async reindex(force: boolean) {
        const repo = this.repoRoot();
        if (!repo) {
            this.post({ type: 'indexFailed', message: 'Open a local workspace folder to index it.' });
            return;
        }
        if (this.indexing) { return; }
        this.indexing = true;
        this.focus();
        this.post({ type: 'indexStart', force });
        try {
            let completed = false;
            for await (const ev of this.client.index(repo, force)) {
                if (ev.type === 'progress') {
                    this.post({ type: 'indexProgress', phase: ev.phase, done: ev.done, total: ev.total, file: ev.file });
                } else if (ev.type === 'error') {
                    this.output.appendLine(`Index error in ${ev.file}: ${ev.message}`);
                } else if (ev.type === 'failed') {
                    throw new Error(ev.message);
                } else if (ev.type === 'complete') {
                    completed = true;
                    this.output.appendLine(
                        `Indexed ${repo}: ${ev.files} files (${ev.changed} changed, ${ev.removed} removed), ` +
                        `${ev.total_chunks} chunks, ${ev.embedded} embedded in ${ev.duration_ms}ms`);
                    this.lastSuggestKey = '';
                    this.post({ ...ev, type: 'indexDone', currentRepo: repo === this.repoRoot() });
                    if (ev.failed_files) {
                        void vscode.window.showWarningMessage(
                            `CodeLens could not index ${ev.failed_files} file(s).`, 'Show Logs')
                            .then(c => { if (c) { this.output.show(); } });
                    }
                    if (ev.embed_error) {
                        vscode.window.showWarningMessage(
                            'CodeLens indexed your files, but embeddings failed. Keyword search works; ' +
                            'semantic search needs Ollama. Re-index once it is running.', 'Show Logs')
                            .then(c => { if (c) { this.output.show(); } });
                    }
                }
            }
            if (!completed) { throw new Error('The indexing connection closed before completion. Check CodeLens logs.'); }
        } catch (e: any) {
            this.output.appendLine(`Index failed: ${describeError(e)}`);
            this.post({ type: 'indexFailed', message: describeError(e) });
        } finally {
            this.indexing = false;
            await this.refreshStatus();
        }
    }

    async refreshStatus(knownHealth?: HealthResponse | null) {
        if (!this.view) { return; }
        const seq = ++this.statusSeq;
        const repo = this.repoRoot();
        const health = knownHealth === undefined ? await this.client.health() : knownHealth;
        if (seq !== this.statusSeq) { return; }
        if (!health) {
            this.post({ type: 'status', online: false });
            return;
        }
        if (!repo) {
            this.post({ type: 'status', online: true, noWorkspace: true });
            this.post({ type: 'suggestions', suggestions: [] });
            this.lastSuggestKey = '';
            return;
        }
        try {
            const status = await this.client.status(repo);
            if (seq !== this.statusSeq || repo !== this.repoRoot()) { return; }
            this.post({
                type: 'status', online: true, ollama: health.ollama, modelPulled: health.embed_model_pulled,
                embedModel: health.embed_model, explainModel: health.explain_model, ...status,
            });
            await this.refreshSuggestions(repo, status.indexed_chunks, seq);
        } catch (e: any) {
            if (seq === this.statusSeq) { this.post({ type: 'status', online: false, message: describeError(e) }); }
        }
    }

    /** Example searches from this repo's own symbols; refetched when the index changes. */
    private async refreshSuggestions(repo: string, chunks: number, seq: number) {
        const key = `${repo}:${chunks}`;
        if (key === this.lastSuggestKey) { return; }
        try {
            const res = chunks > 0 ? await this.client.suggestions(repo)
                : { suggestions: [], languages: [], kinds: [] };
            if (seq !== this.statusSeq || repo !== this.repoRoot()) { return; }
            this.lastSuggestKey = key;
            this.post({ type: 'suggestions', ...res });
        } catch {
            // Older backend without /suggestions: the panel just shows no examples
        }
    }

    private async jumpTo(root: string, { file_path: file, line_start: line, line_end: lineEnd }: ChunkResult) {
        if (!vscode.workspace.workspaceFolders?.some(f => f.uri.scheme === 'file' && f.uri.fsPath === root)) { return; }
        try {
            const [realRoot, absolute] = await Promise.all([
                fs.promises.realpath(root), fs.promises.realpath(path.resolve(root, file)),
            ]);
            const relative = path.relative(realRoot, absolute);
            if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) { return; }
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absolute));
            const editor = await vscode.window.showTextDocument(doc);
            const start = Math.max(0, Math.min(line - 1, doc.lineCount - 1));
            const end = Math.max(start, Math.min(lineEnd - 1, doc.lineCount - 1));
            const pos = new vscode.Position(start, doc.lineAt(start).firstNonWhitespaceCharacterIndex);
            editor.selection = new vscode.Selection(pos, pos);
            editor.revealRange(new vscode.Range(start, 0, end, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
            editor.setDecorations(this.flash, [new vscode.Range(start, 0, end, 0)]);
            setTimeout(() => editor.setDecorations(this.flash, []), 1200);
        } catch (e: any) {
            vscode.window.showErrorMessage(`CodeLens: cannot open ${file}: ${e.message}`);
        }
    }

    private getHtml(webview: vscode.Webview): string {
        const htmlPath = vscode.Uri.joinPath(this.extensionUri, 'extension', 'media', 'panel.html');
        const nonce = crypto.randomBytes(16).toString('base64');
        return fs.readFileSync(htmlPath.fsPath, 'utf-8')
            .replace(/\{\{cspSource\}\}/g, webview.cspSource)
            .replace(/\{\{nonce\}\}/g, nonce);
    }
}

function describeError(e: any): string {
    if (e?.cause?.code === 'ECONNREFUSED' || e?.message === 'fetch failed') {
        return 'The CodeLens backend is not running. Run "CodeLens: Restart Backend" or see the CodeLens output.';
    }
    if (e?.name === 'TimeoutError') { return 'The backend took too long to answer.'; }
    return e?.message ?? String(e);
}
