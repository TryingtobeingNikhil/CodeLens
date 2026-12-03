import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

test('sidebar previews keywords, ignores stale replies, and recovers from failed indexing', async () => {
    const html = (await readFile(new URL('../extension/media/panel.html', import.meta.url), 'utf8'))
        .replaceAll('{{nonce}}', 'test').replaceAll('{{cspSource}}', "'self'");
    const browser = await chromium.launch({ channel: process.env.CODELENS_BROWSER_CHANNEL });
    try {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(() => {
            window.sent = [];
            window.acquireVsCodeApi = () => ({
                postMessage: message => {
                    window.sent.push(message);
                    window.dispatchEvent(new Event('query-sent'));
                },
                getState: () => undefined,
                setState: () => {},
            });
        });
        await page.route('https://codelens.test/', route => route.fulfill({ body: html, contentType: 'text/html' }));
        await page.goto('https://codelens.test/');
        const input = page.getByRole('textbox', { name: 'Search this workspace folder' });
        const send = message => page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), message);
        const lastQuery = () => page.evaluate(() => window.sent.filter(m => m.type === 'query').at(-1));
        const waitForQuery = text => page.evaluate(query => new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                window.removeEventListener('query-sent', onMessage);
                reject(new Error(`No query sent for ${query}`));
            }, 3000);
            function onMessage() {
                if (!window.sent.some(m => m.type === 'query' && m.text === query)) return;
                clearTimeout(timer);
                window.removeEventListener('query-sent', onMessage);
                resolve();
            }
            window.addEventListener('query-sent', onMessage);
            onMessage();
        }), text);
        const result = {
            file_path: 'src/auth.py', line_start: 1, line_end: 2,
            symbol_name: 'refresh_token', kind: 'function', language: 'python', match: 'keyword',
            chunk_text: 'def refresh_token():\n    pass',
        };
        const response = { type: 'results', folder: 'server', results: [result], total_indexed: 1, query_ms: 3 };

        await input.fill('refresh');
        await waitForQuery('refresh');
        const preview = await lastQuery();
        assert.equal(preview.live, true);
        await input.fill('token');
        await send({ ...response, seq: preview.seq, live: true });
        assert.equal(await page.locator('.result-card').count(), 0);
        await waitForQuery('token');
        const current = await lastQuery();
        await send({ ...response, seq: current.seq, live: true });
        assert.match(await page.locator('#meta-text').textContent(), /server · Keyword preview/);
        await page.getByRole('button', { name: 'Open', exact: true }).click();
        assert.deepEqual(await page.evaluate(() => window.sent.at(-1)), { type: 'jumpTo', seq: current.seq, index: 0 });
        await input.press('Enter');
        // First Enter opens the selected card; Escape deselects it, so Enter submits a full search.
        await input.press('Escape');
        await input.press('Enter');
        assert.equal((await lastQuery()).live, false);

        await send({ type: 'indexStart' });
        assert.equal(await page.locator('#btn-reindex').isDisabled(), true);
        await send({ type: 'indexFailed', message: 'Could not list Git files' });
        assert.equal(await page.getByRole('alert').textContent(), 'Could not list Git files');
        assert.equal(await page.locator('#btn-reindex').isEnabled(), true);
        assert.equal(await page.locator('#progress').isVisible(), false);
        assert.deepEqual(errors, []);
    } finally {
        await browser.close();
    }
});
