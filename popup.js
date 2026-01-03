/**
 * Google AI Studio Exporter - Popup Script
 * Manages the UI and orchestration of the export process.
 */

document.addEventListener('DOMContentLoaded', () => {
    const exportBtn = document.getElementById('export-btn');
    const formatSelect = document.getElementById('format');
    const systemInstructionToggle = document.getElementById('include-system-instructions');
    const urlToggle = document.getElementById('include-url');
    const statusMsg = document.getElementById('status-msg');
    const loader = document.getElementById('loader');

    exportBtn.addEventListener('click', async () => {
        // 1. Update UI state
        setLoading(true);
        showStatus('Scanning conversation... please wait.');

        try {
            // 2. Get active tab
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            if (!tab) throw new Error('No active tab found');

            if (!tab.url.includes('aistudio.google.com')) {
                throw new Error('Please open Google AI Studio first.');
            }

            // 3. Execute extraction in Main World via scripting API
            // This bypasses CSP and isolation
            const options = {
                includeThinking: true, // Always include now
                includeSystemInstructions: systemInstructionToggle.checked,
                includeUrl: urlToggle.checked
            };

            const results = await chrome.scripting.executeScript({
                target: { tabId: tab.id },
                world: 'MAIN',
                func: extractDataFromMainWorld,
                args: [options]
            });

            if (!results || !results[0] || !results[0].result) {
                throw new Error('Failed to retrieve data from page context.');
            }

            const { success, data, error } = results[0].result;
            if (!success) throw new Error(error || 'Extraction failed');

            // 4. Generate and download file
            const format = formatSelect.value;
            const blob = formatData(data, format);
            const filename = `ai-studio-export-${new Date().toISOString().slice(0, 10)}.${getFileExtension(format)}`;

            downloadBlob(blob, filename);
            showStatus('Export successful!', 'success');
        } catch (err) {
            console.error(err);
            showStatus(err.message, 'error');
        } finally {
            setLoading(false);
        }
    });

    /**
     * This function runs in the MAIN world of the AI Studio page.
     * It has direct access to Angular state and DOM.
     */
    // This function acts as a Main World script, executed in the page context
    // This function acts as a Main World script, executed in the page context
    function extractDataFromMainWorld(options) {
        return new Promise(async (resolve, reject) => {
            try {
                console.log('[AI Studio Exporter] v2.5 - Nuclear Scraper Started');

                const sleep = (ms) => new Promise(r => setTimeout(r, ms));
                const turnMap = new Map();
                let systemInstruction = '';

                // --- 1. System Instructions ---
                if (options.includeSystemInstructions) {
                    const sysSelectors = [
                        '.system-instructions-card span.subtitle',
                        'textarea[aria-label="System instructions"]',
                        '.system-instructions-card .card-content p'
                    ];
                    for (const sel of sysSelectors) {
                        const el = document.querySelector(sel);
                        if (el) {
                            systemInstruction = (el.tagName === 'TEXTAREA') ? el.value : el.innerText;
                            if (systemInstruction && systemInstruction.trim()) break;
                        }
                    }
                }

                // --- 2. Scraper Logic (NO THINKING) ---
                const captureVisibleTurns = () => {
                    const turns = document.querySelectorAll('ms-chat-turn');
                    turns.forEach((turn) => {
                        const hasEdit = !!turn.querySelector('mat-icon[svgicon="edit"], .edit-button');
                        const isUser = hasEdit || turn.firstElementChild?.classList.contains('user');
                        const role = isUser ? 'User' : 'Model';

                        const components = [];

                        if (isUser) {
                            const chunk = turn.querySelector('ms-prompt-chunk');
                            let text = chunk ? chunk.innerText : turn.innerText;
                            text = text.replace(/edit|more_vert/g, '').trim();
                            if (text) components.push({ type: 'text', content: text });
                        } else {
                            // Extract ONLY real text chunks, skipping any inside thoughts
                            const textChunks = turn.querySelectorAll('ms-text-chunk');
                            textChunks.forEach(el => {
                                if (el.closest('ms-thought-chunk')) return;

                                let text = el.innerText.trim();
                                text = text.replace(/edit|more_vert|thumb_up|thumb_down|share|copy_all/g, '').trim();
                                if (text) components.push({ type: 'text', content: text });
                            });
                        }

                        if (components.length > 0) {
                            const fingerprint = role + '|' + components.map(c => c.content.substring(0, 100)).join('|');
                            if (!turnMap.has(fingerprint)) {
                                turnMap.set(fingerprint, { role, components });
                            }
                        }
                    });
                };

                // --- 3. Robust Scroll Orchestration ---
                const container = document.querySelector('ms-autoscroll-container');
                if (container) {
                    // Force Scroll to Top and Verify
                    let resetIter = 0;
                    while (resetIter < 10) {
                        container.scrollTop = 0;
                        await sleep(300);
                        if (container.scrollTop === 0) break;
                        resetIter++;
                    }
                    await sleep(1000); // Wait for first batch

                    let lastScroll = -1;
                    const stepSize = container.clientHeight * 0.6;

                    while (true) {
                        const current = container.scrollTop;
                        captureVisibleTurns();

                        // Stuck detection
                        if (Math.abs(current - lastScroll) < 2) {
                            if (container.scrollHeight - current - container.clientHeight < 50) break;
                            container.scrollTop += 100; await sleep(200);
                            if (container.scrollTop === current) break;
                        }

                        lastScroll = current;
                        container.scrollTop += stepSize;
                        await sleep(900); // Allow virtual grid to render

                        if (container.scrollTop + container.clientHeight >= container.scrollHeight - 5) {
                            await sleep(500);
                            captureVisibleTurns();
                            break;
                        }
                    }
                    container.scrollTop = container.scrollHeight;
                } else {
                    captureVisibleTurns();
                }

                // --- 4. Finalize ---
                const rawMessages = Array.from(turnMap.values());
                const merged = [];
                for (let i = 0; i < rawMessages.length; i++) {
                    const current = rawMessages[i];
                    if (merged.length > 0 && merged[merged.length - 1].role === current.role) {
                        merged[merged.length - 1].components.push(...current.components);
                    } else {
                        merged.push(current);
                    }
                }

                resolve({
                    success: true,
                    data: {
                        messages: merged,
                        systemInstruction: systemInstruction.trim(),
                        url: window.location.href
                    }
                });
            } catch (e) {
                resolve({ success: false, error: e.toString() });
            }
        });
    }

    /**
     * Formats the scraped data into Markdown, JSON or Text.
     */
    function formatData(data, format) {
        const { messages, systemInstruction, url } = data;
        let output = '';

        if (format === 'markdown') {
            if (url) output += `**Source:** ${url}\n\n`;
            if (systemInstruction) output += `## System Instructions\n\n${systemInstruction}\n\n---\n\n`;

            messages.forEach(m => {
                output += `### ${m.role}\n\n`;
                m.components.forEach(c => {
                    output += `${c.content}\n\n`;
                });
                output += `---\n\n`;
            });
        } else if (format === 'json') {
            output = JSON.stringify(data, null, 2);
        } else {
            if (url) output += `Source: ${url}\n\n`;
            if (systemInstruction) output += `[System Instructions]\n${systemInstruction}\n\n====================\n\n`;
            messages.forEach(m => {
                output += `[${m.role}]\n`;
                m.components.forEach(c => {
                    output += `${c.content}\n\n`;
                });
                output += `--------------------\n\n`;
            });
        }

        return new Blob([output], { type: getMimeType(format) });
    }

    function getFileExtension(format) {
        const extensions = { markdown: 'md', json: 'json', text: 'txt' };
        return extensions[format] || 'txt';
    }

    function getMimeType(format) {
        const mimes = { markdown: 'text/markdown', json: 'application/json', text: 'text/plain' };
        return mimes[format] || 'text/plain';
    }

    function downloadBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    function setLoading(isLoading) {
        loader.style.display = isLoading ? 'block' : 'none';
        exportBtn.disabled = isLoading;
        exportBtn.querySelector('.btn-text').style.opacity = isLoading ? '0' : '1';
    }

    function showStatus(msg, type = '') {
        statusMsg.innerText = msg;
        statusMsg.className = 'status-msg ' + type;
        if (type === 'success') {
            setTimeout(() => { statusMsg.innerText = ''; }, 3000);
        }
    }
});
