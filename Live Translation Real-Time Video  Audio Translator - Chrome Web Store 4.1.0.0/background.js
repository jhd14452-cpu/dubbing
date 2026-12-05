// background.js

// --- Globals ---
let authInitiatorPort = null;
let authInitiatorType = null;
let recordingTabId = null;
let isRecording = false;
let tokenRefreshInterval;
const REFRESH_INTERVAL = 55 * 60 * 1000;
let ongoingFetchTokens = false;
let ongoingFetchTokensTimer;
const ONGOING_FETCH_INTERVAL = 10 * 1000;
const CACHE_KEY_TOKENS = 'tokens';
const CACHE_EXPIRATION_MS_IDLE = 55 * 60 * 1000;
const CACHE_EXPIRATION_MS_UI_CLOSE = 10 * 1000;
let destroyTokens = false;
let authTimeoutTimer = null;

let offscreenReadyResolve;
let offscreenReadyPromise;

let globalSettings = {
    fromLanguage: 'auto',
    toLanguage: 'en',
    volume: 0.125,
    translationVoice: "nova",
    activePipeline: 'v4-soniox' // 'v4-soniox', 'v3-qwen', 'v2-translation', 'legacy'
};

let activePort = null;

let activeSessionMeta = null; // { sessionId, idToken, startedAt }

chrome.runtime.onInstalled.addListener(() => {
    chrome.storage.local.get(['tellus_installed_at'], (res) => {
        if (!res.tellus_installed_at) {
            chrome.storage.local.set({ tellus_installed_at: Date.now() });
        }
    });
});

// --- QWEN DECLARATIVENETREQUEST RULES START ---
const QWEN_RULE_IDS = [1001, 1002];

async function setQwenAuthRules(token) {
    if (!token) return;
    try {
        await chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: QWEN_RULE_IDS,
            addRules: [
                {
                    id: 1001,
                    priority: 1,
                    action: {
                        type: "modifyHeaders",
                        requestHeaders: [
                            { header: "Authorization", operation: "set", value: `Bearer ${token}` }
                        ]
                    },
                    condition: {
                        urlFilter: "||aliyuncs.com",
                        resourceTypes: ["websocket"]
                    }
                },
                {
                    id: 1002,
                    priority: 1,
                    action: {
                        type: "modifyHeaders",
                        requestHeaders: [
                            { header: "Authorization", operation: "set", value: `Bearer ${token}` }
                        ]
                    },
                    condition: {
                        urlFilter: "||qwencloudapi.com",
                        resourceTypes: ["websocket"]
                    }
                }
            ]
        });
    } catch (err) {
        // console.error("Failed to set Qwen DNR rules:", err);
    }
}

async function clearQwenAuthRules() {
    try {
        await chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: QWEN_RULE_IDS
        });
    } catch (err) {
        // Safe to ignore if rule does not exist
    }
}
// --- QWEN DECLARATIVENETREQUEST RULES END ---

let offscreenWatchdog = null;

function resetOffscreenWatchdog() {
    if (offscreenWatchdog) clearTimeout(offscreenWatchdog);
    offscreenWatchdog = setTimeout(() => {
        if (isRecording) {
            // console.warn("Offscreen heartbeat lost. Terminating broken session.");
            handleStopRecording(); // cleanly closes UI and resets states so user isn't stuck
        }
    }, 45000); // 45 seconds tolerance
}

async function initializeState() {
    clearQwenAuthRules().catch(e => {}); // Clean up stale Qwen rules on startup
    const recordingState = await chrome.storage.session.get(['recordingTabId', 'isRecording']);
    recordingTabId = recordingState.recordingTabId || null;
    isRecording = recordingState.isRecording || false;
    
    const sessionSettings = await chrome.storage.session.get(['fromLanguage', 'volume']);
    const localSettings = await chrome.storage.local.get([ 'toLanguage', 'translationVoice', 'speechSpeed', 'activePipeline', 'userPlan' ]);

    // ──────────────────────────────────────────────────────────────
    // FIRST-TIME MIGRATION (RUNS ONLY ONCE PER USER):
    // If user upgraded from the old extension and has no pipeline set,
    // default them to 'v4-soniox'. If already set, leave untouched!
    // ──────────────────────────────────────────────────────────────
    if (!localSettings.activePipeline) {
        localSettings.activePipeline = 'v4-soniox';
        await chrome.storage.local.set({ activePipeline: 'v4-soniox' });
    }

    globalSettings = { ...globalSettings, ...sessionSettings, ...localSettings };
    if (localSettings.userPlan) {
        globalSettings.planId = localSettings.userPlan;
    }
}

// Keep globalSettings.activePipeline in sync whenever you change it in storage
chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.activePipeline) {
        globalSettings.activePipeline = changes.activePipeline.newValue;
        // console.log("[Background] Active Pipeline updated to:", globalSettings.activePipeline);

        // If recording is active, tell offscreen.js to hot-swap pipelines in real time!
        if (isRecording) {
            chrome.runtime.sendMessage({ action: 'switchPipeline', pipeline: changes.activePipeline.newValue }).catch(e => {});
        }
    }
});

async function saveRecordingState() {
    await chrome.storage.session.set({ recordingTabId, isRecording });
}

async function saveGlobalSettings(newSettings) {
    globalSettings = { ...globalSettings, ...newSettings };
    const settingsToSaveLocal = {};
    const settingsToSaveSession = {};

    if (newSettings.toLanguage !== undefined) settingsToSaveLocal.toLanguage = newSettings.toLanguage;
    if (newSettings.fromLanguage !== undefined) settingsToSaveSession.fromLanguage = newSettings.fromLanguage;
    if (newSettings.volume !== undefined) settingsToSaveSession.volume = newSettings.volume;
    if (newSettings.speechSpeed !== undefined) settingsToSaveLocal.speechSpeed = newSettings.speechSpeed;
    
    await chrome.storage.local.set(settingsToSaveLocal);
    await chrome.storage.session.set(settingsToSaveSession);

    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
        if (tab.id && tab.url && tab.url.startsWith('https')) {
            chrome.tabs.sendMessage(tab.id, { action: 'updateGlobalSettings', settings: globalSettings }).catch(e => {});
        }
    }
}

async function broadcastRecordingState() {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
        if (tab.id && tab.url && tab.url.startsWith('https')) {
            chrome.tabs.sendMessage(tab.id, { action: "updateRecordingState", isRecording: isRecording, isRecordingThisTab: (tab.id === recordingTabId) }).catch(e => {});
        }
    }
}

async function broadcastHideUI() {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
        if (tab.id && tab.url && tab.url.startsWith('https') && (tab.id !== recordingTabId)) {
            chrome.tabs.sendMessage(tab.id, { action: 'hideUI' }).catch(e => {});
        }
    }
}

initializeState();

async function setupOffscreenDocument() {
    const existingContexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (existingContexts.length > 0) return;

    offscreenReadyPromise = new Promise((resolve) => { offscreenReadyResolve = resolve; });

    await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['WEB_RTC', 'DOM_PARSER'],
        justification: 'To process audio from tab capture for live translation, and parse authentication securely.',
    });

    await offscreenReadyPromise;
}

function ongoingFetchTokensInit() {
    ongoingFetchTokens = true;
    if (ongoingFetchTokensTimer) clearTimeout(ongoingFetchTokensTimer);
    ongoingFetchTokensTimer = setTimeout(() => { ongoingFetchTokens = false; }, ONGOING_FETCH_INTERVAL);
}

// --- Reliable Token Refresh Manager ---
function startTokenRefreshLoop() {
    if (tokenRefreshInterval) clearInterval(tokenRefreshInterval);
    // Refresh every 35 minutes while recording (well before Cognito's 60-minute expiration)
    tokenRefreshInterval = setInterval(() => {
        if (isRecording) {
            triggerTokenRefresh();
        } else {
            if (tokenRefreshInterval) clearInterval(tokenRefreshInterval);
        }
    }, 35 * 60 * 1000);
}

function triggerTokenRefresh() {
    // --- Tag as 'refresh' so it can NEVER be treated as 'initial' ---
    authInitiatorType = "refresh";
    authInitiatorPort = null;
    setupOffscreenDocument().then(() => {
        chrome.runtime.sendMessage({ action: 'fetchAuthIframe' }).catch(e => {});
    });
}

async function getIdAndAccessTokens(type, tabId, port) {
    try {
        if (type === "initial" || isRecording) {
            startTokenRefreshLoop();
        }

        const cached = await chrome.storage.local.get(CACHE_KEY_TOKENS);
        if (cached?.[CACHE_KEY_TOKENS]?.timestamp) {
            const age = Date.now() - cached[CACHE_KEY_TOKENS].timestamp;
            // Only use cached token if it is less than 35 minutes old
            if (age < 35 * 60 * 1000) {
                destroyTokens = false;
                if (type === "initial") {
                    chrome.runtime.sendMessage({ action: 'startSessionWithTokens', tokens: cached[CACHE_KEY_TOKENS].tokens }).catch(e => {});
                }
                // --- FIX: Clean up initiator state on cache hit ---
                authInitiatorType = null;
                authInitiatorPort = null;
                ongoingFetchTokens = false;
                return;
            }
        }

        if (ongoingFetchTokens) return;
        ongoingFetchTokensInit();

        await setupOffscreenDocument();
        chrome.runtime.sendMessage({ action: 'fetchAuthIframe' }).catch(e => {});

        if (authTimeoutTimer) clearTimeout(authTimeoutTimer);
        authTimeoutTimer = setTimeout(() => {
            ongoingFetchTokens = false;
            if (authInitiatorPort) {
                try { authInitiatorPort.postMessage({ action: 'authTimeout' }); } catch(e) {}
            }
            handleStopRecording();
            authInitiatorPort = null;
            authInitiatorType = null;
        }, 60000);

    } catch (error) {
        ongoingFetchTokens = false;
        handleStopRecording();
    }
}

function deleteTokens() {
    chrome.storage.local.remove(CACHE_KEY_TOKENS, () => {
        if (!chrome.runtime.lastError) {
            destroyTokens = false;
            if (recordingTabId) chrome.tabs.sendMessage(recordingTabId, { action: 'hideUI' }).catch(e => {});
        }
    });
}

async function initDeleteTokens() {
    const cached = await chrome.storage.local.get(CACHE_KEY_TOKENS);
    if (cached?.[CACHE_KEY_TOKENS]?.timestamp) {
        const age = Date.now() - cached[CACHE_KEY_TOKENS].timestamp;
        if (age > CACHE_EXPIRATION_MS_UI_CLOSE) {
            deleteTokens();
        } else {
            const destroyIn = (CACHE_EXPIRATION_MS_UI_CLOSE - age) > 0 ? (CACHE_EXPIRATION_MS_UI_CLOSE - age) : 0;
            destroyTokens = true;
            setTimeout(() => { if (destroyTokens) deleteTokens(); }, destroyIn);
        }
    }
}

async function checkIfScriptsInjected(tabId) {
    try {
        const [result] = await chrome.scripting.executeScript({
            target: { tabId: tabId },
            func: () => !!document.getElementById('tellus-root-container-idHeRsIlfS')
        });
        return result.result;
    } catch (e) { return false; }
}

async function injectScripts(tabId) {
    try { await chrome.scripting.executeScript({ target: { tabId: tabId }, files:['root.js', 'content.js'] }); } catch (e) {}
}

function toggleApp(tabId) {
    try {
        chrome.tabs.sendMessage(tabId, { action: 'toggleUIVisibility', isRecordingThisTab: isRecording && (tabId === recordingTabId) }).catch(e => {});
    } catch (e) { }

    authInitiatorType = "iconInit";
    authInitiatorPort = null;
    getIdAndAccessTokens("iconInit", tabId, null);
}

chrome.action.onClicked.addListener(async (tab) => {
    if (tab.status !== 'complete') return;
    try {
        const isInjected = await checkIfScriptsInjected(tab.id);
        if (!isInjected) await injectScripts(tab.id);
        else toggleApp(tab.id); 
    } catch (e) { }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => { if (!isRecording) initDeleteTokens(); });
chrome.tabs.onActivated.addListener(async (activeInfo) => { await broadcastHideUI(); if (!isRecording) initDeleteTokens(); });
chrome.windows.onFocusChanged.addListener(async (windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) { await broadcastHideUI(); return; }
    try {
        const [activeTabInWindow] = await chrome.tabs.query({ active: true, windowId: windowId });
        if (activeTabInWindow) {
            if (!(isRecording && activeTabInWindow.id === recordingTabId)) await broadcastHideUI();
            if (!isRecording) initDeleteTokens();
        }
    } catch (e) { }
});

chrome.runtime.onConnect.addListener((port) => {
    port.onMessage.addListener(async (request) => {
        switch (request.action) {
            case 'submitVoiceReplicaConsent': {
                const postConsent = async (idToken) => {
                    const res = await fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            "Authorization": `Bearer ${idToken}`
                        },
                        body: JSON.stringify({ action: "consent_voice_replica" })
                    });
                    if (res.ok) {
                        await chrome.storage.local.set({ 'voiceReplicaConsented': true });
                        port.postMessage({ action: 'voiceReplicaConsentSuccess' });
                    } else {
                        port.postMessage({ action: 'voiceReplicaConsentFailed' });
                    }
                };

                try {
                    const cached = await chrome.storage.local.get(CACHE_KEY_TOKENS);
                    let idToken = cached?.[CACHE_KEY_TOKENS]?.tokens?.idToken;
                    const age = cached?.[CACHE_KEY_TOKENS]?.timestamp
                        ? (Date.now() - cached[CACHE_KEY_TOKENS].timestamp)
                        : Infinity;

                    if (idToken && age < 45 * 60 * 1000) {
                        await postConsent(idToken);
                    } else {
                        // Token was cleared by initDeleteTokens() or not cached yet: fetch fresh token first
                        await setupOffscreenDocument();
                        let settled = false;
                        const consentAuthListener = async (request, sender) => {
                            if (!sender.origin || !sender.origin.startsWith("https://tellusai.app")) return;
                            if (request.type !== 'authTokens' || settled) return;
                            settled = true;
                            chrome.runtime.onMessageExternal.removeListener(consentAuthListener);
                            if (request.status === 'success' && request.tokens?.idToken) {
                                try {
                                    await postConsent(request.tokens.idToken);
                                } catch (err) {
                                    port.postMessage({ action: 'voiceReplicaConsentFailed', error: err.message });
                                }
                            } else {
                                chrome.tabs.create({ url: 'https://tellusai.app/login?error=extension_login_failure' });
                                port.postMessage({ action: 'voiceReplicaConsentFailed', error: 'Not signed in' });
                            }
                        };
                        chrome.runtime.onMessageExternal.addListener(consentAuthListener);
                        chrome.runtime.sendMessage({ action: 'fetchAuthIframe' }).catch(() => {});

                        setTimeout(() => {
                            if (!settled) {
                                settled = true;
                                chrome.runtime.onMessageExternal.removeListener(consentAuthListener);
                                port.postMessage({ action: 'voiceReplicaConsentFailed', error: 'Auth timeout' });
                            }
                        }, 15000);
                    }
                } catch (e) {
                    port.postMessage({ action: 'voiceReplicaConsentFailed', error: e.message });
                }
                break;
            }
            case 'startRecording':
                if (isRecording) return;
                
                // 1. CRITICAL: Consume User Gesture IMMEDIATELY before ANY other async operations!
                let streamId;
                try {
                    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: port.sender.tab.id });
                } catch (err) {
                    // console.error("Failed to capture tab:", err);
                    port.postMessage({ action: 'warningMessage-unknown' }); // Trigger fallback popup if gesture fails
                    return; // Stop here if user gesture failed
                }

                authInitiatorPort = port;
                activePort = port;
                authInitiatorType = "initial";
                
                // 2. Safely toggle UI now that we hold the streamId
                isRecording = true;
                recordingTabId = port.sender.tab.id;
                
                // Fire these without awaiting to keep synchronous execution moving
                saveRecordingState().catch(e => {});
                chrome.action.setBadgeText({ text: 'REC' });
                broadcastRecordingState().catch(e => {});

                // 3. Now safe to do async offscreen setup
                try {
                    await setupOffscreenDocument();
                    
                    chrome.runtime.sendMessage({ action: 'captureAndHold', streamId }).catch(e => {});
                    getIdAndAccessTokens("initial", port.sender.tab.id, port);
                } catch (err) {
                    handleStopRecording();
                }
                break;
            case 'stopRecording': handleStopRecording(); break;
            case 'getRecordingState':
                if (isRecording && recordingTabId === port.sender.tab.id) {
                    activePort = port; // Restore activePort after service worker sleep/reconnect
                }
                port.postMessage({
                    action: "updateState",
                    isRecording: isRecording,
                    isRecordingThisTab: (recordingTabId === port.sender.tab.id),
                    settings: globalSettings
                });
                break;
            case 'setPipeline':
                await saveGlobalSettings({ activePipeline: request.pipeline });
                break;
            case 'setLanguages':
                await saveGlobalSettings({ fromLanguage: request.from, toLanguage: request.to });
                if (isRecording) chrome.runtime.sendMessage(request).catch(e => {});
                break;
            case 'setVoice':
                await saveGlobalSettings({ translationVoice: request.translationVoice });
                if (isRecording) chrome.runtime.sendMessage(request).catch(e => {});
                break;
            case 'setVolume':
                await saveGlobalSettings({ volume: request.volume });
                if (isRecording) chrome.runtime.sendMessage(request).catch(e => {});
                break;
            case 'setRealtimeVolume':
                if (isRecording) chrome.runtime.sendMessage({ action: 'setVolume', volume: request.volume }).catch(e => {});
                break;
            case 'setSpeed':
                await saveGlobalSettings({ speechSpeed: request.speed });
                if (isRecording) chrome.runtime.sendMessage(request).catch(e => {});
                break;
            case 'initialSettingsResponse': chrome.runtime.sendMessage(request).catch(e => {}); break;
            case 'turnOnSpeech': chrome.runtime.sendMessage({ action: 'turnOnSpeech' }).catch(e => {}); break;
            case 'turnOffSpeech': chrome.runtime.sendMessage({ action: 'turnOffSpeech' }).catch(e => {}); break;
            case 'ping': port.postMessage({ action: 'pong' }); break;
        }
    });

    port.onDisconnect.addListener(() => { if (port.sender.tab.id === recordingTabId) handleStopRecording(); });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'keep-alive') {
        resetOffscreenWatchdog();
    }
    if (message.action === 'scriptsInjectedAndLoaded') toggleApp(sender.tab.id);
    if (message.action === 'offscreenReady') {
        if (offscreenReadyResolve) { offscreenReadyResolve(); offscreenReadyResolve = null; }
    }
    if (message.action === 'getInitialSettings') {
        if (activePort) activePort.postMessage({ action: "getInitialSettings" });
    }
    if (message.action === 'voiceReplicaConsentRequired') {
        if (activePort) {
            try { activePort.postMessage({ action: 'voiceReplicaConsentRequired' }); } catch (e) {}
        }
        handleStopRecording();
    }
    if (message.action === 'syncUserPlan') {
        globalSettings.planId = message.planId;
        chrome.storage.local.set({ userPlan: message.planId });
        if (activePort) {
            try { activePort.postMessage({ action: 'updateUserPlan', planId: message.planId }); } catch (e) {}
        }
    }
    if (message.action === 'syncActivePipeline') {
        globalSettings.activePipeline = message.pipeline;
        chrome.storage.local.set({ activePipeline: message.pipeline });
        if (activePort) {
            try { activePort.postMessage({ action: 'updateActivePipeline', pipeline: message.pipeline }); } catch (e) {}
        }
    }
    if (message.action === 'showRoutingNotice') {
        if (activePort) {
            try {
                activePort.postMessage({
                    action: 'showRoutingNotice',
                    message: message.message,
                    pipeline: message.pipeline
                });
            } catch (e) {}
        }
    }
    if (message.action === 'requestImmediateTokenRefresh') {
        triggerTokenRefresh();
    }
    if (message.action === 'forwardCaption') {
        if (activePort) {
            try { activePort.postMessage({ action: 'updateCaption', text: message.text, isV2: message.isV2 }); } catch (e) {}
        }
    }
    if (message.action === 'showCaptionsUI') {
        if (activePort) {
            chrome.storage.local.get(['showCaptions']).then((showCaptions) => {
                try { activePort?.postMessage({ action: 'showCaptions', showCaptions }); } catch (e) {}
            }).catch(() => {});
        }
    }
    if (message.action === 'hideCaptionsUI') {
        if (activePort) {
            try { activePort.postMessage({ action: 'hideCaptions' }); } catch (e) {}
        }
    }
    if (message.action === 'forwardHistorySubtitles') {
        if (activePort) {
            try { activePort.postMessage({ action: 'updateHistorySubtitles', translation: message.translation, transcript: message.transcript }); } catch (e) {}
        }
    }
    if (message.action === 'forwardV2HistorySubtitle') {
        if (activePort) {
            try {
                activePort.postMessage({
                    action: 'updateV2HistorySubtitle',
                    translation: message.translation,
                    transcript: message.transcript,
                    blockId: message.blockId,
                    sessionId: message.sessionId
                });
            } catch (e) {}
        }
    }
    if (message.action === 'doNotAllowSpeech') {
        saveGlobalSettings({ speechOn: false }).catch(() => {});
        if (activePort) {
            const resolvedTier = message.tierCategory || message.tier || 'free';
            try {
                activePort.postMessage({
                    action: 'doNotAllowSpeech',
                    freeTierUsageStop: message.freeTierUsageStop,
                    tierCategory: resolvedTier,
                    tier: resolvedTier
                });
            } catch (e) {}
        }
    }
    if (message.action === 'translation-ready') {
        if (activePort) activePort.postMessage({ action: "stopLoadingAnim" });
    }
    if (message.action === 'sessionIdleTimeout') {
        if (activePort) {
            try { activePort.postMessage({ action: 'warningMessage-idleTimeout' }); } catch (e) {}
        }
        handleStopRecording();
    }
    if (message.action === 'sessionSetupFailed') handleStopRecording();
    if (message.action === 'usageLimitReached') {
        if (activePort) activePort.postMessage({ action: "usageLimitReached" });
        handleStopRecording();
    }
    if (message.action === 'openAiError_ServerShutdown') {
        if (activePort) activePort.postMessage({ action: "openAiError_ServerShutdown" });
        handleStopRecording();
    }
    if (message.action === 'initDeleteTokens') initDeleteTokens();

    if (message.action === 'getActivePipeline') {
        sendResponse({ activePipeline: globalSettings.activePipeline || 'v4-soniox' });
        return false;
    }

    if (message.action === 'setupQwenAuthRule') {
        const token = message.token?.trim();
        if (!token) {
            sendResponse({ success: false, error: "Empty token" });
            return false;
        }
        chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: [1001, 1002],
            addRules: [
                {
                    id: 1001,
                    priority: 1,
                    action: {
                        type: "modifyHeaders",
                        requestHeaders: [{ header: "Authorization", operation: "set", value: `Bearer ${token}` }]
                    },
                    condition: { urlFilter: "*aliyuncs.com*", resourceTypes: ["websocket", "xmlhttprequest", "other"] }
                },
                {
                    id: 1002,
                    priority: 1,
                    action: {
                        type: "modifyHeaders",
                        requestHeaders: [{ header: "Authorization", operation: "set", value: `Bearer ${token}` }]
                    },
                    condition: { urlFilter: "*qwencloudapi.com*", resourceTypes: ["websocket", "xmlhttprequest", "other"] }
                }
            ]
        }).then(() => sendResponse({ success: true }))
          .catch((err) => sendResponse({ success: false, error: err.message }));
        return true; // Keeps message channel open for async sendResponse!
    }

    if (message.action === 'clearQwenAuthRule') {
        clearQwenAuthRules().then(() => sendResponse({ success: true }));
        return true;
    }

    if (message.action === 'broadcastTheme') {
        const newTheme = message.theme;
        chrome.tabs.query({}, (tabs) => {
            tabs.forEach(tab => {
                if (tab.id !== sender.tab.id) chrome.tabs.sendMessage(tab.id, { action: 'applyThemeBroadcast', theme: newTheme }).catch(() => {});
            });
        });
    }

    if (message.action === 'broadcastCCType') {
        const newCCType = message.ccType;
        chrome.tabs.query({}, (tabs) => {
            tabs.forEach(tab => {
                if (tab.id !== sender.tab.id) chrome.tabs.sendMessage(tab.id, { action: 'applyCCTypeBroadcast', ccType: newCCType }).catch(() => {});
            });
        });
    }

    if (message.action === 'getInitialVolume') {
        if (sender.url.includes(chrome.runtime.getURL('offscreen.html'))) {
            sendResponse({ volume: globalSettings.volume });
        }
        return false;
    }

    if (message.action === 'WEBSOCKET_DISCONNECTED') {
        if (recordingTabId) {
            chrome.tabs.sendMessage(recordingTabId, { action: 'webSocketDisconnected', type: 'closed', message: `Reason: ${message.reason}; Code: ${message.code}` }).catch(() => {});
        }
        handleStopRecording();
    }

    if (message.action === 'WEBSOCKET_ERROR') {
        if (recordingTabId) {
            chrome.tabs.sendMessage(recordingTabId, { action: 'webSocketDisconnected', type: message.action, message: `Error: ${message.error}` }).catch(() => {});
        }
        handleStopRecording();
    }

    if (message.action === 'syncLegacySubscriber') {
        chrome.storage.local.set({ is_legacy_subscriber: message.isLegacySubscriber });
        chrome.tabs.query({}, (tabs) => {
            tabs.forEach(tab => {
                if (tab.id && tab.url && tab.url.startsWith('https')) {
                    chrome.tabs.sendMessage(tab.id, {
                        action: 'updateLegacySubscriber',
                        isLegacySubscriber: message.isLegacySubscriber
                    }).catch(() => {});
                }
            });
        });
    }

    if (message.action === 'activeSessionStarted') {
        activeSessionMeta = {
            sessionId: message.sessionId,
            idToken: message.idToken,
            startedAt: Date.now()
        };
    }
    if (message.action === 'activeSessionStopped') {
        if (activeSessionMeta && activeSessionMeta.sessionId === message.sessionId) {
            const elapsedSec = Math.max(0, Math.round((Date.now() - activeSessionMeta.startedAt) / 1000));
            chrome.storage.local.get(['tellus_active_seconds', 'tellus_sessions_count', 'tellus_installed_at'], (res) => {
                chrome.storage.local.set({
                    tellus_installed_at: res.tellus_installed_at || Date.now(),
                    tellus_active_seconds: (res.tellus_active_seconds || 0) + elapsedSec,
                    tellus_sessions_count: (res.tellus_sessions_count || 0) + 1
                });
            });
            activeSessionMeta = null;
        }
    }
    if (message.action === 'syncRatingPromptStatusFromServer') {
        if (message.status === 'completed' || message.status === 'never') {
            chrome.storage.local.set({ tellus_rating_status: message.status });
        }
    }
    if (message.action === 'syncRatingPromptStatus') {
        const status = message.status;
        if (status === 'completed' || status === 'never') {
            chrome.storage.local.get(CACHE_KEY_TOKENS, (cached) => {
                const idToken = cached?.[CACHE_KEY_TOKENS]?.tokens?.idToken || activeSessionMeta?.idToken;
                if (!idToken) return;
                fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Authorization": `Bearer ${idToken}`
                    },
                    body: JSON.stringify({
                        action: "update_rating_status",
                        status: status
                    })
                }).catch(() => {});
            });
        }
    }
});

async function handleCacheTokens(tokens) {
    try {
        if (activeSessionMeta && tokens?.idToken) {
            activeSessionMeta.idToken = tokens.idToken;
        }
        await chrome.storage.local.set({ [CACHE_KEY_TOKENS]: { tokens, timestamp: Date.now() } });
        ongoingFetchTokens = false;
    } catch (e) { }
}

chrome.runtime.onMessageExternal.addListener((request, sender, sendResponse) => {
    if (!sender.origin || !sender.origin.startsWith("https://tellusai.app")) return;
    
    if (request.type === 'authTokens') {
        sendResponse({ received: true });

        if (authTimeoutTimer) clearTimeout(authTimeoutTimer);

        if (request.status === 'success') {
            // ONLY start a session if this was an explicit user-initiated start
            if (authInitiatorType === "initial") { 
                if (isRecording) {
                    chrome.runtime.sendMessage({ action: 'startSessionWithTokens', tokens: request.tokens }).catch(e => {});
                }
            } else {
                // Background refresh: ONLY push fresh tokens to offscreen
                if (isRecording) {
                    chrome.runtime.sendMessage({ action: 'updateTokensOffscreenCapture', tokens: request.tokens }).catch(e => {});
                }
            }

            handleCacheTokens(request.tokens);
        } else {
            // Only kill recording if INITIAL authentication failed at startup
            if (authInitiatorType === "initial") {
                if (authInitiatorPort) {
                    try { authInitiatorPort.postMessage({ action: 'authFailed', message: request.message }); } catch (e) {}
                }
                // Open login tab from background service worker (never blocked by popup blocker!)
                chrome.tabs.create({ url: 'https://tellusai.app/login?error=extension_login_failure' });
                handleStopRecording();
            } else {
                console.warn("[Background] Background token refresh failed. Retrying on next interval.");
            }
        }
        
        ongoingFetchTokens = false;
        authInitiatorPort = null;
        authInitiatorType = null;
    }
    return true; 
});

async function handleStopRecording() {
    if (!isRecording) return;

    // Backup settlement + usage accumulation in case offscreen crashed unexpectedly
    if (activeSessionMeta) {
        const meta = activeSessionMeta;
        activeSessionMeta = null;
        const elapsedSec = Math.max(0, Math.round((Date.now() - meta.startedAt) / 1000));
        chrome.storage.local.get(['tellus_active_seconds', 'tellus_sessions_count', 'tellus_installed_at'], (res) => {
            chrome.storage.local.set({
                tellus_installed_at: res.tellus_installed_at || Date.now(),
                tellus_active_seconds: (res.tellus_active_seconds || 0) + elapsedSec,
                tellus_sessions_count: (res.tellus_sessions_count || 0) + 1
            });
        });
        setTimeout(() => {
            if (meta.idToken && meta.sessionId) {
                fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Authorization": `Bearer ${meta.idToken}`
                    },
                    body: JSON.stringify({
                        action: "stop",
                        sessionId: meta.sessionId,
                        reason: "background_backup"
                    })
                }).catch(() => {});
            }
        }, 1200);
    }

    initDeleteTokens();
    clearQwenAuthRules().catch(() => {});
    isRecording = false;
    recordingTabId = null;
    activePort = null;
    saveRecordingState().catch(() => {});
    chrome.action.setBadgeText({ text: '' });
    broadcastRecordingState().catch(() => {});
    try { await chrome.runtime.sendMessage({ action: 'stopOffscreenCapture' }); } catch (e) {}
}