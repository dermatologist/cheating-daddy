const fs = require('fs');
const path = require('path');
const { getSystemPrompt } = require('./prompts');
const { sendToRenderer, initializeNewSession, saveConversationTurn } = require('./gemini');
const {
    ensureNativeBinary,
    ensureLlamaModel,
    ensureWhisperModel,
    getAvailablePort,
    getModelsDirectory,
    startNativeServer,
    stopNativeServer,
    waitForServer,
} = require('./native-ai-runtime');

let llamaProcess = null;
let llamaBaseUrl = null;
let llamaModel = null;
let whisperProcess = null;
let whisperBaseUrl = null;
let externalBackend = null; // External API backend config
let localConversationHistory = [];
let currentSystemPrompt = null;
let isLocalActive = false;
let initializationController = null;
let llamaCacheSnapshot = new Set();

// External backend validation
function validateExternalConfig() {
    const extApiBase = process.env.EXT_API_BASE;
    const extApiModel = process.env.EXT_API_MODEL;
    const extApiKey = process.env.EXT_API_KEY;

    const errors = [];

    // Check required variables
    if (!extApiBase) {
        errors.push('EXT_API_BASE environment variable is not set');
    } else {
        // Validate URL
        try {
            const url = new URL(extApiBase);

            // Check protocol
            if (url.protocol !== 'https:' && url.protocol !== 'http:') {
                errors.push(`EXT_API_BASE must be HTTP or HTTPS (got: ${url.protocol})`);
            }

            // Check for credentials in URL
            if (url.username || url.password) {
                errors.push('EXT_API_BASE must not contain credentials in the URL');
            }

            // Check HTTP hosts (only allow localhost)
            if (url.protocol === 'http:') {
                const host = url.hostname.toLowerCase();
                if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
                    errors.push('HTTP URLs are only allowed for localhost, 127.0.0.1, or ::1');
                }
            }
        } catch (e) {
            errors.push(`EXT_API_BASE is not a valid URL: ${extApiBase}`);
        }
    }

    if (!extApiModel) {
        errors.push('EXT_API_MODEL environment variable is not set');
    }

    // Return validation result
    if (errors.length > 0) {
        return { valid: false, errors };
    }

    return {
        valid: true,
        config: {
            endpoint: extApiBase,
            model: extApiModel,
            apiKey: extApiKey || undefined,
        },
    };
}

function isExternalMode(model) {
    return model === '__external_hosted__';
}

// Generate reasoning options for external API based on model and reasoning effort
function getExternalReasoningOptions(model, reasoningEffort) {
    // Model-specific reasoning control
    const modelLower = model?.toLowerCase() || '';

    // Qwen3 models support reasoning_effort and reasoning_format
    if (modelLower.includes('qwen3')) {
        // 'full' = no restriction (default), 'low' = balanced, 'none' = no reasoning
        const reasoningOptions = {
            reasoning_format: 'json',
        };

        if (reasoningEffort === 'none') {
            reasoningOptions.reasoning_effort = 'none';
        } else if (reasoningEffort === 'low') {
            reasoningOptions.reasoning_effort = 'low';
        }
        // 'full' doesn't set reasoning_effort, letting model use default

        return reasoningOptions;
    }

    // OpenAI GPT-OSS models support include_reasoning
    if (modelLower.includes('gpt-oss') || modelLower.includes('gptoss')) {
        return {
            include_reasoning: reasoningEffort !== 'none',
        };
    }

    // Default: no special reasoning parameters for other models
    return {};
}

// Get speed optimizations based on reasoning effort
function getSpeedOptimizations(reasoningEffort) {
    if (reasoningEffort === 'full') {
        return {};
    }

    return {
        max_tokens: reasoningEffort === 'none' ? 1024 : 1536,
        temperature: reasoningEffort === 'none' ? 0.3 : 0.5,
    };
}

// State variables (already declared at top of file)
// llamaProcess, llamaBaseUrl, llamaModel, whisperProcess, whisperBaseUrl
// externalBackend, localConversationHistory, currentSystemPrompt
// isLocalActive, initializationController, llamaCacheSnapshot

let isSpeaking = false;
let speechBuffers = [];
let silenceFrameCount = 0;
let speechFrameCount = 0;

const VAD_MODES = {
    NORMAL: { energyThreshold: 0.01, speechFramesRequired: 3, silenceFramesRequired: 30 },
    LOW_BITRATE: { energyThreshold: 0.008, speechFramesRequired: 4, silenceFramesRequired: 35 },
    AGGRESSIVE: { energyThreshold: 0.015, speechFramesRequired: 2, silenceFramesRequired: 20 },
    VERY_AGGRESSIVE: { energyThreshold: 0.02, speechFramesRequired: 2, silenceFramesRequired: 15 },
};

let vadConfig = VAD_MODES.VERY_AGGRESSIVE;
let resampleRemainder = Buffer.alloc(0);

function resample24kTo16k(inputBuffer) {
    const combined = Buffer.concat([resampleRemainder, inputBuffer]);
    const inputSamples = Math.floor(combined.length / 2);
    const outputSamples = Math.floor((inputSamples * 2) / 3);
    const outputBuffer = Buffer.alloc(outputSamples * 2);

    for (let i = 0; i < outputSamples; i++) {
        const sourcePosition = (i * 3) / 2;
        const sourceIndex = Math.floor(sourcePosition);
        const fraction = sourcePosition - sourceIndex;
        const firstSample = combined.readInt16LE(sourceIndex * 2);
        const secondSample = sourceIndex + 1 < inputSamples ? combined.readInt16LE((sourceIndex + 1) * 2) : firstSample;
        const interpolated = Math.round(firstSample + fraction * (secondSample - firstSample));
        outputBuffer.writeInt16LE(Math.max(-32768, Math.min(32767, interpolated)), i * 2);
    }

    const consumedInputSamples = Math.ceil((outputSamples * 3) / 2);
    const remainderStart = consumedInputSamples * 2;
    resampleRemainder = remainderStart < combined.length ? combined.slice(remainderStart) : Buffer.alloc(0);

    return outputBuffer;
}

function calculateRms(pcm16Buffer) {
    const samples = pcm16Buffer.length / 2;
    if (samples === 0) return 0;

    let sumSquares = 0;
    for (let i = 0; i < samples; i++) {
        const sample = pcm16Buffer.readInt16LE(i * 2) / 32768;
        sumSquares += sample * sample;
    }

    return Math.sqrt(sumSquares / samples);
}

function processVad(pcm16kBuffer) {
    const rms = calculateRms(pcm16kBuffer);
    const isVoice = rms > vadConfig.energyThreshold;

    if (isVoice) {
        speechFrameCount += 1;
        silenceFrameCount = 0;

        if (!isSpeaking && speechFrameCount >= vadConfig.speechFramesRequired) {
            isSpeaking = true;
            speechBuffers = [];
            console.log('[LocalAI] Speech started (RMS:', rms.toFixed(4), ')');
            sendToRenderer('update-status', 'Listening... (speech detected)');
        }
    } else {
        silenceFrameCount += 1;
        speechFrameCount = 0;

        if (isSpeaking && silenceFrameCount >= vadConfig.silenceFramesRequired) {
            isSpeaking = false;
            const audioData = Buffer.concat(speechBuffers);
            speechBuffers = [];
            console.log('[LocalAI] Speech ended, accumulated', audioData.length, 'bytes');
            sendToRenderer('update-status', 'Transcribing...');
            handleSpeechEnd(audioData);
            return;
        }
    }

    if (isSpeaking) {
        speechBuffers.push(Buffer.from(pcm16kBuffer));
    }
}

function createWavBuffer(pcm16Buffer) {
    const header = Buffer.alloc(44);
    const byteRate = 16000 * 2;

    header.write('RIFF', 0);
    header.writeUInt32LE(36 + pcm16Buffer.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(pcm16Buffer.length, 40);

    return Buffer.concat([header, pcm16Buffer]);
}

async function transcribeAudio(pcm16kBuffer) {
    if (!whisperBaseUrl) {
        throw new Error('Whisper server is not running');
    }

    const wavBuffer = createWavBuffer(pcm16kBuffer);
    const formData = new FormData();
    formData.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'speech.wav');
    formData.append('response_format', 'json');
    formData.append('temperature', '0.0');
    formData.append('language', 'en');

    const response = await fetch(`${whisperBaseUrl}/inference`, {
        method: 'POST',
        body: formData,
    });

    if (!response.ok) {
        throw new Error(`Whisper server returned HTTP ${response.status}`);
    }

    const result = await response.json();
    const text = result.text?.trim() || '';
    console.log('[LocalAI] Transcription:', text);
    return text;
}

async function handleSpeechEnd(audioData) {
    if (!isLocalActive) return;

    if (audioData.length < 16000) {
        console.log('[LocalAI] Audio too short, skipping');
        sendToRenderer('update-status', 'Listening...');
        return;
    }

    try {
        const transcription = await transcribeAudio(audioData);

        if (!transcription || transcription.length < 2) {
            console.log('[LocalAI] Empty transcription, skipping');
            sendToRenderer('update-status', 'Listening...');
            return;
        }

        sendToRenderer('update-status', 'Generating response...');
        await sendToLlama(transcription);
    } catch (error) {
        console.error('[LocalAI] Transcription error:', error);
        sendToRenderer('update-status', 'Transcription error: ' + error.message);
    }
}

async function readStreamingResponse(response, onText) {
    const decoder = new TextDecoder();
    let pendingText = '';
    let fullContent = '';
    let fullReasoning = '';
    let tokenCount = 0;
    let lineCount = 0;

    for await (const chunk of response.body) {
        const chunkText = decoder.decode(chunk, { stream: true });

        pendingText += chunkText;
        const lines = pendingText.split('\n');
        pendingText = lines.pop() || '';

        for (const line of lines) {
            lineCount++;
            if (!line.startsWith('data: ')) {
                continue;
            }

            const data = line.slice(6).trim();
            if (!data || data === '[DONE]') {
                continue;
            }

            try {
                const event = JSON.parse(data);
                const choice = event.choices?.[0];
                const delta = choice?.delta || {};

                // Handle both content and reasoning fields separately
                const content = delta.content || '';
                const reasoning = delta.reasoning || '';

                // Always show split view for external mode
                const responsePayload = {
                    type: content ? 'content' : 'reasoning',
                    content: fullContent,
                    reasoning: fullReasoning,
                    showSplitView: true,
                };

                if (content) {
                    fullContent += content;
                    tokenCount++;
                    // Send content update
                    onText(responsePayload);
                }

                if (reasoning) {
                    fullReasoning += reasoning;
                    tokenCount++;
                    // Send reasoning update
                    onText(responsePayload);
                }
            } catch (e) {
                console.error('[LocalAI] Failed to parse SSE event:', e, 'data:', data.substring(0, 100));
            }
        }
    }

    return { content: fullContent, reasoning: fullReasoning };
}

async function requestLlama(messages, onText) {
    // Determine which backend to use
    const isExternal = !!externalBackend;

    if (isExternal) {
        if (!externalBackend || !externalBackend.endpoint) {
            throw new Error('External backend not configured');
        }

        // Build request for external OpenAI-compatible endpoint
        const headers = {
            'Content-Type': 'application/json',
        };

        // Add authorization if API key is configured
        if (externalBackend.apiKey) {
            headers['Authorization'] = `Bearer ${externalBackend.apiKey}`;
        }

        // Create agent-specific request body (omit llama-specific kwargs)
        const requestBody = {
            model: externalBackend.model,
            messages,
            stream: true,
        };

        // Add reasoning effort and speed optimizations
        const reasoningEffort = externalBackend.reasoningEffort || 'full';
        const speedOptimizations = getSpeedOptimizations(reasoningEffort);
        Object.assign(requestBody, speedOptimizations);

        // Add model-specific reasoning options
        const reasoningOptions = getExternalReasoningOptions(externalBackend.model, reasoningEffort);
        Object.assign(requestBody, reasoningOptions);

        // Set default max_tokens if not already set by optimizations
        if (!requestBody.max_tokens) {
            requestBody.max_tokens = 2048;
        }

        const response = await fetch(externalBackend.endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(requestBody),
        });

        if (!response.ok || !response.body) {
            const errorText = await response.text();

            // Provide better error messages for common HTTP errors
            let errorMessage = `External API error`;
            if (response.status === 401) {
                errorMessage = 'External API authentication failed (401). Check EXT_API_KEY.';
            } else if (response.status === 403) {
                errorMessage = 'External API access denied (403).';
            } else if (response.status === 404) {
                errorMessage = `External API model not found (404). Check EXT_API_MODEL.`;
            } else if (response.status === 429) {
                errorMessage = 'External API rate limited (429). Please wait.';
            } else {
                errorMessage = `External API returned HTTP ${response.status}: ${errorText}`;
            }

            throw new Error(errorMessage);
        }

        return readStreamingResponse(response, onText);
    } else {
        // Local Llama mode
        if (!llamaBaseUrl) {
            throw new Error('Llama server is not running');
        }

        const response = await fetch(`${llamaBaseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'local',
                messages,
                stream: true,
                max_tokens: 2048,
                chat_template_kwargs: {
                    enable_thinking: false,
                },
            }),
        });

        if (!response.ok || !response.body) {
            const errorText = await response.text();
            throw new Error(`Llama server returned HTTP ${response.status}: ${errorText}`);
        }

        return readStreamingResponse(response, onText);
    }
}

async function sendToLlama(transcription) {
    localConversationHistory.push({
        role: 'user',
        content: transcription.trim(),
    });

    if (localConversationHistory.length > 20) {
        localConversationHistory = localConversationHistory.slice(-20);
    }

    try {
        const messages = [{ role: 'system', content: currentSystemPrompt || 'You are a helpful assistant.' }, ...localConversationHistory];

        let isFirst = true;
        const result = await requestLlama(messages, data => {
            sendToRenderer(isFirst ? 'new-response' : 'update-response', data);
            isFirst = false;
        });

        // result is now { content, reasoning }
        const fullContent = (result && typeof result === 'object') ? (result.content || '') : String(result || '');
        const fullReasoning = (result && typeof result === 'object') ? (result.reasoning || '') : '';
        const fullText = fullContent.trim();

        if (fullText) {
            localConversationHistory.push({
                role: 'assistant',
                content: fullText,
            });
            saveConversationTurn(transcription, fullText);
        }

        sendToRenderer('update-status', 'Listening...');
    } catch (error) {
        console.error('[LocalAI] Llama error:', error);
        sendToRenderer('update-status', 'Local AI error: ' + error.message);
        throw error;
    }
}

function formatDownloadStatus(label, progress) {
    if (!progress.expectedBytes) {
        return `Downloading ${label}...`;
    }

    const percentage = Math.floor((progress.downloadedBytes / progress.expectedBytes) * 100);
    return `Downloading ${label}... ${percentage}%`;
}

function sendDownloadProgress(label, progress = null) {
    const percentage = progress?.expectedBytes ? Math.min(100, Math.floor((progress.downloadedBytes / progress.expectedBytes) * 100)) : null;
    sendToRenderer('local-ai-download-progress', {
        active: true,
        label,
        percentage,
    });
}

function getDirectoryEntries(directoryPath) {
    if (!fs.existsSync(directoryPath)) {
        return new Set();
    }

    const entries = new Set();
    const visit = currentPath => {
        for (const entry of fs.readdirSync(currentPath, { withFileTypes: true })) {
            const entryPath = path.join(currentPath, entry.name);
            entries.add(entryPath);
            if (entry.isDirectory()) {
                visit(entryPath);
            }
        }
    };

    visit(directoryPath);
    return entries;
}

function removeNewLlamaCacheEntries() {
    const cacheDirectory = path.join(getModelsDirectory(), 'llama');
    const currentEntries = Array.from(getDirectoryEntries(cacheDirectory));
    currentEntries.sort((first, second) => second.length - first.length);

    for (const entryPath of currentEntries) {
        if (!llamaCacheSnapshot.has(entryPath)) {
            fs.rmSync(entryPath, { recursive: true, force: true });
        }
    }
}

async function prepareNativeFiles(llamaModelReference, whisperModel, signal) {
    const binaryProgress = label => progress => {
        sendToRenderer('update-status', formatDownloadStatus(label, progress));
        sendDownloadProgress(label, progress);
    };

    sendDownloadProgress('Checking Llama runner');
    const llamaBinaryPath = await ensureNativeBinary('llama', binaryProgress('Llama runner'), signal);

    sendDownloadProgress('Checking Whisper runner');
    const whisperBinaryPath = await ensureNativeBinary('whisper', binaryProgress('Whisper runner'), signal);

    let whisperModelPath;
    sendToRenderer('whisper-downloading', true);
    try {
        sendDownloadProgress('Checking Whisper model');
        whisperModelPath = await ensureWhisperModel(whisperModel, binaryProgress('Whisper model'), signal);
    } finally {
        sendToRenderer('whisper-downloading', false);
    }

    sendDownloadProgress('Checking language model');
    const llamaFiles = await ensureLlamaModel(llamaModelReference, binaryProgress('Language model'), binaryProgress('Vision model'), signal);
    return {
        llamaBinaryPath,
        whisperBinaryPath,
        whisperModelPath,
        llamaModelPath: llamaFiles.modelPath,
        projectorPath: llamaFiles.projectorPath,
    };
}

function validatePreparedNativeFiles(nativeFiles) {
    const requiredFiles = [
        ['Llama runner', nativeFiles.llamaBinaryPath],
        ['Whisper runner', nativeFiles.whisperBinaryPath],
        ['Whisper model', nativeFiles.whisperModelPath],
        ['Language model', nativeFiles.llamaModelPath],
        ['Vision model', nativeFiles.projectorPath],
    ];

    for (const [label, filePath] of requiredFiles) {
        if (!filePath || !fs.existsSync(filePath)) {
            throw new Error(`${label} path is invalid: ${filePath}`);
        }
    }
}

async function startWhisperServer(executablePath, modelPath) {
    const port = await getAvailablePort();
    whisperBaseUrl = `http://127.0.0.1:${port}`;
    whisperProcess = startNativeServer({
        executablePath,
        arguments: ['-m', modelPath, '--host', '127.0.0.1', '--port', String(port)],
        name: 'Whisper',
    });

    await waitForServer(`${whisperBaseUrl}/`, whisperProcess, 120000);
}

async function startLlamaServer(executablePath, modelPath, projectorPath) {
    if (!modelPath || !fs.existsSync(modelPath)) {
        throw new Error(`Language model path is invalid: ${modelPath}`);
    }
    if (!projectorPath || !fs.existsSync(projectorPath)) {
        throw new Error(`Vision model path is invalid: ${projectorPath}`);
    }

    const port = await getAvailablePort();
    const argumentsList = [
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--alias',
        'local',
        '-c',
        '8192',
        '-m',
        modelPath,
        '--mmproj',
        projectorPath,
    ];

    if (process.platform === 'darwin') {
        argumentsList.push('-ngl', '99');
    }

    llamaBaseUrl = `http://127.0.0.1:${port}`;
    llamaProcess = startNativeServer({
        executablePath,
        arguments: argumentsList,
        name: 'Llama',
    });

    await waitForServer(`${llamaBaseUrl}/health`, llamaProcess, 30 * 60 * 1000);
}

async function initializeLocalSession(model, whisperModel, profile, customPrompt) {
    console.log('[LocalAI] Initializing session:', { model, whisperModel, profile, isExternal: isExternalMode(model) });
    sendToRenderer('session-initializing', true);

    try {
        closeLocalSession();
        initializationController = new AbortController();
        currentSystemPrompt = getSystemPrompt(profile, customPrompt, false);

        // Check if external mode
        if (isExternalMode(model)) {
            // Validate external config before any downloads
            const validation = validateExternalConfig();
            if (!validation.valid) {
                // Send pre-session error for config validation failures
                sendToRenderer('pre-session-error', validation.errors.join('; '));
                throw new Error(validation.errors.join('; '));
            }

            // Load config to get reasoning effort setting
            const { getConfig } = require('../storage');
            const config = getConfig();
            const reasoningEffort = config.externalReasoningEffort || 'full';

            // Set external backend with reasoning effort
            externalBackend = {
                ...validation.config,
                reasoningEffort,
            };
            llamaCacheSnapshot = new Set(); // No Llama cache for external mode

            // Only prepare Whisper files for external mode
            sendToRenderer('update-status', 'Preparing Whisper...');
            sendDownloadProgress('Checking Whisper runner');
            const whisperBinaryPath = await ensureNativeBinary('whisper', (progress) => {
                sendToRenderer('update-status', formatDownloadStatus('Whisper runner', progress));
                sendDownloadProgress('Whisper runner', progress);
            }, initializationController.signal);

            sendToRenderer('whisper-downloading', true);
            let whisperModelPath;
            try {
                sendDownloadProgress('Checking Whisper model');
                whisperModelPath = await ensureWhisperModel(whisperModel, (progress) => {
                    sendToRenderer('update-status', formatDownloadStatus('Whisper model', progress));
                    sendDownloadProgress('Whisper model', progress);
                }, initializationController.signal);
            } finally {
                sendToRenderer('whisper-downloading', false);
            }

            // Start only Whisper server
            sendToRenderer('update-status', 'Starting Whisper...');
            sendDownloadProgress('Starting Whisper');
            await startWhisperServer(whisperBinaryPath, whisperModelPath);

            isSpeaking = false;
            speechBuffers = [];
            silenceFrameCount = 0;
            speechFrameCount = 0;
            resampleRemainder = Buffer.alloc(0);
            localConversationHistory = [];

            initializeNewSession(profile, customPrompt);
            isLocalActive = true;
            initializationController = null;
            sendToRenderer('local-ai-download-progress', { active: false });
            sendToRenderer('session-initializing', false);
            sendToRenderer('update-status', `External AI ready - Listening... (model: ${externalBackend.model})`);
            console.log('[LocalAI] External session initialized successfully');
            return true;
        } else {
            // Local GGUF mode - existing behavior
            llamaCacheSnapshot = getDirectoryEntries(path.join(getModelsDirectory(), 'llama'));
            llamaModel = model;

            const nativeFiles = await prepareNativeFiles(model, whisperModel, initializationController.signal);
            validatePreparedNativeFiles(nativeFiles);

            sendToRenderer('update-status', 'Starting Whisper...');
            sendDownloadProgress('Starting Whisper');
            await startWhisperServer(nativeFiles.whisperBinaryPath, nativeFiles.whisperModelPath);

            sendToRenderer('update-status', 'Loading local language model...');
            sendDownloadProgress('Loading language model');
            await startLlamaServer(nativeFiles.llamaBinaryPath, nativeFiles.llamaModelPath, nativeFiles.projectorPath);

            isSpeaking = false;
            speechBuffers = [];
            silenceFrameCount = 0;
            speechFrameCount = 0;
            resampleRemainder = Buffer.alloc(0);
            localConversationHistory = [];

            initializeNewSession(profile, customPrompt);
            isLocalActive = true;
            initializationController = null;
            sendToRenderer('local-ai-download-progress', { active: false });
            sendToRenderer('session-initializing', false);
            sendToRenderer('update-status', 'Local AI ready - Listening...');
            console.log('[LocalAI] Native session initialized successfully');
            return true;
        }
    } catch (error) {
        const wasCancelled = error.name === 'AbortError' || initializationController?.signal.aborted;
        if (wasCancelled) {
            console.log('[LocalAI] Initialization cancelled');
        } else {
            console.error('[LocalAI] Initialization error:', error);
        }
        closeLocalSession();
        // Only remove Llama cache for local mode cancellation
        if (wasCancelled && !isExternalMode(model)) {
            removeNewLlamaCacheEntries();
        }
        sendToRenderer('local-ai-download-progress', { active: false });
        sendToRenderer('session-initializing', false);
        sendToRenderer('update-status', wasCancelled ? 'Local AI download cancelled' : 'Local AI error: ' + error.message);
        return false;
    }
}

function processLocalAudio(monoChunk24k) {
    if (!isLocalActive) return;

    const pcm16k = resample24kTo16k(monoChunk24k);
    if (pcm16k.length > 0) {
        processVad(pcm16k);
    }
}

function closeLocalSession() {
    isLocalActive = false;
    initializationController?.abort();
    initializationController = null;
    stopNativeServer(llamaProcess);
    stopNativeServer(whisperProcess);
    llamaProcess = null;
    whisperProcess = null;
    llamaBaseUrl = null;
    whisperBaseUrl = null;
    llamaModel = null;
    externalBackend = null;
    isSpeaking = false;
    speechBuffers = [];
    silenceFrameCount = 0;
    speechFrameCount = 0;
    resampleRemainder = Buffer.alloc(0);
    localConversationHistory = [];
    currentSystemPrompt = null;
}

async function cancelLocalInitialization() {
    if (!initializationController) {
        return false;
    }

    initializationController.abort();
    stopNativeServer(llamaProcess);
    stopNativeServer(whisperProcess);
    await new Promise(resolve => setTimeout(resolve, 300));
    // Only remove Llama cache for local mode
    if (llamaProcess) {
        removeNewLlamaCacheEntries();
    }
    sendToRenderer('local-ai-download-progress', { active: false });
    sendToRenderer('session-initializing', false);
    return true;
}

function isLocalSessionActive() {
    return isLocalActive;
}

async function sendLocalText(text) {
    if (!isLocalActive) {
        return { success: false, error: 'No active local session' };
    }

    // Check appropriate backend based on mode
    const isExternal = !!externalBackend;
    if (isExternal && !externalBackend) {
        return { success: false, error: 'No external backend configured' };
    }
    if (!isExternal && !llamaProcess) {
        return { success: false, error: 'No local Llama process' };
    }

    try {
        await sendToLlama(text);
        return { success: true };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

async function sendLocalImage(base64Data, prompt) {
    if (!isLocalActive) {
        return { success: false, error: 'No active local session' };
    }

    // Check appropriate backend based on mode
    const isExternal = !!externalBackend;
    if (isExternal && !externalBackend) {
        return { success: false, error: 'No external backend configured' };
    }
    if (!isExternal && !llamaProcess) {
        return { success: false, error: 'No local Llama process' };
    }

    const userMessage = {
        role: 'user',
        content: [
            { type: 'text', text: prompt },
            {
                type: 'image_url',
                image_url: {
                    url: `data:image/jpeg;base64,${base64Data}`,
                },
            },
        ],
    };

    localConversationHistory.push({ role: 'user', content: prompt });
    if (localConversationHistory.length > 20) {
        localConversationHistory = localConversationHistory.slice(-20);
    }

    try {
        sendToRenderer('update-status', 'Analyzing image...');
        const messages = [
            { role: 'system', content: currentSystemPrompt || 'You are a helpful assistant.' },
            ...localConversationHistory.slice(0, -1),
            userMessage,
        ];

        let isFirst = true;
        const result = await requestLlama(messages, data => {
            sendToRenderer(isFirst ? 'new-response' : 'update-response', data);
            isFirst = false;
        });

        // result is now { content, reasoning }
        const fullContent = (result && typeof result === 'object') ? (result.content || '') : String(result || '');
        const fullText = fullContent.trim();

        if (fullText) {
            localConversationHistory.push({ role: 'assistant', content: fullText });
            saveConversationTurn(prompt, fullText);
        }

        sendToRenderer('update-status', 'Listening...');
        return { success: true, text: fullText, model: isExternal ? externalBackend.model : llamaModel };
    } catch (error) {
        console.error('[LocalAI] Image error:', error);
        sendToRenderer('update-status', 'Local AI image error: ' + error.message);
        return { success: false, error: error.message };
    }
}

module.exports = {
    initializeLocalSession,
    cancelLocalInitialization,
    processLocalAudio,
    closeLocalSession,
    isLocalSessionActive,
    sendLocalText,
    sendLocalImage,
};
