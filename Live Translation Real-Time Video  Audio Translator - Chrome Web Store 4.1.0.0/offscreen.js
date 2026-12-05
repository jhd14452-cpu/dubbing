
// Globals
let pc;
let ws;
let localStream;
let audioContext;
let sourceGainNode;             // Volume controller for the original tab audio
let speechSource;
let ttsAudioElement = null;     // The hidden HTML audio player
let ttsMediaSourceNode = null;  // The bridge into the Web Audio API

let audioMonitor = null;
let lastSpeechStartedTime = 0;

let iceRefreshTimer = null;

let audioQueue = [];            // The queue will store the raw ArrayBuffer data, which is more efficient
let isPlaying = false;

let isSessionRunning = false;
let keepAliveInterval;          // The interval for our new heartbeat
let fromLanguage = 'auto';
let toLanguage = 'en';
let translationVoice = 'nova';
let speechOn = false;
let normalSubtitleOnlyQueue = [];
let isPlayingSubtitles = false;
let setVolume = 0.125;          // Default value, same as in getInitialVolumeFromBackground()

// --- State Machine Globals ---
let heldStream = null;
let pendingTokens = null;

// --- Serverless State Management Globals ---
let awsWs = null;                       // Will hold the connection to AWS API Gateway WebSocket
let transcriptQueue =[];                // Buffer for incoming OpenAI transcripts
let isProcessingTranscript = false;     // Lock for the transcript queue
let pendingTranscriptFragment = {};     // Holds short transcripts (e.g., 1-2 words) to combine with the next chunk
let translationContext = [];            // Stores trailing context: [{ transcript: "...", translation: "..." }]
const CONTEXT_SIZE = 5;                 // How many previous conversational turns to remember
let flushTimer = null;                  // Timer to force-flush buffered words if the user stops speaking
const BUFFERED_WORDS_FLUSH_TIMEOUT_MS = 3 * 1000;
let uiSpeed = 1.0;
let speedFactor = 1.15;                 // TTS playback speed; Maps uiSpeed * 1.15

// --- TRANSLATION PIPELINE (Step 1) ---
let currentTranslationId = 0;           // Assigns a unique ID to outgoing translation requests
let expectedTranslationId = 0;          // The next translation ID we are allowed to process
let pendingTranslationsBuffer = new Map(); 
let translationOrderingTimeout = null;  // Timer to skip missing translation IDs

// --- TTS PIPELINE (Step 2) ---
let currentTtsId = 0;                   // Assigns a unique ID to outgoing TTS requests
let expectedTtsId = 0;                  // The next TTS ID we are allowed to play
let pendingTtsBuffer = new Map();       
let ttsOrderingTimeout = null;          // Timer to skip missing TTS IDs
let currentAssemblingAudio = null;      // Temporary storage for audio chunks arriving via WS

const ORDERING_TIMEOUT_MS = 12000;      // 12 seconds grace period before skipping an ID

// --- ROBUST SENTENCE LOGIC GLOBALS ---
let pendingSentenceFragment = '';       // Buffers incomplete sentences before TTS
let ttsSentenceBuffer =[];             // Queues complete sentences waiting to be dispatched to TTS
let ttsSentenceBufferTimer = null;      // Small delay to group sentences for TTS API

// --- Transcription duration calc ---
const seenStartedIds = new Set();
const subtitleOnlyDuration = {};

// --- WebRTC & Refresh Globals ---
let openAiDc = null;                    // The active OpenAI WebRTC Data Channel
let currentIdToken = null;              // Stored to fetch new ephemeral keys during refresh
let keyRefreshTimer = null;
let activeCallId = null;
// const KEY_REFRESH_INTERVAL_MS = 25 * 60 * 1000; // 25 minutes // <--- Replaced by SERVER_FORCED_REFRESH_MS

// --- OPENAI CONNECTION REFRESH & CLEANUP ---
const SERVER_FORCED_REFRESH_MS = 13.5 * 60 * 1000; // 13.5 Minutes

// --- Transcription Fallback Globals ---
let availableTranscriptionModels =[];
let currentTranscriptionModelIndex = 0;
// -----------------------------------

// --- DUAL-PATH TRANSCRIPT BUFFERS ---
let subtitleTranscriptQueue = [];
let ttsTranscriptQueue = [];

let isProcessingSubtitleTranscript = false;
let isProcessingTtsTranscript = false;

// Subtitle Path State
let subtitleShortBuffer = [];
let subtitleDurationBuffer = [];
let subtitleSpeechStartTimeout = null;

// TTS Path State
let ttsPendingFragment = {};

// Variables to track the transcripts
let ttsPendingOriginalTranscript = '';  // Accumulates original transcript through robust logic
let ttsIdToTranscriptMap = new Map();   // Maps the TTS ID to its original transcript

// Force commit audio for transcription if user talks too long without pause
let forceCommitTimer = null;
const FORCE_COMMIT_TIMER = 5 * 1000;       // Force commit exactly 5 seconds after speech started if not automatically done through OpenAI's 'server_vad' that has a 'silence_duration_ms: 250' detection listener

// --- PIPELINE ARCHITECTURE STATE ---
let currentPipeline = 'legacy';
let isSwitchingPipeline = false;

// --- UNIVERSAL INACTIVITY WATCHDOG (ALL PIPELINES) ---
let silenceCheckInterval = null;
let lastTranslationActivityTime = Date.now();
const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000; // After 5 minutes if inactivity, translation auto-stops

// ──────────────────────────────────────────────────────────────────
//  UNIFIED MONOTONIC HISTORY SEQUENCER (PREVENTS SUBTITLE DISPLACEMENT)
// ──────────────────────────────────────────────────────────────────
const unifiedSessionId = Date.now().toString(36) + Math.random().toString(36).substring(2);
let unifiedBlockId = 0; // Monotonically advances across ALL pipelines and speaker turns!

// ──────────────────────────────────────────────────────────────────
// INDEPENDENT BLOCK MEMORY MAP (STOPS DUPLICATE LINE BLEEDING)
// ──────────────────────────────────────────────────────────────────
let historyBlockTexts = new Map(); // blockId -> text

function getBlockText(bId) {
    return historyBlockTexts.get(bId) || "";
}

// 1. FOR RAW STT TOKENS: Directly concatenates without stripping or forcing spaces!
// Allows Soniox BPE sub-words ("pun" + "kt" + "en") to form clean whole words ("punkten")
function appendRawTokenToBlock(bId, rawTokenText) {
    if (!rawTokenText) return getBlockText(bId);
    const prev = getBlockText(bId);
    const updated = prev + rawTokenText;
    historyBlockTexts.set(bId, updated);
    return updated;
}

// 2. FOR COMPLETE PHRASES/CLAUSES: Joins full sentences with a single space
function appendClauseToBlock(bId, clauseText) {
    const clean = (clauseText || "").trim();
    if (!clean) return getBlockText(bId);
    const prev = getBlockText(bId);
    const sep = (prev && !prev.endsWith(" ") && !clean.startsWith(" ")) ? " " : "";
    const updated = prev + sep + clean;
    historyBlockTexts.set(bId, updated);
    return updated;
}

// ──────────────────────────────────────────────────────────────────────
//  COMPREHENSIVE LANGUAGE NORMALIZATION & CUSTOM (EXPERIMENTAL) PARSER
// ──────────────────────────────────────────────────────────────────────
const LANGUAGE_NAME_TO_CODE = {
    'afrikaans': 'af', 'albanian': 'sq', 'arabic': 'ar', 'armenian': 'hy', 'asturian': 'ast',
    'azerbaijani': 'az', 'basque': 'eu', 'belarusian': 'be', 'bengali': 'bn', 'bosnian': 'bs',
    'bulgarian': 'bg', 'cantonese': 'yue', 'catalan': 'ca', 'cebuano': 'ceb', 'chinese': 'zh',
    'croatian': 'hr', 'czech': 'cs', 'danish': 'da', 'dutch': 'nl', 'english': 'en',
    'estonian': 'et', 'filipino': 'fil', 'finnish': 'fi', 'french': 'fr', 'galician': 'gl',
    'german': 'de', 'greek': 'el', 'gujarati': 'gu', 'hebrew': 'he', 'hindi': 'hi',
    'hungarian': 'hu', 'icelandic': 'is', 'indonesian': 'id', 'italian': 'it', 'japanese': 'ja',
    'javanese': 'jv', 'kannada': 'kn', 'kazakh': 'kk', 'korean': 'ko', 'kyrgyz': 'ky',
    'latvian': 'lv', 'lithuanian': 'lt', 'macedonian': 'mk', 'malay': 'ms', 'malayalam': 'ml',
    'maori': 'mi', 'marathi': 'mr', 'nepali': 'ne', 'norwegian': 'no', 'persian': 'fa',
    'polish': 'pl', 'portuguese': 'pt', 'punjabi': 'pa', 'romanian': 'ro', 'russian': 'ru',
    'serbian': 'sr', 'slovak': 'sk', 'slovenian': 'sl', 'spanish': 'es', 'swahili': 'sw',
    'swedish': 'sv', 'tagalog': 'tl', 'tajik': 'tg', 'tamil': 'ta', 'telugu': 'te',
    'thai': 'th', 'turkish': 'tr', 'ukrainian': 'uk', 'urdu': 'ur', 'vietnamese': 'vi', 'welsh': 'cy'
};

function normalizeLanguageForPipeline(lang, pipeline) {
    if (!lang) return 'en';
    let code = lang.trim().toLowerCase();

    // Map English name to ISO code if user typed in Custom input
    if (LANGUAGE_NAME_TO_CODE[code]) {
        code = LANGUAGE_NAME_TO_CODE[code];
    }

    // Pipeline-specific dialect & compatibility mappings:
    if (pipeline === 'v3-qwen') {
        if (code === 'no') return 'nb';   // Qwen uses nb for Norwegian Bokmål
        if (code === 'tl') return 'fil';  // Qwen uses fil for Filipino
    } else if (pipeline === 'v4-soniox') {
        if (code === 'nb') return 'no';   // Soniox uses no
        if (code === 'fil') return 'tl';  // Soniox uses tl
        if (code === 'yue') return 'zh';  // Soniox doesn't support Cantonese; map to Chinese so it never crashes!
        if (code === 'ceb' || code === 'jv') return 'id'; // Map Cebuano/Javanese to Indonesian
        if (code === 'ast') return 'es';  // Map Asturian to Spanish
    }
    return code;
}

// --- SONIOX PIPELINE GLOBALS ---
let sonioxIsTranslationMode = true; // Tracks if Soniox is running translation or pure transcription
let sonioxSttWs = null;
let sonioxTtsWs = null;
let sonioxAudioProcessor = null;
let sonioxPcmBuffer = [];
const SONIOX_CHUNK_SAMPLES = 1600; // 100ms at 16kHz

// Soniox Stream Management & Text-Audio Binding
let sonioxSttApiKey = null;
let sonioxSttWsUrl = null;
let sonioxTtsApiKey = null;
let sonioxTtsWsUrl = null;
let sonioxSpeechAllowed = false;
let isSonioxTtsConnecting = false; // Prevents dropping speech while token is minted in background!
let sonioxTtsStreamCounter = 0;
let sonioxExpectedStreamId = 1;
let sonioxCurrentStreamId = null;
let sonioxCurrentStreamActive = false;
let sonioxCurrentStreamWordCount = 0;
let sonioxCurrentStreamCharCount = 0;

let sonioxStreamBuffers = new Map();           // stream_id -> PCM chunks
let sonioxStreamTexts = new Map();             // stream_id -> { translation: "", original: "" }
let sonioxStreamBlockIds = new Map();          // stream_id -> unifiedBlockId
let sonioxPendingCompletedStreams = new Map(); // numericId -> { wavBuffer, translation, blockId }
let sonioxStreamOrderingTimeout = null;
let sonioxTtsKeepaliveInterval = null;
let sonioxRenewalTimer = null;
let isSonioxRenewing = false;

// ──────────────────────────────────────────────────────────────────
// SINGLE SOURCE OF TRUTH (PREVENTS SUBTITLE RE-ANIMATION & OVERWRITING):
// This single variable holds the entire text of the current speaker's row
// across BOTH subtitles-only and voice modes!
// ──────────────────────────────────────────────────────────────────
let sonioxCurrentSpeaker = null; // Speaker Paragraph Tracking

// Calibrated AI Voice Volume Multipliers
const SONIOX_VOICE_GAIN = 1; // Comfortable, natural volume for loud normalized Soniox audio

// Soniox Real-Time Telemetry Tracking
let sonioxStreamStartTimes = new Map(); // numericId -> timestamp when first token was sent

// --- QWEN PIPELINE GLOBALS START ---
function isQwenTextOnlyException(lang) {
    if (!lang) return false;
    const code = lang.trim().toLowerCase();
    return code === 'is' || code === 'icelandic' || code === 'fil' || code === 'filipino' || code === 'tl';
}
let qwenWs = null;
let qwenAudioProcessor = null;
let qwenPcmBuffer = [];
const QWEN_SAMPLE_RATE = 16000;
const QWEN_CHUNK_SAMPLES = 1600; // 100ms of audio at 16kHz
const QWEN_AUDIO_LANGS = [
    'zh', 'en', 'ar', 'de', 'fr', 'es', 'pt', 'id', 'it', 'ko', 'ru', 'th',
    'vi', 'ja', 'tr', 'hi', 'ms', 'nl', 'ur', 'nb', 'no', 'sv', 'da', 'he',
    'fi', 'pl', 'is', 'cs', 'fil', 'tl', 'fa'
];
const QWEN_VOICE_GAIN = 4.0;    // Amplification for quiet Qwen audio

// --- QWEN RENEWAL GLOBALS ---
let qwenRenewalTimer = null;
let qwenNextWs = null;
let isQwenRenewing = false;

// --- QWEN AUDIO PLAYBACK GLOBALS ---
let qwenNextPlayTime = 0; // Delete?
let qwenActiveSources = []; // Delete?

// --- QWEN AUDIO ENGINE GLOBALS ---
let qwenPcmChunks = [];
let qwenPcmTotalBytes = 0;
let qwenAudioQueue = [];
let isQwenAudioPlaying = false;
let currentPlayingDurationSec = 0; // Tracks duration of the segment currently in the soundcard!
let qwenAudioElement = null;
let qwenMediaSourceNode = null;
let qwenGainNode = null;

// Qwen Sentence Cadence Accumulator
let qwenTextBuffer = "";
let qwenPendingSentence = "";
let qwenAudioSettlingTimer = null;
const QWEN_AUDIO_SETTLE_MS = 650; // Tightened to 450ms to commit audio 100ms faster per sentence than 550ms. — But that caused syllables at end of audio to be cut off and first be pronounced with the next subtitles arriving, so we test using 650ms again

// ──────────────────────────────────────────────────────────────────────
//  DEEP AUDIO & TEXT PROFILING HARNESS (MILLISECOND STOPWATCH)
// ──────────────────────────────────────────────────────────────────────
const QwenProfiler = {
    segmentId: 0,
    lastEndedTime: 0,           // Exact timestamp when previous audio stopped
    queueHistory: [],
    
    // Logs instantaneous queue depth (both text buffer and audio queue)
    logState: function(trigger) {
        const textWords = (qwenTextBuffer || "").trim().split(/\s+/).filter(Boolean).length;
        const pendingWords = (qwenPendingSentence || "").trim().split(/\s+/).filter(Boolean).length;
        // console.log(
        //     `%c[QWEN BUFFER STATE @ ${trigger}] %cAudio Queue: ${qwenAudioQueue.length} items (${(qwenPcmTotalBytes / 48000).toFixed(2)}s uncommitted PCM) | Text Buffer: ${textWords + pendingWords} words | Playing: ${isQwenAudioPlaying}`,
        //     "color: #94a3b8; font-weight: bold;",
        //     "color: #cbd5e1;"
        // );
    }
};

// --- V2 TRANSLATION (VOICE MODE) BUFFERS ---
let v2CurrentSubtitle = "";
let v2CurrentInput = "";
let v2DebounceTimer = null;

// ──────────────────────────────────────────────────────────────────────
//  UNIVERSAL 55s B HEARTBEAT (1-MINUTE ATOMIC LEDGER)
//  Deducts 60s in DynamoDB every minute while session is active!
// ──────────────────────────────────────────────────────────────────────
let bHeartbeatTimer = null;
let activeSessionId = null;
let lastTtsKeyMintedAt = 0;
let isStoppingSession = false;
let sonioxConnectGeneration = 0;

function startBHeartbeat() {
    stopBHeartbeat();

    bHeartbeatTimer = setInterval(async () => {
        if (!currentIdToken || !activeSessionId || !isSessionRunning) return;

        const needTtsKey = Boolean(
            currentPipeline === 'v4-soniox' &&
            speechOn &&
            sonioxSpeechAllowed &&
            (Date.now() - lastTtsKeyMintedAt >= 30000)
        );

        try {
            const res = await fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${currentIdToken}`
                },
                body: JSON.stringify({
                    action: "heartbeat",
                    sessionId: activeSessionId,
                    pipeline: currentPipeline,
                    speechOn: speechOn,
                    needTtsKey: needTtsKey
                })
            });

            if (res.status === 403) {
                stopBHeartbeat();
                chrome.runtime.sendMessage({ action: 'usageLimitReached' });
                stopSession('quota_reached');
                return;
            }

            if (res.status === 401) {
                chrome.runtime.sendMessage({ action: 'requestImmediateTokenRefresh' }).catch(() => {});
                return;
            }

            if (res.ok) {
                const data = await res.json();
                if (data.sessionEnded) {
                    stopBHeartbeat();
                    stopSession('session_ended');
                    return;
                }
                if (data.ttsApiKey) {
                    sonioxTtsApiKey = data.ttsApiKey;
                    lastTtsKeyMintedAt = Date.now();
                }
                if (data.speechAllowed === false) {
                    if (speechOn || sonioxSpeechAllowed) {
                        handleDisallowSpeech(data.tierCategory || 'free');
                    }
                }
            }
        } catch (e) {
            // Network hiccup: next 15s tick will catch up within 25s clamp
        }
    }, 15 * 1000); // 15-second delta metering ticks
}

function stopBHeartbeat() {
    if (bHeartbeatTimer) {
        clearInterval(bHeartbeatTimer);
        bHeartbeatTimer = null;
    }
}

async function sendSessionStopFlush(sessionIdToStop, idTokenToUse, reason = 'user_stop') {
    if (!sessionIdToStop || !idTokenToUse) return;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 1500);
    try {
        await fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
            method: "POST",
            keepalive: true,
            signal: controller.signal,
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${idTokenToUse}`
            },
            body: JSON.stringify({
                action: "stop",
                sessionId: sessionIdToStop,
                reason: reason
            })
        });
    } catch (e) {
        // Non-fatal: background.js has backup stop flush
    } finally {
        clearTimeout(timeoutId);
    }
}

// --- EXPLICIT HANGUP (Prevents Ghost Sessions) ---
async function hangupOpenAiCall(callIdToHangup) {
    if (!callIdToHangup || !currentIdToken) return;
    
    try {
        const res = await fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/hangup-call", {
            method: "POST",
            headers: { 
                "Content-Type": "application/json",
                "Authorization": `Bearer ${currentIdToken}`
            },
            body: JSON.stringify({ callId: callIdToHangup })
        });
        // 500 is normal if the call was already closed by WebRTC pc.close()
        if (!res.ok && res.status !== 500) {
            // console.warn("Hangup request returned status:", res.status);
        }
    } catch (e) {
        // Non-fatal: call already torn down locally
    }
}

// Forward-looking Smart Splitter (Splits on 1 sentence or 16 words for instant Qwen subtitles!)
function countAndSplitSentences(text, maxSentences = 1, maxWords = 16) {
    const boundaryRegex = /([.!?。！？,:;\-—]+)(?:[\s\n]+|$)/g;
    let match;
    let sentenceCount = 0;

    while ((match = boundaryRegex.exec(text)) !== null) {
        const boundaryStr = match[1];
        const isSentenceEnder = /[.!?。！？]/.test(boundaryStr);
        const splitIndex = boundaryRegex.lastIndex;
        
        if (isSentenceEnder) {
            sentenceCount++;
        }

        const textUpToHere = text.substring(0, splitIndex);
        const wordCount = textUpToHere.trim().split(/\s+/).filter(Boolean).length;

        const remainder = text.substring(splitIndex);
        if (remainder.trim().length > 0) {
            if (sentenceCount >= maxSentences || wordCount >= maxWords) {
                return { 
                    blockComplete: true, 
                    completeBlock: textUpToHere.trim(), 
                    remainder: remainder.trimStart() 
                };
            }
        }
    }
    
    return { blockComplete: false };
}

// ──────────────────────────────────────────────────────────────────────
//  UNIFIED SUBTITLE OVERLAY CONTROLLER (STRICT READING WINDOW ENFORCED)
//  • Guaranteed Reading Window: Never dismissed before readingUntil (>= 1.6s)
//  • Diarization Protection: Speaker changes never blank the screen to empty!
//  • 3000ms Lingering Window: Stays on screen during pauses
// ──────────────────────────────────────────────────────────────────────
const UnifiedOverlayManager = {
    displayedText: "",
    displayedSpeaker: null,
    readingUntil: 0,
    lingerUntil: 0,
    queue: [],
    timer: null,
    sttAccumulator: "",

    LINGER_MS: 5000,
    MIN_WORDS: 10,
    MAX_WORDS: 24,
    MIN_CJK: 25,
    MAX_CJK: 45,
    SENTENCE_ENDERS: /[.!?。！？।॥؟։።](?!\d)\s*$/u,

    reset: function() {
        this.displayedText = "";
        this.displayedSpeaker = null;
        this.readingUntil = 0;
        this.lingerUntil = 0;
        this.queue = [];
        this.sttAccumulator = "";
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        sendCaptionToUI("", true);
        hideCaptionsUI();
    },

    countWords: function(text) {
        if (!text) return 0;
        const isCjk = /[\u3040-\u30FF\u4E00-\u9FFF\u3400-\u4DBF\uAC00-\uD7AF]/u.test(text);
        if (isCjk) return text.length;
        return text.trim().split(/\s+/).filter(Boolean).length;
    },

    isShort: function(text) {
        if (!text) return true;
        const isCjk = /[\u3040-\u30FF\u4E00-\u9FFF\u3400-\u4DBF\uAC00-\uD7AF]/u.test(text);
        return isCjk ? text.length < this.MIN_CJK : this.countWords(text) < this.MIN_WORDS;
    },

    wouldExceedCeiling: function(existingText, newText) {
        const combined = existingText + " " + newText;
        const isCjk = /[\u3040-\u30FF\u4E00-\u9FFF\u3400-\u4DBF\uAC00-\uD7AF]/u.test(combined);
        return isCjk ? combined.length > this.MAX_CJK : this.countWords(combined) > this.MAX_WORDS;
    },

    calculateReadingTimeMs: function(text, queueLen = 0) {
        const chars = (text || "").trim().length;
        const pace = queueLen >= 2 ? 26 : 36;
        const minMs = queueLen >= 2 ? 1200 : 1600;
        return Math.max(minMs, Math.min(4800, Math.round(chars * pace)));
    },

    // Displays or appends text onto the video screen overlay
    postSegment: function(newSegmentText, speaker = null) {
        const clean = (newSegmentText || "").trim();
        if (!clean) return;

        const now = Date.now();

        // Check language script and word count
        const isCjk = /[\u3040-\u30FF\u4E00-\u9FFF\u3400-\u4DBF\uAC00-\uD7AF]/u.test(clean) || 
                      (toLanguage && (toLanguage === 'ja' || toLanguage === 'zh' || toLanguage === 'ko'));
        const words = clean.split(/\s+/).filter(Boolean);
        const isSingleWord = !isCjk && words.length === 1;

        const isSameSpeaker = (speaker === null || this.displayedSpeaker === null || speaker === this.displayedSpeaker);
        const isSubtitleCurrentlyDisplayed = this.displayedText.trim().length > 0;

        // ──────────────────────────────────────────────────────────
        // 1. MANDATORY 1-WORD APPEND RULE ("NO MATTER WHAT"):
        // If same speaker and incoming text is only ONE word (non-CJK),
        // append directly to the currently visible subtitle on screen!
        // ──────────────────────────────────────────────────────────
        if (isSingleWord && isSameSpeaker && isSubtitleCurrentlyDisplayed) {
            if (speaker !== null) this.displayedSpeaker = speaker;
            const sep = (!this.displayedText.endsWith(" ") && !clean.startsWith(" ")) ? " " : "";
            this.displayedText += sep + clean;
            this.showText(this.displayedText);
            return;
        }

        // ──────────────────────────────────────────────────────────
        // 2. SPEAKER CHANGE (DIARIZATION): Clean slate immediately!
        // ──────────────────────────────────────────────────────────
        if (speaker !== null && this.displayedSpeaker !== null && speaker !== this.displayedSpeaker) {
            this.queue = []; // Clear pending queue for previous speaker
            this.displayedText = clean;
            this.displayedSpeaker = speaker;
            this.showText(clean);
            return;
        }

        if (speaker !== null) {
            this.displayedSpeaker = speaker;
        }

        // ──────────────────────────────────────────────────────────
        // 3. SHORT SENTENCE ACCUMULATION (< 10 words):
        // If current on-screen text is short and adding new text won't exceed 18 words, APPEND!
        // ──────────────────────────────────────────────────────────
        const isCurrentlyActive = this.displayedText.length > 0 && (now < this.lingerUntil || isQwenAudioPlaying);

        if (isCurrentlyActive && this.isShort(this.displayedText) && !this.wouldExceedCeiling(this.displayedText, clean)) {
            const sep = (!this.displayedText.endsWith(" ") && !clean.startsWith(" ")) ? " " : "";
            this.displayedText += sep + clean;
            this.showText(this.displayedText);
            return;
        }

        // ──────────────────────────────────────────────────────────
        // 4. FULL SENTENCE / OVER 10 WORDS (CLEAN SLATE):
        // If user is still reading previous text, queue it!
        // ──────────────────────────────────────────────────────────
        if (now < this.readingUntil && !(speechOn && isQwenAudioPlaying)) {
            this.queue.push({ text: clean, speaker: speaker });
            if (!this.timer) {
                this.timer = setTimeout(() => this.checkState(), Math.max(50, this.readingUntil - now));
            }
            return;
        }

        // 5. Clean Slate: Display the new sentence
        this.displayedText = clean;
        this.showText(clean);
    },

    showText: function(text) {
        const now = Date.now();
        const duration = this.calculateReadingTimeMs(text, this.queue.length);

        this.readingUntil = now + duration;                    // Phase 1: Guaranteed reading window
        this.lingerUntil = this.readingUntil + this.LINGER_MS; // Phase 2: Maximum 3s linger window

        showCaptionsUI();
        sendCaptionToUI(text, true);

        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => this.checkState(), duration);
    },

    checkState: function() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }

        const now = Date.now();

        // In Voice Mode, while an audio segment is actively playing, keep text on screen
        if (speechOn && isQwenAudioPlaying) return;

        // Guaranteed reading window still active: STRICTLY WAIT!
        if (now < this.readingUntil) {
            this.timer = setTimeout(() => this.checkState(), this.readingUntil - now);
            return;
        }

        // Dequeue next segment: Reading window finished, show next waiting sentence!
        if (this.queue.length > 0) {
            const next = this.queue.shift();
            this.displayedText = next.text;
            this.displayedSpeaker = next.speaker;
            this.showText(next.text);
            return;
        }

        // Lingering window active: keep text visible until linger expires
        if (now < this.lingerUntil) {
            this.timer = setTimeout(() => this.checkState(), this.lingerUntil - now);
            return;
        }

        // Expired on idle: cleanly hide
        sendCaptionToUI("", true);
        hideCaptionsUI();
        this.displayedText = "";
        this.displayedSpeaker = null;
    },

    onAudioEnded: function() {
        this.lingerUntil = Date.now() + this.LINGER_MS;
        if (!this.timer) {
            this.timer = setTimeout(() => this.checkState(), this.LINGER_MS);
        }
    },

    // ──────────────────────────────────────────────────────────
    // CRITICAL FIX: Speaker change in live STT stream NEVER wipes the screen!
    // It smoothly updates the speaker tracking without blanking out text mid-reading!
    // ──────────────────────────────────────────────────────────
    onSpeakerChange: function(newSpeaker) {
        if (newSpeaker !== null && newSpeaker !== this.displayedSpeaker) {
            this.displayedSpeaker = newSpeaker;
            // Notice: We do NOT call sendCaptionToUI("", true) or hideCaptionsUI() here!
            // The viewer will finish reading the current sentence undisturbed!
        }
    },

    // Subtitles-Only Mode: feeds tokens from Soniox STT
    feedSttToken: function(rawTokenText, speaker) {
        if (!rawTokenText) return;

        this.sttAccumulator += rawTokenText;
        const trimmed = this.sttAccumulator.trim();
        if (!trimmed) return;

        const endsWithPunct = this.SENTENCE_ENDERS.test(this.sttAccumulator);
        const isTrailingDigit = /\d[,.]\s*$/u.test(this.sttAccumulator);
        const isLong = this.countWords(trimmed) >= this.MAX_WORDS;

        if ((endsWithPunct && !isTrailingDigit) || isLong) {
            const completed = trimmed;
            this.sttAccumulator = "";
            this.postSegment(completed, speaker);
        }
    },

    flushSttBuffer: function(speaker) {
        if (this.sttAccumulator.trim()) {
            const completed = this.sttAccumulator.trim();
            this.sttAccumulator = "";
            this.postSegment(completed, speaker);
        }
    }
};

function processV2Subtitles() {
    let splitResult = countAndSplitSentences(v2CurrentSubtitle, 1, 16);
    
    while (splitResult.blockComplete) {
        chrome.runtime.sendMessage({
            action: 'forwardV2HistorySubtitle',
            translation: splitResult.completeBlock,
            transcript: v2CurrentInput,
            blockId: unifiedBlockId,
            sessionId: unifiedSessionId
        }).catch(e => {});
        
        unifiedBlockId++;
        v2CurrentSubtitle = splitResult.remainder;
        v2CurrentInput = ""; 
        
        splitResult = countAndSplitSentences(v2CurrentSubtitle, 1, 16);
    }
    
    if (v2CurrentSubtitle.trim().length > 0) {
        captionManager.stop();
        showCaptionsUI();
        sendCaptionToUI(v2CurrentSubtitle, true);
        
        // FIXED: Use unifiedBlockId and unifiedSessionId instead of undefined v2 variables!
        chrome.runtime.sendMessage({
            action: 'forwardV2HistorySubtitle',
            translation: v2CurrentSubtitle,
            transcript: v2CurrentInput,
            blockId: unifiedBlockId,
            sessionId: unifiedSessionId
        }).catch(e => {});
    }
    
    if (v2DebounceTimer) clearTimeout(v2DebounceTimer);
    v2DebounceTimer = setTimeout(handleV2SubtitlesDone, 2000);
}

function handleV2SubtitlesDone() {
    if (v2CurrentSubtitle.trim()) {
        captionManager.scheduleHide(2500);
    }
    unifiedBlockId++; // Start on a fresh line next time they speak!
    v2CurrentSubtitle = "";
    v2CurrentInput = "";
    v2DebounceTimer = null;
}

// ──────────────────────────────────────────────────────────────────────
//  ADVANCED DYNAMIC AUDIO MONITOR (For Robust Transcription)
// ──────────────────────────────────────────────────────────────────────
const UPDATE_FACTOR = 0.8;
class AudioMonitor {
    constructor(stream, onUpdate) {
        this.audioContext = new AudioContext();
        this.analyser = this.audioContext.createAnalyser();
        this.analyser.fftSize = 256;
        this.dataArray = new Uint8Array(this.analyser.frequencyBinCount);
        this.source = this.audioContext.createMediaStreamSource(stream);
        this.source.connect(this.analyser);
        this.onUpdate = onUpdate;

        // State and configuration properties
        this.isSilent = false;
        this.isSleeping = false; // NEW for V2 translation logic
        this.silenceStartTime = 0;
        this.pauseWindow = [];
        this.SILENCE_THRESHOLD = 3;
        this.SENSITIVITY_MIN_PAUSE_MS = 25;
        this.MAX_PAUSE_MS = 1500;
        this.PAUSE_WINDOW_SIZE = 30;
        this.PERCENTILE = 0.80;
        this.MIN_SAMPLES_FOR_ANALYSIS = 10;
        this.UPDATE_FACTOR = UPDATE_FACTOR;

        this.monitorInterval = null;
    }

    /**
     * Starts the audio monitoring loop using setInterval.
     * @param {number} intervalMs - The interval in milliseconds for the monitor loop. Defaults to 30ms.
     */
    start(intervalMs = 30) {
        if (this.monitorInterval) return; // Already started
        // Use setInterval for the loop, suitable for offscreen contexts
        this.monitorInterval = setInterval(this.monitor, intervalMs);
    }

    monitor = () => {
        this.analyser.getByteTimeDomainData(this.dataArray);
        let sumSquares = 0.0;
        for (const amplitude of this.dataArray) {
            const val = (amplitude / 128.0) - 1.0;
            sumSquares += val * val;
        }
        const rms = Math.sqrt(sumSquares / this.dataArray.length) * 100;

        if (rms < this.SILENCE_THRESHOLD) {
            if (!this.isSilent) {
                this.isSilent = true;
                this.silenceStartTime = Date.now();
            } else if (currentPipeline === 'v2-translation' && !this.isSleeping) {
                // If it has been absolutely silent for 15 seconds, go to sleep!
                if (Date.now() - this.silenceStartTime > 15000) {
                    this.isSleeping = true;
                    // console.log("Smart Sleep Activated: Hanging up to save money.");
                    
                    // Kill the WebRTC connection instantly
                    if (activeCallId) {
                        hangupOpenAiCall(activeCallId);
                        activeCallId = null;
                    }
                    if (pc) { pc.close(); pc = null; }
                }
            }
        } else {
            if (this.isSilent) {
                this.isSilent = false;

                // If we were sleeping, wake up and instantly reconnect!
                if (this.isSleeping) {
                    this.isSleeping = false;
                    // console.log("Audio Detected: Waking up from Smart Sleep.");
                    initiateKeyRefresh(0, true);
                }

                const pauseDuration = Date.now() - this.silenceStartTime;
                if (pauseDuration > this.SENSITIVITY_MIN_PAUSE_MS && pauseDuration < this.MAX_PAUSE_MS) {
                    this.addPauseToWindow(pauseDuration);
                }
            }
        }
    }

    addPauseToWindow(duration) {
        this.pauseWindow.push(duration);
        if (this.pauseWindow.length > this.PAUSE_WINDOW_SIZE) {
            this.pauseWindow.shift();
        }
        this.analyzePauses();
    }

    analyzePauses() {
        if (this.pauseWindow.length < this.MIN_SAMPLES_FOR_ANALYSIS) return;

        const sortedPauses = [...this.pauseWindow].sort((a, b) => a - b);
        const percentileIndex = Math.floor(sortedPauses.length * this.PERCENTILE);
        const dynamicMinThreshold = sortedPauses[percentileIndex];
        const macroPauses = this.pauseWindow.filter(p => p > dynamicMinThreshold);

        if (macroPauses.length < 2) return;

        // Use MEDIAN for robustness
        const medianMacroPause = calculateMedian(macroPauses);
        const newThresholdForServer = medianMacroPause * this.UPDATE_FACTOR;
        this.onUpdate(newThresholdForServer);

        /**
         * This "Forced Commit" logic uses volume to determine forcing transcription.
         * 
         * Another possible logic that is currently commented out in the 
         * "input_audio_buffer.speech_started" and "input_audio_buffer.speech_stopped"
         * blocks further down in the code is using a timer where one
         * starts a timer at "input_audio_buffer.speech_started" event and
         * force commit if it takes more than 5000ms until we receive
         * "input_audio_buffer.speech_stopped".
         *      NOTE: That logic was not as reliable as this volume-measuring logic
         * to prevent too long waiting times, probably because .speech_started
         * potentially sometimes occur before the previous .speech_stopped happen
         * and causing the timer to rest, but I am not certain about this...
         */
        // Backup "Forced Commit" Logic
        if (lastSpeechStartedTime > 0 && Date.now() - lastSpeechStartedTime > FORCE_COMMIT_TIMER) {
            const latestPause = this.pauseWindow[this.pauseWindow.length - 1];
            if (latestPause > dynamicMinThreshold) {
                forceCommitAudio();
            }
        }
    }

    /**
     * Stops the audio monitoring loop and closes the audio context.
     */
    stop() {
        // --- Clear the interval ---
        if (this.monitorInterval) {
            clearInterval(this.monitorInterval);
            this.monitorInterval = null;
        }
        
        if (this.source) {
            this.source.disconnect();
        }
        if (this.audioContext && this.audioContext.state !== 'closed') {
            this.audioContext.close();
        }
    }
}

function calculateMedian(arr) { 
    if (arr.length === 0) return 0; 
    const sorted = [...arr].sort((a, b) => a - b); 
    const mid = Math.floor(sorted.length / 2); 
    return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2; 
}



// ──────────────────────────────────────────────────────────────────────
//  CENTRAL VOICE-MODE DISALLOW / LOCKOUT HANDLER (ALL PIPELINES)
// ──────────────────────────────────────────────────────────────────────
function handleDisallowSpeech(tierCategory = 'free') {
    // console.log(`%c[Voice Mode Lockout] speechAllowed: false (Tier Category: ${tierCategory}). Reverting to subtitles-only mode.`, "color: #f43f5e; font-weight: bold;");

    speechOn = false;
    sonioxSpeechAllowed = false;
    isSonioxTtsConnecting = false;

    // 1. Immediately restore original tab audio volume to 100%
    setAndResetVolume(1.0);

    // 2. Notify background & content scripts to disable UI buttons and display warning
    chrome.runtime.sendMessage({
        action: 'doNotAllowSpeech',
        freeTierUsageStop: true,
        tierCategory: tierCategory
    }).catch(e => {});

    // 3. Pipeline-specific teardown to seamlessly continue in subtitles mode
    if (currentPipeline === 'v4-soniox') {
        stopQwenAudio();
        endSonioxTtsStream();
        flushAllPendingTtsToSubtitles(); // Recovers any in-flight speech to subtitles
        if (sonioxTtsWs) {
            sonioxTtsWs.onclose = null;
            sonioxTtsWs.onerror = null;
            sonioxTtsWs.close();
            sonioxTtsWs = null;
        }
    } else if (currentPipeline === 'v3-qwen') {
        // Qwen without voice costs ~$2.50/hr for nothing; hot-swap to Soniox subtitles
        stopQwenAudio();
        stopQwenAudioIngestion();
        if (qwenWs) {
            try { qwenWs.send(JSON.stringify({ type: "session.finish" })); } catch (e) {}
            qwenWs.close();
            qwenWs = null;
        }
        chrome.runtime.sendMessage({ action: 'clearQwenAuthRule' }).catch(e => {});

        // console.log("%c[Cost Optimizer] Voice Disallowed -> Hot-swapping from Qwen to Soniox subtitles!", "color: #00e1ff; font-weight: bold;");
        fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${currentIdToken}` },
            body: JSON.stringify({
                action: "switch_pipeline",
                sessionId: activeSessionId,
                fromLanguage,
                toLanguage,
                pipeline: "v4-soniox",
                speechOn: false
            })
        }).then(res => res.json()).then(sonioxData => {
            if (sonioxData.ok === false && sonioxData.limitReached) {
                chrome.runtime.sendMessage({ action: 'usageLimitReached' });
                stopSession('quota_reached');
                return;
            }
            currentPipeline = 'v4-soniox';
            startSonioxSession(sonioxData, false); // reuse existing STT/session without resetting
        }).catch(e => { 
            // console.error("Hot-swap to Soniox failed:", e);
        });
    } else if (currentPipeline === 'legacy') {
        while (audioQueue.length > 0) {
            const item = audioQueue.shift();
            pushToSubtitleUI(item.text, item.transcript);
        }
        if (ttsAudioElement) {
            try {
                ttsAudioElement.pause();
                ttsAudioElement.removeAttribute('src');
                ttsAudioElement.load();
            } catch (e) {}
        }
    }
}



// ──────────────────────────────────────────────────────────────────────
//  LEGACY STATE RESET (PREVENTS DEADLOCKS ON MID-TRANSLATION SWITCH)
// ──────────────────────────────────────────────────────────────────────
function resetLegacyState() {
    isPlaying = false;
    audioQueue = [];
    pendingTtsBuffer.clear();
    currentTtsId = 0;
    expectedTtsId = 0;
    if (ttsOrderingTimeout) {
        clearTimeout(ttsOrderingTimeout);
        ttsOrderingTimeout = null;
    }

    pendingTranslationsBuffer.clear();
    currentTranslationId = 0;
    expectedTranslationId = 0;
    if (translationOrderingTimeout) {
        clearTimeout(translationOrderingTimeout);
        translationOrderingTimeout = null;
    }

    ttsTranscriptQueue = [];
    subtitleTranscriptQueue = [];
    isProcessingTtsTranscript = false;
    isProcessingSubtitleTranscript = false;
    pendingTranscriptFragment = {};
    pendingSentenceFragment = '';
    ttsSentenceBuffer = [];
    ttsPendingOriginalTranscript = '';
    ttsIdToTranscriptMap.clear();
    normalSubtitleOnlyQueue = [];
    isPlayingSubtitles = false;
}


async function processSubtitleOnlyQueue() {
    if (isPlayingSubtitles || normalSubtitleOnlyQueue.length === 0) return;

    isPlayingSubtitles = true;

    const nextItem = normalSubtitleOnlyQueue.shift();
    if (!nextItem) {
        isPlayingSubtitles = false;
        return;
    }

    captionManager.stop();

    try {
        captionManager.start(nextItem.translation, nextItem.duration);
        setTimeout(() => {
            isPlayingSubtitles = false;
            captionManager.scheduleHide(3000);
            processSubtitleOnlyQueue();
        }, nextItem.duration * 1000);
    } catch (error) {
        // console.error("Error processing subtitle data:", error);
        isPlayingSubtitles = false;
        processSubtitleOnlyQueue();
    }
}

// ──────────────────────────────────────────────────────────────────────
//  SERVER INTERACTION (Client -> Server) & ROBUST LOGIC HELPERS
// ──────────────────────────────────────────────────────────────────────
let lastVadUpdateTime = 0;
const VAD_UPDATE_THROTTLE_MS = 5 * 1000;

let lastCommitTime = 0;
function forceCommitAudio() {
    if (Date.now() - lastCommitTime < 5000) return;
    lastCommitTime = Date.now();
    
    // Send the commit command DIRECTLY to OpenAI
    if (openAiDc && openAiDc.readyState === 'open') {
        openAiDc.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
    }
}



// --------- HELPERS -----------
function isLogographic(str) {
    // Regex for CJK (Chinese/Japanese/Korean) ranges
    const logographicRegex = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/;
    return logographicRegex.test(str);
}

function splitIntoSentences(text, sentenceEnders) {
    // console.log(`[Server] splitIntoSentences - Input text: "${text}", Sentence enders: ${sentenceEnders}`);
    if (!text) return [];
    // Use the raw pattern directly, no .source
    const regex = new RegExp(`[^${sentenceEnders.source.replace(/[\\^$*+?.()|[\]{}]/g, '\\$&')}]+${sentenceEnders.source}+|[^${sentenceEnders.source.replace(/[\\^$*+?.()|[\]{}]/g, '\\$&')}]+$`, 'g');
    const sentences = (text.match(regex) || []).map(s => s.trim()).filter(Boolean);
    // console.log(`[Server] splitIntoSentences - Output sentences:`, sentences);
    return sentences;
}
function determineSentenceEnders(translation) {
    const hasCJK = /[\u4E00-\u9FFF\u3000-\u303F]/.test(translation.trim());
    const hasSpaces = /\s/.test(translation.trim());
    
    let sentenceEnders;
    let isSpaceSeparated;

    if (hasCJK) {
        // console.log(`[Server] Detected CJK characters, using Japanese sentence enders`);
        isSpaceSeparated = false;
        sentenceEnders = /[。！？]/;
    } else if (hasSpaces) {
        // console.log(`[Server] Detected spaces, using English sentence enders`);
        isSpaceSeparated = true;
        sentenceEnders = /[.!?]/;
    } else {
        // console.log(`[Server] Defaulting to English sentence enders`);
        isSpaceSeparated = true;
        sentenceEnders = /[.!?]/;
    }

    return { sentenceEnders, isSpaceSeparated };
}
// -----------------------------





// Caption Manager to handle synchronization and progressive display of audio and caption
function sendCaptionToUI(text, isV2 = false) {
    chrome.runtime.sendMessage({
        action: 'forwardCaption',
        text: text,
        isV2: isV2
    });
}
function showCaptionsUI() {
    chrome.runtime.sendMessage({ action: 'showCaptionsUI' });
}
function hideCaptionsUI() {
    chrome.runtime.sendMessage({ action: 'hideCaptionsUI' });
}
const captionManager = {
    displayTimer: null,
    hideTimer: null,
    wordIndex: 0,
    words: [],
    wordsPerChunk: 28, // Display max 28 words at a time

    /**
     * Starts the progressive display of a long text.
     * @param {string} fullText The entire caption text for the audio clip.
     * @param {number} audioDuration The duration of the audio clip in seconds.
     */
    start: function(fullText, audioDuration) {
        this.stop(); // Stop any previous caption display immediately.
        showCaptionsUI();
        this.words = fullText.trim().split(/\s+/);
        this.wordIndex = 0;
        if (this.words.length === 0) return;

        // Calculate how long each word should be displayed on average.
        // Add a small buffer to prevent captions from running ahead of the audio.
        const durationPerWord = (audioDuration / this.words.length) * 1000; // in ms

        const displayNextChunk = () => {
            if (this.wordIndex >= this.words.length) return; // We've displayed all words.
            const endIndex = Math.min(this.wordIndex + this.wordsPerChunk, this.words.length);
            const chunkText = this.words.slice(this.wordIndex, endIndex).join(' ');
            const chunkWordCount = endIndex - this.wordIndex;

            // Update the caption UI with the current chunk.
            sendCaptionToUI(chunkText, false); // Legacy is explicitly false
            this.wordIndex = endIndex;

            // Schedule the next chunk to be displayed.
            const delay = chunkWordCount * durationPerWord;
            this.displayTimer = setTimeout(displayNextChunk, delay);
        };
        displayNextChunk(); // Start the process.
    },

    /**
     * Stops any active caption timers and clears the caption display.
     */
    stop: function() {
        if (this.displayTimer) {
            clearTimeout(this.displayTimer);
            this.displayTimer = null;
        }
        if (this.hideTimer) {
            clearTimeout(this.hideTimer);
            this.hideTimer = null;
        }
    },

    /**
     * Schedules the caption UI to be cleared and hidden after a delay.
     * @param {number} delay The delay in milliseconds.
     */
    scheduleHide: function(delay) {
        this.stop(); // Stop any progressive display first.
        this.hideTimer = setTimeout(() => {
            sendCaptionToUI('', false); // Clear the text from the UI
            hideCaptionsUI();    // Send command to hide the container
        }, delay);
    }
};

function pushToSubtitleUI(translation, transcript) {
    if (!translation || !translation.trim()) return;

    // 1. Send instantly to History UI
    chrome.runtime.sendMessage({
        action: 'forwardHistorySubtitles',
        translation: translation,
        transcript: transcript || ""
    });

    // 2. Send instantly to Normal Subtitles Overlay (Estimate 1 sec per 15 chars)
    const estimatedDuration = Math.max(2, translation.length / 15);
    normalSubtitleOnlyQueue.push({
        translation: translation,
        duration: estimatedDuration
    });
    processSubtitleOnlyQueue();
}


// --- The Keep-Alive Mechanism ---
function startKeepAlive() {
    // This is the core of the unkillable session.
    if (keepAliveInterval) clearInterval(keepAliveInterval);
    // Starting keep-alive heartbeat.
    keepAliveInterval = setInterval(() => {
        // By sending a message to the background script, we prove that both
        // this offscreen document and the background script are active.
        chrome.runtime.sendMessage({ action: 'keep-alive' });
    }, 20 * 1000); // 20 seconds is a safe interval
}

function stopKeepAlive() {
    if (keepAliveInterval) {
        // Stopping keep-alive heartbeat.
        clearInterval(keepAliveInterval);
        keepAliveInterval = null;
    }
}



// A function to wrap the message passing in a Promise
function getSettingsFromContentScript() {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            reject(new Error("Timeout: Did not receive settings from content script within 2 seconds."));
        }, 2000);

        // One-time listener for the response
        const listener = (msg) => {
            if (msg.action === 'initialSettingsResponse') { // Received initial settings
                clearTimeout(timeout);
                chrome.runtime.onMessage.removeListener(listener); // Clean up the listener
                resolve({ from: msg.from, to: msg.to, translationVoice: msg.translationVoice, speechOn: msg.speechOn, speechSpeed: msg.speechSpeed });
            }
        };
        chrome.runtime.onMessage.addListener(listener);
        // Requesting initial settings from content script...
        chrome.runtime.sendMessage({ action: 'getInitialSettings' });
    });
}

// This function asks the background script for the initial volume value from storage
async function getInitialVolumeFromBackground() {
    try {
        const response = await chrome.runtime.sendMessage({ action: 'getInitialVolume' });
        if (response && typeof response.volume === 'number') { // Validate the response.
            // Received initial volume from background
            return response.volume;
        }
        return 0.125; // If the response is invalid, use the default
    } catch (error) {
        return 0.125; // Fallback to a safe default value.
    }
}

function setAndResetVolume(volume) {
    if (volume === 'reset') {
        if (sourceGainNode) {
            sourceGainNode.gain.value = setVolume;
        }
        return;
    }
    if (sourceGainNode) {
        sourceGainNode.gain.value = volume;
    }
}


// The function that processes our audioQueue using the Web Audio API Bridge
async function processAudioQueue() {
    if (isPlaying || audioQueue.length === 0) {
        return;
    }

    // CRITICAL: Check if the context is suspended and wake it up.
    if (audioContext && audioContext.state === 'suspended') {
        await audioContext.resume();
    }

    isPlaying = true;

    const nextItem = audioQueue.shift(); 
    if (!nextItem) { 
        isPlaying = false;
        return;
    }

    captionManager.stop();

    try {
        // Failsafe: If Lambda errored and sent an empty buffer, skip to UI immediately
        if (!nextItem.audioData || nextItem.audioData.byteLength === 0) {
            throw new Error("Empty audio buffer received");
        }

        // 1. Create a local Blob URL from the raw ArrayBuffer
        const blob = new Blob([nextItem.audioData], { type: 'audio/wav' });
        const url = URL.createObjectURL(blob);

        // 2. Assign to our global HTML Audio element (which is bridged to AudioContext!)
        ttsAudioElement.src = url;
        ttsAudioElement.playbackRate = speedFactor;
        ttsAudioElement.preservesPitch = true;

        // 3. ROBUST FAILSAFE PROMISE: Wait for metadata, catch errors, and prevent infinite hang
        await new Promise((resolve, reject) => {
            let isSettled = false;
            const handleSuccess = () => {
                if (isSettled) return;
                isSettled = true;
                cleanup();
                resolve();
            };
            const handleError = () => {
                if (isSettled) return;
                isSettled = true;
                cleanup();
                reject(new Error("Audio load failed (corrupt or invalid wav)"));
            };
            const cleanup = () => {
                ttsAudioElement.removeEventListener('loadedmetadata', handleSuccess);
                ttsAudioElement.removeEventListener('error', handleError);
                clearTimeout(timeout);
            };
            ttsAudioElement.addEventListener('loadedmetadata', handleSuccess);
            ttsAudioElement.addEventListener('error', handleError);
            // Absolute 5-second timeout failsafe
            const timeout = setTimeout(handleError, 5000);
        });

        // 4. Calculate exact duration
        const stretchedDuration = ttsAudioElement.duration / speedFactor;

        // PERFECT SYNCHRONIZATION: UI updates NOW!
        captionManager.start(nextItem.text, stretchedDuration); 
        chrome.runtime.sendMessage({
            action: 'forwardHistorySubtitles',
            translation: nextItem.text,
            transcript: nextItem.transcript || ""
        });

        // 5. Fallback timer if "onended" mysteriously fails to fire mid-playback
        const onEndedFailsafe = setTimeout(() => {
            if (isPlaying && ttsAudioElement) {
                ttsAudioElement.onended && ttsAudioElement.onended();
            }
        }, (stretchedDuration * 1000) + 3000);

        // 6. Play the audio and clean up when done
        ttsAudioElement.onended = () => {
            clearTimeout(onEndedFailsafe);
            URL.revokeObjectURL(url); // Free memory!
            isPlaying = false;
            captionManager.scheduleHide(3000);
            
            if (awsWs && awsWs.readyState === WebSocket.OPEN) {
                awsWs.send(JSON.stringify({ action: 'audio-played', messageId: nextItem.messageId }));
            }
            processAudioQueue();
        };

        // This natively preserves pitch while playing through audioContext.destination!
        await ttsAudioElement.play(); 
        
    } catch (error) {
        // console.error("Error decoding or playing audio data:", error);  
        
        // GRACEFUL FAILSAFE: Audio failed, but we still have the text! Dump it to the UI immediately.
        if (nextItem.text && nextItem.text.trim()) {
            pushToSubtitleUI(nextItem.text, nextItem.transcript);
        }

        // Reset state and instantly try the next item
        isPlaying = false;
        processAudioQueue();
    }
}


// ──────────────────────────────────────────────────────────────────────
//  QWEN AUDIO CONVERSION & INGESTION HELPERS
// ──────────────────────────────────────────────────────────────────────

// Convert ArrayBuffer to Base64
function arrayBufferToBase64(buffer) {
    let binary = '';
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

// Linear Resampler: converts Float32 audio from browser sample rate to 16,000 Hz
function resampleTo16k(inputData, fromSampleRate) {
    if (fromSampleRate === QWEN_SAMPLE_RATE) return inputData;
    const ratio = fromSampleRate / QWEN_SAMPLE_RATE;
    const newLength = Math.round(inputData.length / ratio);
    const result = new Float32Array(newLength);
    for (let i = 0; i < newLength; i++) {
        const srcIndex = i * ratio;
        const index = Math.floor(srcIndex);
        const decimal = srcIndex - index;
        const p0 = inputData[index] || 0;
        const p1 = inputData[index + 1] || p0;
        result[i] = p0 + decimal * (p1 - p0);
    }
    return result;
}

// Converts Float32 [-1.0, 1.0] to 16-bit signed PCM
function floatToInt16(floatSamples) {
    const int16 = new Int16Array(floatSamples.length);
    for (let i = 0; i < floatSamples.length; i++) {
        const s = Math.max(-1, Math.min(1, floatSamples[i]));
        int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    return int16;
}

// ──────────────────────────────────────────────────────────────────────
//  QWEN 24kHz PCM AUDIO PLAYBACK ENGINE
// ──────────────────────────────────────────────────────────────────────

// Decodes Base64 16-bit signed PCM (little-endian) into Float32 [-1.0, 1.0]
function base64ToFloat32Pcm(base64Str) {
    const binary = atob(base64Str);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    const int16 = new Int16Array(bytes.buffer);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) {
        float32[i] = int16[i] / (int16[i] < 0 ? 32768 : 32767);
    }
    return float32;
}

// ──────────────────────────────────────────────────────────────────────
//  SONIOX WAV BUILDER (WINDOWED-ENERGY SILENCE TRIMMER)
// ──────────────────────────────────────────────────────────────────────
// Trims vocoder dead air using 10ms energy windows while protecting soft consonants ('d', 't', 's')
function createWavFromPcm(pcmDataArray, sampleRate = 24000) {
    let totalPcmBytes = 0;
    for (let i = 0; i < pcmDataArray.length; i++) {
        totalPcmBytes += pcmDataArray[i].byteLength;
    }

    if (totalPcmBytes % 2 !== 0) totalPcmBytes -= 1;
    if (totalPcmBytes < 2400) return null; // Ignore tiny fragments < 50ms

    const fullPcmBytes = new Uint8Array(totalPcmBytes);
    let offset = 0;
    for (let i = 0; i < pcmDataArray.length; i++) {
        fullPcmBytes.set(pcmDataArray[i], offset);
        offset += pcmDataArray[i].byteLength;
    }

    const samples = new Int16Array(fullPcmBytes.buffer, 0, totalPcmBytes / 2);

    // 10ms Windowed Energy Scanner (240 samples per 10ms at 24kHz)
    const WINDOW_SIZE = 240; 
    const ENERGY_THRESHOLD = 15;
    const numWindows = Math.floor(samples.length / WINDOW_SIZE);

    if (numWindows < 3) return null;

    // Scan forward window-by-window for first active speech (leading silence)
    let firstWindow = 0;
    for (let w = 0; w < numWindows; w++) {
        let sum = 0;
        const wOffset = w * WINDOW_SIZE;
        for (let i = 0; i < WINDOW_SIZE; i++) {
            sum += Math.abs(samples[wOffset + i]);
        }
        if (sum / WINDOW_SIZE >= ENERGY_THRESHOLD) {
            firstWindow = w;
            break;
        }
    }

    // Scan backward window-by-window for last active speech (trailing silence)
    let lastWindow = numWindows - 1;
    for (let w = numWindows - 1; w >= 0; w--) {
        let sum = 0;
        const wOffset = w * WINDOW_SIZE;
        for (let i = 0; i < WINDOW_SIZE; i++) {
            sum += Math.abs(samples[wOffset + i]);
        }
        if (sum / WINDOW_SIZE >= ENERGY_THRESHOLD) {
            lastWindow = w;
            break;
        }
    }

    if (firstWindow >= lastWindow) return null; // Pure silence buffer

    const LEADING_PAD = 840;  // 35ms
    const TRAILING_PAD = 2400; // 100ms

    // CRITICAL FIX: Use samples.length (NOT rawSamples.length!)
    const startSample = Math.max(0, firstWindow * WINDOW_SIZE - LEADING_PAD);
    const endSample = Math.min(samples.length, (lastWindow + 1) * WINDOW_SIZE + TRAILING_PAD);
    const trimmedSampleCount = endSample - startSample;

    if (trimmedSampleCount <= 0) return null;

    // Smooth 6ms (144-sample) micro-fade at cut boundaries to prevent clicks
    const FADE_SAMPLES = Math.min(144, Math.floor(trimmedSampleCount / 6));
    for (let i = 0; i < FADE_SAMPLES; i++) {
        const factor = i / FADE_SAMPLES;
        samples[startSample + i] = Math.round(samples[startSample + i] * factor);
        samples[endSample - 1 - i] = Math.round(samples[endSample - 1 - i] * factor);
    }

    const trimmedBytes = trimmedSampleCount * 2;
    const wavBuffer = new ArrayBuffer(44 + trimmedBytes);
    const view = new DataView(wavBuffer);

    // RIFF header
    view.setUint8(0, 0x52); view.setUint8(1, 0x49); view.setUint8(2, 0x46); view.setUint8(3, 0x46); // "RIFF"
    view.setUint32(4, 36 + trimmedBytes, true);
    view.setUint8(8, 0x57); view.setUint8(9, 0x41); view.setUint8(10, 0x56); view.setUint8(11, 0x45); // "WAVE"

    // fmt sub-chunk
    view.setUint8(12, 0x66); view.setUint8(13, 0x6D); view.setUint8(14, 0x74); view.setUint8(15, 0x20); // "fmt "
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);              // PCM
    view.setUint16(22, 1, true);              // Mono
    view.setUint32(24, sampleRate, true);     // 24000 Hz
    view.setUint32(28, sampleRate * 2, true); // ByteRate (48000)
    view.setUint16(32, 2, true);              // BlockAlign (2)
    view.setUint16(34, 16, true);             // 16-bit

    // data sub-chunk
    view.setUint8(36, 0x64); view.setUint8(37, 0x61); view.setUint8(38, 0x74); view.setUint8(39, 0x61); // "data"
    view.setUint32(40, trimmedBytes, true);

    const targetBytes = new Uint8Array(wavBuffer, 44);
    targetBytes.set(new Uint8Array(samples.buffer, samples.byteOffset + startSample * 2, trimmedBytes));

    return wavBuffer;
}

// ──────────────────────────────────────────────────────────────────────
//  ACOUSTIC TAIL DETECTOR (PREVENTS CUTTING ACTIVE SYLLABLES)
// ──────────────────────────────────────────────────────────────────────
function isQwenTailActiveSpeech() {
    if (qwenPcmChunks.length === 0 || qwenPcmTotalBytes < 960) return false;
    const lastChunk = qwenPcmChunks[qwenPcmChunks.length - 1];
    if (lastChunk.byteLength < 480) return false;
    
    // Check the last 10ms (240 samples) for active vocal cord energy
    const view = new DataView(lastChunk.buffer, lastChunk.byteOffset, lastChunk.byteLength);
    let sum = 0;
    const sampleCount = Math.min(240, Math.floor(lastChunk.byteLength / 2));
    const startByte = lastChunk.byteLength - (sampleCount * 2);
    for (let i = 0; i < sampleCount; i++) {
        sum += Math.abs(view.getInt16(startByte + (i * 2), true));
    }
    return (sum / sampleCount) >= 30; // True if actively phonating
}

let qwenSettleAttempts = 0;
function scheduleQwenSentenceCommit() {
    if (qwenAudioSettlingTimer) clearTimeout(qwenAudioSettlingTimer);
    qwenSettleAttempts = 0;

    function checkAndCommit() {
        // 1. Text-aware duration guard:
        // Prevents premature cuts on comma pauses (e.g. "Vincent, Peter,") before the rest of the sentence arrives
        const text = qwenPendingSentence.trim();
        const words = text ? text.split(/\s+/).filter(Boolean).length : 0;
        const minBytes = Math.max(4800, words * 7200); // ~150ms per word minimum at 24kHz PCM

        if (qwenPcmTotalBytes < minBytes && qwenSettleAttempts < 4) {
            qwenSettleAttempts++;
            qwenAudioSettlingTimer = setTimeout(checkAndCommit, 100);
            return;
        }

        // 2. If vocal cords are active mid-syllable at the boundary, grant up to 2 brief 80ms breaths
        if (isQwenTailActiveSpeech() && qwenSettleAttempts < 4) {
            qwenSettleAttempts++;
            qwenAudioSettlingTimer = setTimeout(checkAndCommit, 80);
            return;
        }

        qwenSettleAttempts = 0;
        commitQwenSentenceSegment();
    }

    qwenAudioSettlingTimer = setTimeout(checkAndCommit, QWEN_AUDIO_SETTLE_MS);
}

// ──────────────────────────────────────────────────────────────────────
//  DYNAMIC ACOUSTIC AUTO-CALIBRATING WAV TRIMMER
//  Calculates noise floor and speech thresholds per-segment in real time!
// ──────────────────────────────────────────────────────────────────────
function createQwenWavFromPcm(pcmDataArray, sampleRate = 24000, isFinal = false) {
    let totalPcmBytes = 0;
    for (let i = 0; i < pcmDataArray.length; i++) {
        totalPcmBytes += pcmDataArray[i].byteLength;
    }

    if (totalPcmBytes % 2 !== 0) totalPcmBytes -= 1;
    if (totalPcmBytes < 2400) return null; // Ignore tiny fragments < 50ms

    const fullPcmBytes = new Uint8Array(totalPcmBytes);
    let offset = 0;
    for (let i = 0; i < pcmDataArray.length; i++) {
        fullPcmBytes.set(pcmDataArray[i], offset);
        offset += pcmDataArray[i].byteLength;
    }

    const rawSamples = new Int16Array(fullPcmBytes.buffer, 0, totalPcmBytes / 2);
    const WINDOW_SIZE = 240; // 10ms windows at 24kHz
    const numWindows = Math.floor(rawSamples.length / WINDOW_SIZE);

    if (numWindows < 3) return null;

    // 1. Measure energy for every 10ms window across the entire clip
    const windowEnergies = new Float32Array(numWindows);
    for (let w = 0; w < numWindows; w++) {
        let sum = 0;
        const wOffset = w * WINDOW_SIZE;
        for (let i = 0; i < WINDOW_SIZE; i++) {
            sum += Math.abs(rawSamples[wOffset + i]);
        }
        windowEnergies[w] = sum / WINDOW_SIZE;
    }

    // 2. Statistical percentile profiling to find true noise floor vs speech
    const sorted = Float32Array.from(windowEnergies).sort();
    const minEnergy = Math.round(sorted[0]);
    const p10Energy = Math.round(sorted[Math.floor(numWindows * 0.10)]);
    const medianEnergy = Math.round(sorted[Math.floor(numWindows * 0.50)]);
    const p90Energy = Math.round(sorted[Math.floor(numWindows * 0.90)]);
    const peakEnergy = Math.round(sorted[numWindows - 1]);

    let dynamicThreshold = 25;
    if (p10Energy > 0) {
        dynamicThreshold = Math.max(18, Math.min(45, Math.round(p10Energy * 1.5 + 4)));
    }

    // 3. Scan outer boundaries using the segment's custom dynamic threshold
    let firstWindow = 0;
    for (let w = 0; w < numWindows; w++) {
        if (windowEnergies[w] >= dynamicThreshold) {
            firstWindow = w;
            break;
        }
    }

    let lastWindow = numWindows - 1;
    for (let w = numWindows - 1; w >= 0; w--) {
        if (windowEnergies[w] >= dynamicThreshold) {
            lastWindow = w;
            break;
        }
    }

    if (firstWindow >= lastWindow) {
        firstWindow = 0;
        lastWindow = numWindows - 1;
    }

    // ──────────────────────────────────────────────────────────
    // SMART INTER-WORD PAUSE SNAP:
    // If mid-word at the very end of the buffer and not the final turn,
    // snap backward to the silence valley between words and preserve remainder!
    // ──────────────────────────────────────────────────────────
    let remainderBytes = null;
    if (!isFinal && lastWindow >= numWindows - 3 && numWindows > 30) {
        const minSearchW = Math.max(firstWindow + 10, numWindows - 70); // Search back up to ~700ms
        for (let w = numWindows - 6; w >= minSearchW; w--) {
            if (windowEnergies[w] < dynamicThreshold && windowEnergies[w - 1] < dynamicThreshold) {
                lastWindow = w;
                const splitByte = (w + 1) * WINDOW_SIZE * 2;
                if (splitByte < fullPcmBytes.byteLength) {
                    remainderBytes = fullPcmBytes.slice(splitByte); // Pure Uint8Array binary slice
                }
                break;
            }
        }
    }

    // Leading pad: 40ms | Trailing pad: 120ms
    const startSample = Math.max(0, firstWindow * WINDOW_SIZE - 960);
    const endSample = Math.min(rawSamples.length, (lastWindow + 1) * WINDOW_SIZE + 2880);

    // 4. INTERNAL PAUSE COMPRESSION
    const activeSlice = rawSamples.subarray(startSample, endSample);
    const compressedList = [];
    const MAX_SILENCE_SAMPLES = 1920; // 80ms maximum internal pause

    let consecutiveSilence = 0;
    let i = 0;
    while (i < activeSlice.length) {
        let sum = 0;
        const winEnd = Math.min(activeSlice.length, i + WINDOW_SIZE);
        for (let j = i; j < winEnd; j++) sum += Math.abs(activeSlice[j]);
        const isSilent = (sum / (winEnd - i)) < dynamicThreshold;

        if (isSilent) {
            consecutiveSilence += (winEnd - i);
            if (consecutiveSilence <= MAX_SILENCE_SAMPLES) {
                compressedList.push(activeSlice.subarray(i, winEnd));
            }
        } else {
            consecutiveSilence = 0;
            compressedList.push(activeSlice.subarray(i, winEnd));
        }
        i = winEnd;
    }

    let finalSampleCount = 0;
    for (const chunk of compressedList) finalSampleCount += chunk.length;
    if (finalSampleCount <= 0) return null;

    const outSamples = new Int16Array(finalSampleCount);
    let outOffset = 0;
    for (const chunk of compressedList) {
        outSamples.set(chunk, outOffset);
        outOffset += chunk.length;
    }

    // Apply 3ms anti-click micro-fade
    const FADE = Math.min(72, Math.floor(outSamples.length / 4));
    for (let f = 0; f < FADE; f++) {
        const factor = f / FADE;
        outSamples[f] = Math.round(outSamples[f] * factor);
        outSamples[outSamples.length - 1 - f] = Math.round(outSamples[outSamples.length - 1 - f] * factor);
    }

    const trimmedBytes = finalSampleCount * 2;
    const wavBuffer = new ArrayBuffer(44 + trimmedBytes);
    const view = new DataView(wavBuffer);

    view.setUint8(0, 0x52); view.setUint8(1, 0x49); view.setUint8(2, 0x46); view.setUint8(3, 0x46);
    view.setUint32(4, 36 + trimmedBytes, true);
    view.setUint8(8, 0x57); view.setUint8(9, 0x41); view.setUint8(10, 0x56); view.setUint8(11, 0x45);

    view.setUint8(12, 0x66); view.setUint8(13, 0x6D); view.setUint8(14, 0x74); view.setUint8(15, 0x20);
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);

    view.setUint8(36, 0x64); view.setUint8(37, 0x61); view.setUint8(38, 0x74); view.setUint8(39, 0x61);
    view.setUint32(40, trimmedBytes, true);

    new Uint8Array(wavBuffer, 44).set(new Uint8Array(outSamples.buffer, outSamples.byteOffset, trimmedBytes));

    wavBuffer._rawSec = (rawSamples.length / sampleRate).toFixed(2);
    wavBuffer._finalSec = (finalSampleCount / sampleRate).toFixed(2);
    wavBuffer._trimmedMs = Math.round(((rawSamples.length - finalSampleCount) / sampleRate) * 1000);
    wavBuffer._p10 = p10Energy;
    wavBuffer._median = medianEnergy;
    wavBuffer._p90 = p90Energy;
    wavBuffer._peak = peakEnergy;
    wavBuffer._dynThresh = dynamicThreshold;

    return { wavBuffer, remainderBytes };
}

// Freshly initializes a single dedicated HTML5 Audio player attached to AudioContext
function initQwenAudio() {
    if (!audioContext) return;

    if (qwenAudioElement) {
        try {
            qwenAudioElement.pause();
            qwenAudioElement.removeAttribute('src');
            qwenAudioElement.load();
        } catch (e) {}
        qwenAudioElement = null;
    }
    if (qwenMediaSourceNode) {
        try { qwenMediaSourceNode.disconnect(); } catch (e) {}
        qwenMediaSourceNode = null;
    }
    if (qwenGainNode) {
        try { qwenGainNode.disconnect(); } catch (e) {}
        qwenGainNode = null;
    }

    isQwenAudioPlaying = false;

    qwenAudioElement = new Audio();
    qwenAudioElement.preservesPitch = true;
    qwenAudioElement.defaultPlaybackRate = speedFactor || 1.15;
    qwenAudioElement.playbackRate = speedFactor || 1.15;

    const isSoniox = currentPipeline === 'v4-soniox';
    qwenAudioElement.volume = isSoniox ? SONIOX_VOICE_GAIN : 1.0;

    qwenMediaSourceNode = audioContext.createMediaElementSource(qwenAudioElement);
    qwenGainNode = audioContext.createGain();
    qwenGainNode.gain.value = isSoniox ? 1.0 : QWEN_VOICE_GAIN;

    qwenMediaSourceNode.connect(qwenGainNode);
    qwenGainNode.connect(audioContext.destination);
    // console.log(`[Audio Init] Dedicated Player Connected | Gain: ${qwenGainNode.gain.value}x (${currentPipeline})`);
}

// Ingests incoming base64 PCM chunks from Qwen with a STRICT 3.8s ceiling
function handleIncomingQwenAudioDelta(base64Chunk) {
    if (!base64Chunk || !speechOn) return;

    const binaryString = atob(base64Chunk);
    const len = binaryString.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = binaryString.charCodeAt(i);
    }

    qwenPcmChunks.push(bytes);
    qwenPcmTotalBytes += len;

    // ──────────────────────────────────────────────────────────
    // RUNAWAY SAFETY VALVE (6.0 SECONDS / 288k BYTES):
    // Only triggers on breathless 6+ second sentences without periods.
    // Normal sentences (3.5s - 4.5s) are NEVER cut mid-word!
    // ──────────────────────────────────────────────────────────
    if (qwenPcmTotalBytes >= 288000 && (qwenPendingSentence || qwenTextBuffer.trim())) {
        commitQwenSentenceSegment();
    }
}

// ------------------------------------------------------------------
// ------------------------ IMPORTANT NOTE: -------------------------
// ------------------------------------------------------------------
// -                                                                -
// -    The saved commented-out version below has the lowest        -
// -    latency yet, but it cut audio short in trimming, hence we   -
// -    created the new code replacing it above that is much more   -
// -    accurate but introduces a slightly longer latency, so we    -
// -    save the below code temporarily if we need to look at it    -
// -    again.                                                      -
// -                                                                -
// ------------------------------------------------------------------

// // ──────────────────────────────────────────────────────────────────────
// //  ULTRA-FAST SILENCE-TRIMMED WAV ENGINE (THE 150ms SPLIT-PAUSE RULE)
// // ──────────────────────────────────────────────────────────────────────

// // Trims leading/trailing silence down to 75ms each (150ms total between segments)
// function createWavFromPcm(pcmDataArray, sampleRate = 24000) {
//     let totalPcmBytes = 0;
//     for (let i = 0; i < pcmDataArray.length; i++) {
//         totalPcmBytes += pcmDataArray[i].byteLength;
//     }

//     if (totalPcmBytes % 2 !== 0) totalPcmBytes -= 1;
//     if (totalPcmBytes <= 0) return null;

//     // 1. Flatten PCM chunks into an Int16Array for fast sample scanning
//     const fullPcmBytes = new Uint8Array(totalPcmBytes);
//     let offset = 0;
//     for (let i = 0; i < pcmDataArray.length; i++) {
//         fullPcmBytes.set(pcmDataArray[i], offset);
//         offset += pcmDataArray[i].byteLength;
//     }

//     const samples = new Int16Array(fullPcmBytes.buffer, 0, totalPcmBytes / 2);
//     const SILENCE_THRESHOLD = 350; // Noise floor gate (~-39 dB)

//     // 2. Scan forward for first active speech sample (leading silence)
//     let firstSoundIndex = -1;
//     for (let i = 0; i < samples.length; i++) {
//         if (Math.abs(samples[i]) >= SILENCE_THRESHOLD) {
//             firstSoundIndex = i;
//             break;
//         }
//     }

//     // If the entire buffer is silence, skip it entirely
//     if (firstSoundIndex === -1) return null;

//     // 3. Scan backward for last active speech sample (trailing silence)
//     let lastSoundIndex = -1;
//     for (let i = samples.length - 1; i >= 0; i--) {
//         if (Math.abs(samples[i]) >= SILENCE_THRESHOLD) {
//             lastSoundIndex = i;
//             break;
//         }
//     }

//     // 4. THE HALF-PAUSE RULE:
//     // Keep exactly 75ms (1800 samples at 24kHz) padding on each side.
//     // When Segment A and Segment B play consecutively: 75ms + 75ms = 150ms total natural pause!
//     const PAD_SAMPLES = 1800; // 75ms at 24000 Hz
//     const startSample = Math.max(0, firstSoundIndex - PAD_SAMPLES);
//     const endSample = Math.min(samples.length, lastSoundIndex + PAD_SAMPLES);
//     const trimmedSampleCount = endSample - startSample;

//     if (trimmedSampleCount <= 0) return null;

//     // 5. Apply a micro 5ms (120-sample) linear fade at cut boundaries to prevent clicks
//     const FADE_SAMPLES = Math.min(120, Math.floor(trimmedSampleCount / 4));
//     for (let i = 0; i < FADE_SAMPLES; i++) {
//         const factor = i / FADE_SAMPLES;
//         samples[startSample + i] = Math.round(samples[startSample + i] * factor);
//         samples[endSample - 1 - i] = Math.round(samples[endSample - 1 - i] * factor);
//     }

//     const trimmedBytesLength = trimmedSampleCount * 2;
//     const wavBuffer = new ArrayBuffer(44 + trimmedBytesLength);
//     const view = new DataView(wavBuffer);

//     // RIFF Chunk
//     view.setUint8(0, 0x52); view.setUint8(1, 0x49); view.setUint8(2, 0x46); view.setUint8(3, 0x46); // "RIFF"
//     view.setUint32(4, 36 + trimmedBytesLength, true);
//     view.setUint8(8, 0x57); view.setUint8(9, 0x41); view.setUint8(10, 0x56); view.setUint8(11, 0x45); // "WAVE"

//     // fmt sub-chunk
//     view.setUint8(12, 0x66); view.setUint8(13, 0x6D); view.setUint8(14, 0x74); view.setUint8(15, 0x20); // "fmt "
//     view.setUint32(16, 16, true);             // Subchunk1Size
//     view.setUint16(20, 1, true);              // PCM
//     view.setUint16(22, 1, true);              // Mono
//     view.setUint32(24, sampleRate, true);     // 24000 Hz
//     view.setUint32(28, sampleRate * 2, true); // ByteRate (48000)
//     view.setUint16(32, 2, true);              // BlockAlign (2)
//     view.setUint16(34, 16, true);             // 16-bit

//     // data sub-chunk
//     view.setUint8(36, 0x64); view.setUint8(37, 0x61); view.setUint8(38, 0x74); view.setUint8(39, 0x61); // "data"
//     view.setUint32(40, trimmedBytesLength, true);

//     // Direct slice copy of the trimmed PCM into the WAV payload
//     const trimmedBytes = new Uint8Array(samples.buffer, samples.byteOffset + startSample * 2, trimmedBytesLength);
//     new Uint8Array(wavBuffer, 44).set(trimmedBytes);

//     return wavBuffer;
// }

// function initQwenAudio() {
//     if (!audioContext) return;

//     if (qwenAudioElement) {
//         try {
//             qwenAudioElement.pause();
//             qwenAudioElement.removeAttribute('src');
//             qwenAudioElement.load();
//         } catch (e) {}
//         qwenAudioElement = null;
//     }
//     if (qwenMediaSourceNode) {
//         try { qwenMediaSourceNode.disconnect(); } catch (e) {}
//         qwenMediaSourceNode = null;
//     }
//     if (qwenGainNode) {
//         try { qwenGainNode.disconnect(); } catch (e) {}
//         qwenGainNode = null;
//     }

//     qwenAudioElement = new Audio();
//     qwenAudioElement.preservesPitch = true;
//     qwenAudioElement.playbackRate = speedFactor || 1.15;

//     qwenMediaSourceNode = audioContext.createMediaElementSource(qwenAudioElement);
//     qwenGainNode = audioContext.createGain();
//     qwenGainNode.gain.value = 4.0;
//     qwenMediaSourceNode.connect(qwenGainNode);
//     qwenGainNode.connect(audioContext.destination);
// }

// function handleIncomingQwenAudioDelta(base64Chunk) {
//     if (!base64Chunk || !speechOn) return;

//     const binaryString = atob(base64Chunk);
//     const len = binaryString.length;
//     const bytes = new Uint8Array(len);
//     for (let i = 0; i < len; i++) {
//         bytes[i] = binaryString.charCodeAt(i);
//     }

//     qwenPcmChunks.push(bytes);
//     qwenPcmTotalBytes += len;

//     // Stream out segments as soon as ~1.0s of audio accumulates (48,000 bytes)
//     // Starts playing 1 full second earlier than before!
//     if (qwenPcmTotalBytes >= 48000) {
//         commitQwenAudioSegment();
//     }
// }

// function commitQwenAudioSegment() {
//     if (qwenPcmChunks.length === 0 || qwenPcmTotalBytes < 2400) return; // Keep down to 50ms fragments

//     const wavBuffer = createWavFromPcm(qwenPcmChunks, 24000);
//     qwenPcmChunks = [];
//     qwenPcmTotalBytes = 0;

//     if (!wavBuffer) return;

//     qwenAudioQueue.push(wavBuffer);
//     processQwenAudioQueue();
// }

// ──────────────────────────────────────────────────────────────────────
//  STRICT SENTENCE EXTRACTOR (NO COMMA CUTS IN VOICE MODE!)
//  Splits ONLY at complete grammatical sentences (. ! ? 。 ！？)
// ──────────────────────────────────────────────────────────────────────
function extractNextQwenSentence() {
    const text = qwenTextBuffer.trimStart();
    if (!text) return null;

    // STRICT: Only match complete sentence boundaries (. ! ? 。 ！？) - NEVER COMMA SPLIT!
    const match = /([.!?。！？]+)(?:\s+|$)/u.exec(text);
    if (match) {
        const splitIdx = match.index + match[0].length;
        const extracted = text.substring(0, splitIdx).trim();
        qwenTextBuffer = text.substring(splitIdx).trimStart();
        return extracted;
    }

    return null;
}

function commitQwenSentenceSegment(forcedText = null, isFinal = false) {
    if (qwenAudioSettlingTimer) {
        clearTimeout(qwenAudioSettlingTimer);
        qwenAudioSettlingTimer = null;
    }

    if (qwenPcmChunks.length === 0 || qwenPcmTotalBytes < 4800) return;

    let textToBind = (forcedText !== null ? forcedText : qwenPendingSentence).trim();

    if (!textToBind && qwenTextBuffer.trim()) {
        const sentenceMatch = /([.!?。！？]+)(?:\s+|$)/u.exec(qwenTextBuffer);
        if (sentenceMatch) {
            const splitIdx = sentenceMatch.index + sentenceMatch[0].length;
            textToBind = qwenTextBuffer.substring(0, splitIdx).trim();
            qwenTextBuffer = qwenTextBuffer.substring(splitIdx).trimStart();
        } else {
            const words = qwenTextBuffer.trim().split(/\s+/);
            const takeWords = Math.min(words.length, 12);
            textToBind = words.slice(0, takeWords).join(' ');
            qwenTextBuffer = words.slice(takeWords).join(' ');
        }
    }

    // In final turn (response.done), always commit and play whatever audio remains!
    if (!textToBind) {
        if (!isFinal) return;
        textToBind = ""; 
    }

    qwenPendingSentence = "";

    const result = createQwenWavFromPcm(qwenPcmChunks, 24000, isFinal);
    if (!result) return;

    const { wavBuffer, remainderBytes } = result;

    // Retain any audio after the silence valley cleanly in qwenPcmChunks
    if (remainderBytes && remainderBytes.byteLength > 0) {
        qwenPcmChunks = [remainderBytes];
        qwenPcmTotalBytes = remainderBytes.byteLength;
    } else {
        qwenPcmChunks = [];
        qwenPcmTotalBytes = 0;
    }

    QwenProfiler.segmentId++;
    const segId = QwenProfiler.segmentId;

    // console.log(
    //     `%c[PRODUCED #${segId}] %cDuration: ${wavBuffer._finalSec}s | Words: ${textToBind.split(/\s+/).length} | Text: "${textToBind.substring(0, 45)}..."`,
    //     "color: #f59e0b; font-weight: bold;",
    //     "color: #ffffff;"
    // );

    qwenAudioQueue.push({
        segId: segId,
        enqueuedAt: performance.now(),
        durationSec: parseFloat(wavBuffer._finalSec),
        wavBuffer: wavBuffer,
        translation: textToBind,
        blockId: unifiedBlockId
    });

    updateQwenPlaybackRate();
    processQwenAudioQueue();
}

// Calculates and applies speed based on TRUE queued audio backlog (STRICT MAX 1.45x)
function updateQwenPlaybackRate() {
    if (!qwenAudioElement) return;

    const baseSpeed = Math.max(1.20, (speedFactor || 1.15));
    let dynamicRate = baseSpeed;

    // 1. Sum duration of all segments waiting in queue
    let queuedSec = 0;
    for (let i = 0; i < qwenAudioQueue.length; i++) {
        queuedSec += parseFloat(qwenAudioQueue[i].durationSec) || 2.5;
    }
    
    // 2. Add remaining duration of the currently playing audio
    if (isQwenAudioPlaying) {
        if (qwenAudioElement.duration && !isNaN(qwenAudioElement.duration)) {
            queuedSec += Math.max(0, qwenAudioElement.duration - qwenAudioElement.currentTime);
        } else if (currentPlayingDurationSec > 0) {
            queuedSec += parseFloat(currentPlayingDurationSec) || 0;
        }
    }

    // ──────────────────────────────────────────────────────────
    // TUNED CATCH-UP CURVE (STRICT CEILING: 1.45x MAX)
    // Faster drain out of server starvation to hit ~4.8 - 5.2s delay!
    // ──────────────────────────────────────────────────────────
    if (queuedSec >= 4.5) {
        dynamicRate = 1.45; // Strict ceiling: MAX TURBO!
    } else if (queuedSec >= 2.8) {
        dynamicRate = Math.min(1.45, baseSpeed * 1.18); // ~1.42x
    } else if (queuedSec >= 1.5) {
        dynamicRate = Math.min(1.45, baseSpeed * 1.12); // ~1.34x (Faster post-starvation recovery)
    } else {
        dynamicRate = baseSpeed; // 1.20x natural floor
    }

    qwenAudioElement.defaultPlaybackRate = dynamicRate;
    qwenAudioElement.playbackRate = dynamicRate;
    qwenAudioElement.preservesPitch = true;

    // if (queuedSec >= 2.0) {
    //     console.log(`%c[Speed Controller] Queued Backlog: ${queuedSec.toFixed(1)}s | Rate: ${dynamicRate.toFixed(2)}x (Target: ~5s)`, "color: #38bdf8; font-weight: bold;");
    // }
}

// ──────────────────────────────────────────────────────────────────────
//  SCRIPT-AWARE PARAGRAPH FORMATTER FOR QWEN (NATURAL ROW BREAKS)
//  Breaks long speech into elegant 2-3 sentence paragraphs!
// ──────────────────────────────────────────────────────────────────────
function checkAndAdvanceQwenParagraph(blockId, text) {
    if (!text) return;

    // 1. Must end on a strong sentence boundary (. ! ? 。 ！？) - NEVER break mid-sentence!
    const endsWithSentencePunctuation = /[.!?。！？]\s*$/u.test(text);
    if (!endsWithSentencePunctuation) return;

    // 2. Count complete sentences in this row
    const sentenceMatches = text.match(/[.!?。！？]+/gu) || [];
    const sentenceCount = sentenceMatches.length;

    // 3. Script-aware threshold check:
    const isCjk = isCjkText(text) || isCjkText(toLanguage);
    let shouldAdvance = false;

    if (isCjk) {
        // CJK (Japanese/Chinese): Advance on 2 sentences OR >= 40 characters
        const charCount = text.length;
        shouldAdvance = (sentenceCount >= 2) || (charCount >= 40);
    } else {
        // Western/Latin (Swedish, English, etc.): Advance on 2 sentences OR >= 22 words
        const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
        shouldAdvance = (sentenceCount >= 2) || (wordCount >= 22);
    }

    if (shouldAdvance) {
        unifiedBlockId++; // Advance unified counter so the next sentence starts on a fresh row!
    }
}


// ──────────────────────────────────────────────────────────────────────
//  SINGLE WARM DEDICATED PLAYER ENGINE (LOW OVERHEAD GAPLESS QUEUE)
// ──────────────────────────────────────────────────────────────────────
async function processQwenAudioQueue() {
    if (isQwenAudioPlaying || qwenAudioQueue.length === 0 || !speechOn) return;

    if (audioContext && audioContext.state === 'suspended') {
        await audioContext.resume();
    }

    isQwenAudioPlaying = true;
    const item = qwenAudioQueue.shift();

    if (!item) {
        isQwenAudioPlaying = false;
        return;
    }

    const wavBuffer = (item instanceof ArrayBuffer) ? item : item.wavBuffer;
    if (!wavBuffer) {
        isQwenAudioPlaying = false;
        processQwenAudioQueue();
        return;
    }

    try {
        if (!qwenAudioElement) {
            initQwenAudio();
        }

        const now = performance.now();
        const segId = item.segId || "?";
        const queueWaitMs = item.enqueuedAt ? Math.round(now - item.enqueuedAt) : 0;
        const transitionGapMs = QwenProfiler.lastEndedTime > 0 ? Math.round(now - QwenProfiler.lastEndedTime) : 0;

        if (QwenProfiler.lastEndedTime > 0) {
            if (transitionGapMs > 350 && queueWaitMs === 0) {
                // SERVER STARVATION: Player was empty, waiting on Qwen's server!
                // console.log(
                //     `%c🚨 [SERVER STARVATION -> #${segId}] %cPlayer was idle for ${transitionGapMs}ms waiting for Qwen to deliver audio! | Queue: 0`,
                //     "color: #f43f5e; font-weight: bold; background: #4c0519; padding: 2px 6px; border-radius: 4px;",
                //     "color: #fecdd3;"
                // );
            } else {
                const gapColor = transitionGapMs > 350 ? "color: #ef4444; font-weight: bold;" : "color: #a855f7; font-weight: bold;";
                // console.log(
                //     `%c[TRANSITION -> #${segId}] %cGap: ${transitionGapMs}ms ${transitionGapMs > 350 ? '⚠️' : '✅'} | Sat in Queue: ${queueWaitMs}ms | Queue Remaining: ${qwenAudioQueue.length}`,
                //     gapColor,
                //     "color: #ffffff;"
                // );
            }
        }

        const blob = new Blob([wavBuffer], { type: 'audio/wav' });
        const url = URL.createObjectURL(blob);
        qwenAudioElement.src = url;

        // RECORD DURATION FOR BACKLOG CALCULATIONS:
        currentPlayingDurationSec = item.durationSec || (wavBuffer.byteLength / 48000);
        updateQwenPlaybackRate();

        qwenAudioElement.onloadedmetadata = () => {
            updateQwenPlaybackRate();
        };

        // 1. Lockstep Subtitle Dispatch: Controlled by UnifiedOverlayManager
        if (item.translation && speechOn) {
            const rowBlockId = item.blockId !== undefined ? item.blockId : unifiedBlockId;
            const fullRowText = appendClauseToBlock(rowBlockId, item.translation);

            // Update History Box (full row preserved)
            chrome.runtime.sendMessage({
                action: 'forwardV2HistorySubtitle',
                translation: fullRowText,
                transcript: "",
                blockId: rowBlockId,
                sessionId: unifiedSessionId
            }).catch(e => {});

            // Update Normal Video Overlay with < 10 word accumulation logic!
            const currentSpeaker = (currentPipeline === 'v4-soniox') ? sonioxCurrentSpeaker : null;
            UnifiedOverlayManager.postSegment(item.translation, currentSpeaker);

            if (currentPipeline === 'v3-qwen') {
                checkAndAdvanceQwenParagraph(rowBlockId, fullRowText);
            }
        }

        // console.log(
        //     `%c[PLAYING #${segId}] %cDuration: ${item.durationSec || (wavBuffer.byteLength / 48000).toFixed(2)}s | Rate: ${qwenAudioElement.playbackRate.toFixed(2)}x | Text: "${(item.translation || '').substring(0, 45)}..."`,
        //     "color: #10b981; font-weight: bold;",
        //     "color: #f1f5f9;"
        // );

        qwenAudioElement.onended = () => {
            QwenProfiler.lastEndedTime = performance.now();
            // console.log(`%c[ENDED #${segId}] %cAudio finished. Triggering next in queue...`, "color: #64748b;", "color: #94a3b8;");

            // CRITICAL FIX: Notify UnifiedOverlayManager directly.
            // NEVER call legacy captionManager.scheduleHide here!
            UnifiedOverlayManager.onAudioEnded();

            URL.revokeObjectURL(url);
            isQwenAudioPlaying = false;
            currentPlayingDurationSec = 0; // Reset
            updateQwenPlaybackRate();

            processQwenAudioQueue();
        };

        qwenAudioElement.onerror = (e) => {
            // console.error(`[PLAY ERROR #${segId}]:`, e);
            UnifiedOverlayManager.onAudioEnded();
            URL.revokeObjectURL(url);
            isQwenAudioPlaying = false;
            currentPlayingDurationSec = 0;
            QwenProfiler.lastEndedTime = performance.now();
            processQwenAudioQueue();
        };

        await qwenAudioElement.play();

    } catch (err) {
        // console.error(`[PLAY EXCEPTION]:`, err);
        isQwenAudioPlaying = false;
        currentPlayingDurationSec = 0;
        QwenProfiler.lastEndedTime = performance.now();
        processQwenAudioQueue();
    }
}

function stopQwenAudio() {
    if (qwenAudioSettlingTimer) {
        clearTimeout(qwenAudioSettlingTimer);
        qwenAudioSettlingTimer = null;
    }
    qwenAudioQueue = [];
    qwenPcmChunks = [];
    qwenPcmTotalBytes = 0;
    qwenTextBuffer = "";
    qwenPendingSentence = "";
    isQwenAudioPlaying = false;
    if (qwenAudioElement) {
        try {
            qwenAudioElement.pause();
            qwenAudioElement.removeAttribute('src');
            qwenAudioElement.load();
        } catch (e) {}
    }
}

// Starts capturing and streaming tab audio to Qwen
function startQwenAudioIngestion() {
    if (!audioContext || !localStream) return;

    if (audioContext.state === 'suspended') {
        audioContext.resume();
    }
    
    stopQwenAudioIngestion(); // Ensure any existing node is cleaned up

    const source = audioContext.createMediaStreamSource(localStream);
    // Buffer size 2048 gives ~43ms latency at 48kHz
    qwenAudioProcessor = audioContext.createScriptProcessor(2048, 1, 1);

    qwenAudioProcessor.onaudioprocess = (e) => {
        if (!qwenWs || qwenWs.readyState !== WebSocket.OPEN) return;

        const inputChannelData = e.inputBuffer.getChannelData(0);
        // 1. Resample to 16kHz
        const resampled = resampleTo16k(inputChannelData, audioContext.sampleRate);
        // 2. Convert to Int16 PCM
        const pcm16 = floatToInt16(resampled);

        // 3. Accumulate in our chunk buffer
        for (let i = 0; i < pcm16.length; i++) {
            qwenPcmBuffer.push(pcm16[i]);
        }

        // 4. Send whenever we have accumulated at least 100ms (1600 samples)
        while (qwenPcmBuffer.length >= QWEN_CHUNK_SAMPLES) {
            const chunk = qwenPcmBuffer.splice(0, QWEN_CHUNK_SAMPLES);
            const int16Chunk = new Int16Array(chunk);
            const base64Audio = arrayBufferToBase64(int16Chunk.buffer);

            qwenWs.send(JSON.stringify({
                type: "input_audio_buffer.append",
                audio: base64Audio
            }));
        }
    };

    source.connect(qwenAudioProcessor);
    // Connecting to destination is required in Web Audio API for script processor to fire
    // (We connect through a zero-gain node so it doesn't duplicate playback audio)
    const zeroGain = audioContext.createGain();
    zeroGain.gain.value = 0.0;
    qwenAudioProcessor.connect(zeroGain);
    zeroGain.connect(audioContext.destination);
}

function stopQwenAudioIngestion() {
    if (qwenAudioProcessor) {
        qwenAudioProcessor.disconnect();
        qwenAudioProcessor = null;
    }
    qwenPcmBuffer = [];
}

// Reconnects Qwen WebSocket with a FRESH token when language changes mid-translation
async function reconnectQwenSocket() {
    stopQwenAudioIngestion();
    if (qwenWs) {
        qwenWs.onclose = null;
        qwenWs.onerror = null;
        try { qwenWs.close(); } catch(e) {}
        qwenWs = null;
    }

    try {
        // console.log("[Qwen] Fetching fresh token for mid-stream language switch to:", toLanguage);

        // Fetch fresh ephemeral token from Lambda so handshake passes
        const sessionResponse = await fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${currentIdToken}`
            },
            body: JSON.stringify({
                action: "refresh_qwen_key",
                sessionId: activeSessionId,
                fromLanguage: fromLanguage,
                toLanguage: toLanguage,
                pipeline: "v3-qwen",
                speechOn: speechOn
            })
        });

        if (!sessionResponse.ok) {
            throw new Error("Failed to fetch fresh token for Qwen language switch");
        }

        const qwenData = await sessionResponse.json();
        // Start fresh session with the newly minted token and active DNR rule
        await startQwenSession(qwenData);

    } catch (err) {
        // console.error("[Qwen Language Switch Error]:", err);
    }
}

function attachQwenSocketListeners(ws) {
    ws.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);

            if (data.type === "session.updated" || data.type === "session.created") {
                chrome.runtime.sendMessage({ action: 'translation-ready' });
            }

            // Route audio chunks into the accumulator
            if (data.type === "response.audio.delta" && speechOn && data.delta) {
                handleIncomingQwenAudioDelta(data.delta);
            }

            if (data.type === "response.audio.delta" || data.type === "response.text.delta" || data.type === "conversation.item.input_audio_transcription.delta") {
                recordTranslationActivity();
            }

            // ──────────────────────────────────────────────────────────
            // IMMEDIATE SENTENCE SETTLEMENT (ZERO 3.8s SILENCE ACCUMULATION):
            // Whenever a sentence finishes in text, open the 500ms settling
            // window immediately so words like "Tja," or "Bostadsmarknaden."
            // commit natural 0.8s audio instead of waiting for 3.8s of silence!
            // ──────────────────────────────────────────────────────────
            if (data.type === "response.audio_transcript.delta" && data.delta) {
                if (speechOn) {
                    qwenTextBuffer += data.delta;
   
                    // Match complete sentence boundary (. ! ? 。 ！？)
                    const sentenceMatch = /([.!?。！？]+)(?:\s+|$)/u.exec(qwenTextBuffer);
   
                    if (sentenceMatch) {
                        const splitIdx = sentenceMatch.index + sentenceMatch[0].length;
                        const candidate = qwenTextBuffer.substring(0, splitIdx).trim();
                        qwenTextBuffer = qwenTextBuffer.substring(splitIdx).trimStart();
   
                        qwenPendingSentence = ((qwenPendingSentence ? qwenPendingSentence + " " : "") + candidate).trim();
   
                        // Gentle settle with tail detection
                        scheduleQwenSentenceCommit();
                    }
                } else {
                    v2CurrentSubtitle += data.delta;
                    processV2Subtitles();
                }
            }

            // Text-only modality delta (used when speechOn is false)
            if (data.type === "response.text.delta" && data.delta) {
                if (!speechOn) {
                    v2CurrentSubtitle += data.delta;
                    processV2Subtitles();
                }
            }

            // When the speaker pauses and response finishes: commit any remaining audio & text!
            if (data.type === "response.done") {
                if (speechOn) {
                    if (qwenAudioSettlingTimer) {
                        clearTimeout(qwenAudioSettlingTimer);
                        qwenAudioSettlingTimer = null;
                    }

                    const remainingText = (qwenPendingSentence + " " + qwenTextBuffer).trim();
                    qwenPendingSentence = "";
                    qwenTextBuffer = "";

                    if (qwenPcmTotalBytes >= 2400) {
                        commitQwenSentenceSegment(remainingText, true);
                    }

                    const currentText = getBlockText(unifiedBlockId).trim();
                    if (/[.!?。！？]$/u.test(currentText)) {
                        unifiedBlockId++;
                    }
                }
            }

            if (data.type === "conversation.item.input_audio_transcription.delta" && data.delta) {
                v2CurrentInput += data.delta;
            }

            if (data.type === "error") {
                // console.error("Qwen WebSocket Error Event:", data);
            }
        } catch (err) {
            // console.error("Error parsing Qwen message:", err);
        }
    };

    ws.onerror = (err) => {
        // console.error("Qwen WebSocket Error:", err);
    };

    ws.onclose = (event) => {
        if (qwenWs === ws) {
            // console.log("Active Qwen WebSocket closed.");
            commitQwenSentenceSegment();
            stopQwenAudioIngestion();
            chrome.runtime.sendMessage({ action: 'clearQwenAuthRule' }).catch(e => {});
        }
    };
}

// ──────────────────────────────────────────────────────────────────────
//  QWEN WEBSOCKET SESSION CONNECTION (UPDATED FOR OUTPUT STREAMING)
// ──────────────────────────────────────────────────────────────────────
async function startQwenSession(qwenData) {
    const { token, wsUrl, speechAllowed } = qwenData;

    // console.log("[Qwen] Setting up DNR rule in background...");
    const ruleResult = await chrome.runtime.sendMessage({
        action: 'setupQwenAuthRule',
        token: token
    });
    // console.log("[Qwen] Rule confirmed active:", ruleResult);

    await new Promise(resolve => setTimeout(resolve, 50));
    initQwenAudio();

    // console.log("[Qwen] Connecting to persistent socket:", wsUrl);
    qwenWs = new WebSocket(wsUrl);

    qwenWs.onopen = () => {
        // console.log("%c[Qwen] Successfully connected to PERSISTENT WebSocket!", "color: #00ffaa; font-weight: bold;");

        // CRITICAL FIX: Normalize language code ('no' -> 'nb', 'tl' -> 'fil') so Qwen never rejects it!
        const normalizedTo = normalizeLanguageForPipeline(toLanguage, 'v3-qwen');
        const hasAudioOutput = speechOn && speechAllowed && QWEN_AUDIO_LANGS.includes(normalizedTo);
        const modalities = hasAudioOutput ? ["text", "audio"] : ["text"];

        const sessionConfig = {
            type: "session.update",
            session: {
                output_modalities: modalities,
                translation: { language: normalizedTo },
                enable_voice_clone: true,
                voice_clone_options: { frequency: "always" },
                voice: "default"
            }
        };

        qwenWs.send(JSON.stringify(sessionConfig));
        startQwenAudioIngestion();

        // 1-minute atomic b ledger without disconnecting the socket!
        startBHeartbeat();
    };

    attachQwenSocketListeners(qwenWs);
}

// Safely queries background.js for pipeline preference (since chrome.storage is unavailable in offscreen documents)
async function getActivePipelineFromBackground() {
    try {
        const response = await chrome.runtime.sendMessage({ action: 'getActivePipeline' });
        return response?.activePipeline || null;
    } catch (e) {
        return null;
    }
}


// ──────────────────────────────────────────────────────────────────────
//  SONIOX REAL-TIME STT & TRANSLATION PIPELINE (ROUTE 4)
// ──────────────────────────────────────────────────────────────────────

// Captures tab audio, downsamples to 16kHz Mono PCM, and streams binary frames to Soniox
function startSonioxAudioIngestion() {
    if (!audioContext || !localStream) return;

    // CRITICAL FIX: Wake up audioContext so ScriptProcessorNode fires in subtitles-only mode!
    if (audioContext.state === 'suspended') {
        audioContext.resume();
    }

    stopSonioxAudioIngestion();

    const source = audioContext.createMediaStreamSource(localStream);
    sonioxAudioProcessor = audioContext.createScriptProcessor(2048, 1, 1);

    sonioxAudioProcessor.onaudioprocess = (e) => {
        if (!sonioxSttWs || sonioxSttWs.readyState !== WebSocket.OPEN) return;

        const inputChannelData = e.inputBuffer.getChannelData(0);
        const resampled = resampleTo16k(inputChannelData, audioContext.sampleRate);
        const pcm16 = floatToInt16(resampled);

        for (let i = 0; i < pcm16.length; i++) {
            sonioxPcmBuffer.push(pcm16[i]);
        }

        // Stream 100ms chunks (1600 samples)
        while (sonioxPcmBuffer.length >= SONIOX_CHUNK_SAMPLES) {
            const chunk = sonioxPcmBuffer.splice(0, SONIOX_CHUNK_SAMPLES);
            const int16Chunk = new Int16Array(chunk);
            sonioxSttWs.send(int16Chunk.buffer);
        }
    };

    source.connect(sonioxAudioProcessor);
    const zeroGain = audioContext.createGain();
    zeroGain.gain.value = 0.0;
    sonioxAudioProcessor.connect(zeroGain);
    zeroGain.connect(audioContext.destination);
}

function stopSonioxAudioIngestion() {
    if (sonioxAudioProcessor) {
        sonioxAudioProcessor.disconnect();
        sonioxAudioProcessor = null;
    }
    // Flush any remaining trailing samples before clearing
    if (sonioxSttWs && sonioxSttWs.readyState === WebSocket.OPEN && sonioxPcmBuffer.length > 0) {
        try {
            const int16Chunk = new Int16Array(sonioxPcmBuffer);
            sonioxSttWs.send(int16Chunk.buffer);
        } catch (e) {}
    }
    sonioxPcmBuffer = [];
}

// ──────────────────────────────────────────────────────────────────────
//  SONIOX VOICE MAPPING & NUMBER-SAFE CLAUSE SPLITTER
// ──────────────────────────────────────────────────────────────────────

// Male / Female voice selector
function getSonioxVoice(voiceName) {
    if (voiceName === 'nova') return 'Maya';    // Studio-quality Female
    if (voiceName === 'echo') return 'Adrian';  // Studio-quality Male
    return 'Maya'; // Default to Maya
}

const SENTENCE_ENDERS_REGEX = /[.!?。！？؟۔।॥](?!\d)\s*$/u;
const CLAUSE_ENDERS_REGEX = /(?<!\d)[,;:—~，、；：،؛](?!\d)\s*$/u;

function isCjkText(str) {
    if (!str) return false;
    // Checks language codes AND unicode character ranges
    if (str === 'zh' || str === 'ja' || str === 'ko' || str === 'cmn' || str === 'yue') return true;
    return /[\u3040-\u30FF\u4E00-\u9FFF\u3400-\u4DBF\uAC00-\uD7AF\uFF00-\uFFEF]/.test(str);
}

// ──────────────────────────────────────────────────────────────────────
//  COMPLETE PIPELINE RECOVERY FLUSH (ZERO TEXT LOSS ON MODE SWITCH)
//  Recovers text from (1) Playback Queue, (2) Sequencer, and (3) In-Flight TTS!
// ──────────────────────────────────────────────────────────────────────
function flushAllPendingTtsToSubtitles() {
    function appendRecoveredClause(clause, blockIdToUse) {
        const rowId = blockIdToUse !== undefined ? blockIdToUse : unifiedBlockId;
        appendClauseToBlock(rowId, clause);
    }

    // 1. Drain playback queue
    while (qwenAudioQueue.length > 0) {
        const item = qwenAudioQueue.shift();
        if (item && item.translation) {
            appendRecoveredClause(item.translation, item.blockId);
        }
    }

    // 2. Drain sequencer
    const pendingIds = Array.from(sonioxPendingCompletedStreams.keys()).sort((a, b) => a - b);
    for (const id of pendingIds) {
        const item = sonioxPendingCompletedStreams.get(id);
        if (item && item.translation) {
            appendRecoveredClause(item.translation, item.blockId);
        }
    }
    sonioxPendingCompletedStreams.clear();

    // 3. Drain in-flight streams
    const activeStreams = Array.from(sonioxStreamTexts.entries()).sort((a, b) => {
        const numA = parseInt(a[0].replace('stream-', ''), 10) || 0;
        const numB = parseInt(b[0].replace('stream-', ''), 10) || 0;
        return numA - numB;
    });
    for (const [streamId, textObj] of activeStreams) {
        if (textObj && textObj.translation) {
            const bId = sonioxStreamBlockIds.get(streamId) || unifiedBlockId;
            appendRecoveredClause(textObj.translation, bId);
        }
    }
    sonioxStreamTexts.clear();
    sonioxStreamBuffers.clear();

    const flushedRowText = getBlockText(unifiedBlockId).trim();
    if (flushedRowText) {
        showCaptionsUI();
        sendCaptionToUI(flushedRowText, true);

        chrome.runtime.sendMessage({
            action: 'forwardV2HistorySubtitle',
            translation: flushedRowText,
            transcript: "",
            blockId: unifiedBlockId,
            sessionId: unifiedSessionId
        }).catch(e => {});
    }
}

function drainOrderedSonioxTts() {
    while (sonioxPendingCompletedStreams.has(sonioxExpectedStreamId)) {
        if (sonioxStreamOrderingTimeout) {
            clearTimeout(sonioxStreamOrderingTimeout);
            sonioxStreamOrderingTimeout = null;
        }

        const item = sonioxPendingCompletedStreams.get(sonioxExpectedStreamId);
        sonioxPendingCompletedStreams.delete(sonioxExpectedStreamId);

        // Queues { wavBuffer, translation, original }
        QwenProfiler.segmentId++;
        item.segId = QwenProfiler.segmentId;
        item.durationSec = item.wavBuffer ? parseFloat((item.wavBuffer.byteLength / 48000).toFixed(2)) : 2.5;
        item.enqueuedAt = performance.now();

        qwenAudioQueue.push(item);
        sonioxExpectedStreamId++;
    }

    updateQwenPlaybackRate();

    if (sonioxPendingCompletedStreams.size > 0 && !sonioxStreamOrderingTimeout) {
        sonioxStreamOrderingTimeout = setTimeout(() => {
            // console.warn(`[Soniox Sequencer] Timeout on stream-${sonioxExpectedStreamId}. Advancing.`);
            const availableIds = Array.from(sonioxPendingCompletedStreams.keys()).sort((a, b) => a - b);
            const nextId = availableIds.find(id => id > sonioxExpectedStreamId);
            if (nextId !== undefined) {
                sonioxExpectedStreamId = nextId;
                drainOrderedSonioxTts();
            }
            sonioxStreamOrderingTimeout = null;
        }, 4000);
    }

    processQwenAudioQueue();
}

// Pipes finalized translation tokens into the active TTS stream and binds text to stream_id
function sendTokenToSonioxTts(textToken) {
    if (!speechOn || !sonioxSpeechAllowed) return;

    // AUTO-RECONNECT: If socket was closed due to prolonged inactivity, revive it!
    if (!sonioxTtsWs || sonioxTtsWs.readyState !== WebSocket.OPEN) {
        if (sonioxTtsWsUrl && sonioxTtsApiKey) {
            // console.log("[Soniox TTS] Reconnecting idle TTS socket...");
            connectSonioxTtsSocket();
        }
        return;
    }

    if (!sonioxCurrentStreamId) {
        sonioxTtsStreamCounter++;
        sonioxCurrentStreamId = `stream-${sonioxTtsStreamCounter}`;
        sonioxCurrentStreamActive = false;
        sonioxCurrentStreamWordCount = 0;
        sonioxCurrentStreamCharCount = 0;

        sonioxStreamTexts.set(sonioxCurrentStreamId, { translation: "", original: "" });

        // Bind this stream to the current unified block ID
        sonioxStreamBlockIds.set(sonioxCurrentStreamId, unifiedBlockId);

        const streamConfig = {
            api_key: sonioxTtsApiKey,
            stream_id: sonioxCurrentStreamId,
            model: "tts-rt-v2",
            language: toLanguage || "en",
            voice: getSonioxVoice(translationVoice),
            audio_format: "pcm_s16le",
            sample_rate: 24000
        };

        sonioxTtsWs.send(JSON.stringify(streamConfig));
    }

    sonioxTtsWs.send(JSON.stringify({
        stream_id: sonioxCurrentStreamId,
        text: textToken,
        text_end: false
    }));
    sonioxCurrentStreamActive = true;

    // Accumulate ONLY the new token (prevents exponential memory blowup!)
    const textEntry = sonioxStreamTexts.get(sonioxCurrentStreamId);
    if (textEntry) {
        textEntry.translation += textToken;
    }

    if (/\s+/.test(textToken)) sonioxCurrentStreamWordCount++;
    sonioxCurrentStreamCharCount += textToken.length;

    const fullAccumulatedText = textEntry ? textEntry.translation : textToken;

    // 1. DECIMAL & HYPHEN PROTECTION: 
    // - Comma after digit (e.g. "6,1" or "2,5") -> NEVER split!
    // - Hyphen attached to letters/numbers (e.g. "10-", "30-åriga", "well-known") -> NEVER split!
    const isAttachedToDigit = /\d[,.]\s*$/.test(fullAccumulatedText);
    const isCompoundWord = /[\p{L}\p{N}][\-\u2010\u2011\u2012\u2013\u2014]\s*$/u.test(fullAccumulatedText);

    if (isAttachedToDigit || isCompoundWord) {
        return; // Keep stream open so compound words and numbers stay intact!
    }

    const isCjk = isCjkText(toLanguage) || isCjkText(textToken);

    // 2. Sentence Enders: Full stop, question mark, exclamation mark (Checks anywhere in token!)
    const isSentenceEnder = /[.!?。！？؟۔।॥](?!\d)/u.test(textToken);

    // 3. Clause Enders:
    // CJK: Commas/colons split if accumulated text has >= 10 characters!
    // Western: Commas split if >= 5 words OR >= 25 characters
    let isClauseEnder = false;
    if (/[,;:—~，、；：،؛](?!\d)/u.test(textToken)) {
        if (isCjk) {
            isClauseEnder = sonioxCurrentStreamCharCount >= 10;
        } else {
            isClauseEnder = sonioxCurrentStreamWordCount >= 5 || sonioxCurrentStreamCharCount >= 25;
        }
    }

    // 4. CJK Safety Cap: If Chinese exceeds 24 characters without punctuation, force split!
    const isCjkLengthCap = isCjk && sonioxCurrentStreamCharCount >= 24;

    if (isSentenceEnder || isClauseEnder || isCjkLengthCap) {
        endSonioxTtsStream();
    }
}

function endSonioxTtsStream() {
    if (!sonioxTtsWs || sonioxTtsWs.readyState !== WebSocket.OPEN) return;

    if (sonioxCurrentStreamId && sonioxCurrentStreamActive) {
        sonioxTtsWs.send(JSON.stringify({
            stream_id: sonioxCurrentStreamId,
            text: "",
            text_end: true
        }));
        sonioxCurrentStreamId = null;
        sonioxCurrentStreamActive = false;
        sonioxCurrentStreamWordCount = 0;
        sonioxCurrentStreamCharCount = 0;
    }
}

function connectSonioxTtsSocket() {
    if (!sonioxTtsWsUrl || !sonioxTtsApiKey || !sonioxSpeechAllowed) return;
    if (sonioxTtsWs && (sonioxTtsWs.readyState === WebSocket.OPEN || sonioxTtsWs.readyState === WebSocket.CONNECTING)) return;

    // console.log("[Soniox] Connecting to TTS WebSocket:", sonioxTtsWsUrl);
    sonioxTtsWs = new WebSocket(sonioxTtsWsUrl);

    sonioxTtsWs.onopen = () => {
        // console.log("%c[Soniox] Successfully connected to TTS WebSocket!", "color: #00ffaa; font-weight: bold;");
        startSonioxTtsKeepalive();
    };

    sonioxTtsWs.onmessage = (event) => {
        try {
            const res = JSON.parse(event.data);

            if (res.error_code) {
                // console.error("[Soniox TTS Error]:", res.error_code, res.error_message);

                // STREAM AUTO-HEALING: If stream timed out (408) or was killed (400),
                // clear the dead stream ID so the next word opens a fresh stream immediately!
                if (res.error_code === 408 || res.error_code === 400) {
                    const failedNumericId = parseInt((res.stream_id || '').replace('stream-', ''), 10);

                    if (res.stream_id === sonioxCurrentStreamId) {
                        sonioxCurrentStreamId = null;
                        sonioxCurrentStreamActive = false;
                    }
                    sonioxStreamTexts.delete(res.stream_id);
                    sonioxStreamBuffers.delete(res.stream_id);

                    // SEQUENCER RESCUE: If the failed stream is what the audio player was waiting for,
                    // advance immediately so the entire pipeline doesn't freeze for 50 seconds!
                    if (failedNumericId && failedNumericId === sonioxExpectedStreamId) {
                        sonioxExpectedStreamId++;
                        drainOrderedSonioxTts();
                    }
                }
                
                return;
            }

            const streamId = res.stream_id;
            if (!streamId) return;

            const numericId = parseInt(streamId.replace('stream-', ''), 10);

            if (res.audio && speechOn) {
                const binaryString = atob(res.audio);
                const len = binaryString.length;
                const bytes = new Uint8Array(len);
                for (let i = 0; i < len; i++) {
                    bytes[i] = binaryString.charCodeAt(i);
                }

                if (!sonioxStreamBuffers.has(streamId)) {
                    sonioxStreamBuffers.set(streamId, []);
                }
                sonioxStreamBuffers.get(streamId).push(bytes);
            }

            // WHEN STREAM COMPLETES: Bind the generated WAV directly to the stream's translated text!
            if (res.audio_end || res.terminated) {
                const streamChunks = sonioxStreamBuffers.get(streamId);
                sonioxStreamBuffers.delete(streamId);
                const streamTextObj = sonioxStreamTexts.get(streamId) || { translation: "" };
                sonioxStreamTexts.delete(streamId);

                if (streamChunks && streamChunks.length > 0) {
                    const wavBuffer = createWavFromPcm(streamChunks, 24000);
                    if (wavBuffer) {
                        const boundBlockId = sonioxStreamBlockIds.get(streamId) !== undefined ? sonioxStreamBlockIds.get(streamId) : unifiedBlockId;
                        sonioxStreamBlockIds.delete(streamId);

                        sonioxPendingCompletedStreams.set(numericId, {
                            wavBuffer: wavBuffer,
                            translation: (streamTextObj.translation || "").trim(),
                            blockId: boundBlockId
                        });
                        drainOrderedSonioxTts();
                    }
                }
            }

        } catch (err) {
            // console.error("[Soniox TTS] Error parsing message:", err);
        }
    };

    sonioxTtsWs.onerror = (err) => {
        // console.error("[Soniox TTS] Error:", err);
    }
    sonioxTtsWs.onclose = () => {
        // console.log("[Soniox TTS] WebSocket Closed.");
    }
}

// Sends keepalive every 5 seconds (Soniox idle timeout is ~15s!)
function startSonioxTtsKeepalive() {
    if (sonioxTtsKeepaliveInterval) clearInterval(sonioxTtsKeepaliveInterval);

    // Send immediate keepalive on start
    if (sonioxTtsWs && sonioxTtsWs.readyState === WebSocket.OPEN) {
        sonioxTtsWs.send(JSON.stringify({ keep_alive: true }));
    }

    sonioxTtsKeepaliveInterval = setInterval(() => {
        if (sonioxTtsWs && sonioxTtsWs.readyState === WebSocket.OPEN) {
            sonioxTtsWs.send(JSON.stringify({ keep_alive: true }));
        }
    }, 5000); // 5 seconds guarantees the connection never times out!
}

async function refreshSonioxSttKey() {
    if (!currentIdToken || !activeSessionId) return false;
    try {
        const res = await fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${currentIdToken}`
            },
            body: JSON.stringify({
                action: "refresh_stt_key",
                sessionId: activeSessionId,
                fromLanguage,
                toLanguage
            })
        });

        if (res.status === 403) {
            chrome.runtime.sendMessage({ action: 'usageLimitReached' });
            stopSession('quota_reached');
            return false;
        }
        if (!res.ok) return false;
        const data = await res.json();
        if (data.sttApiKey) {
            sonioxSttApiKey = data.sttApiKey;
            if (data.sttWsUrl) sonioxSttWsUrl = data.sttWsUrl;
            return true;
        }
    } catch (e) {}
    return false;
}

// Connects or re-connects Soniox STT WebSocket with the current active languages
async function connectSonioxSttSocket(needFreshKey = false) {
    const myGen = ++sonioxConnectGeneration;

    if (needFreshKey) {
        const ok = await refreshSonioxSttKey();
        if (!ok || myGen !== sonioxConnectGeneration || !isSessionRunning || isStoppingSession) return;
    }

    if (!sonioxSttWsUrl || !sonioxSttApiKey) return;

    if (sonioxSttWs) {
        sonioxSttWs.onclose = null;
        sonioxSttWs.onerror = null;
        try { sonioxSttWs.close(); } catch (e) {}
        sonioxSttWs = null;
    }

    sonioxSttWs = new WebSocket(sonioxSttWsUrl);
    sonioxSttWs.binaryType = "arraybuffer";

    const fromLangCode = normalizeLanguageForPipeline(fromLanguage, 'v4-soniox');
    const targetLangCode = normalizeLanguageForPipeline(toLanguage, 'v4-soniox');
    const isSameLanguage = (fromLangCode !== "auto" && fromLangCode === targetLangCode);
    sonioxIsTranslationMode = !isSameLanguage;

    sonioxSttWs.onopen = () => {
        if (myGen !== sonioxConnectGeneration) {
            try { sonioxSttWs.close(); } catch (e) {}
            return;
        }

        const config = {
            api_key: sonioxSttApiKey,
            model: "stt-rt-v6", // Upgraded from stt-rt-v5 (scheduled for removal Dec 15, 2026)
            audio_format: "pcm_s16le",
            sample_rate: 16000,
            num_channels: 1,
            enable_endpoint_detection: true,
            max_endpoint_delay_ms: 1000,
            enable_language_identification: true,
            enable_speaker_diarization: true
        };

        if (isSameLanguage) {
            config.language_hints = [targetLangCode];
        } else {
            config.translation = {
                type: "one_way",
                target_language: targetLangCode || "en"
            };
            if (fromLangCode && fromLangCode !== "auto") {
                config.language_hints = [fromLangCode];
            }
        }

        sonioxSttWs.send(JSON.stringify(config));
        startSonioxAudioIngestion();
        chrome.runtime.sendMessage({ action: 'translation-ready' });
    };

    sonioxSttWs.onmessage = (event) => {
        try {
            const res = JSON.parse(event.data);

            if (res.error_code === 400 && String(res.error_message).includes("target_language")) {
                if (toLanguage !== 'en') {
                    toLanguage = 'en';
                    connectSonioxSttSocket(true);
                    return;
                }
                chrome.runtime.sendMessage({ action: 'openAiError_ServerShutdown' });
                stopSession('setup_error');
                return;
            }

            if (!res.tokens || res.tokens.length === 0) return;
            recordTranslationActivity();

            let interimTranslation = "";
            let hasNewContent = false;

            for (const token of res.tokens) {
                const text = token.text || "";
                if (!text) continue;

                if (token.speaker && sonioxCurrentSpeaker !== null && token.speaker !== sonioxCurrentSpeaker) {
                    endSonioxTtsStream();
                    UnifiedOverlayManager.flushSttBuffer(sonioxCurrentSpeaker);
                    UnifiedOverlayManager.onSpeakerChange(token.speaker);
                    unifiedBlockId++;
                    historyBlockTexts.set(unifiedBlockId, "");
                    sonioxCurrentSpeaker = token.speaker;
                } else if (token.speaker && sonioxCurrentSpeaker === null) {
                    sonioxCurrentSpeaker = token.speaker;
                }

                if (text === "<end>") {
                    if (speechOn && sonioxSpeechAllowed && !isSonioxTtsConnecting && sonioxTtsWs && sonioxTtsWs.readyState === WebSocket.OPEN) {
                        endSonioxTtsStream();
                    } else {
                        UnifiedOverlayManager.flushSttBuffer(sonioxCurrentSpeaker);
                    }
                    continue;
                }

                const isTargetToken = sonioxIsTranslationMode
                    ? (token.translation_status === "translation" ||
                       (token.translation_status === "none" && token.language === targetLangCode))
                    : (token.translation_status !== "translation");

                if (isTargetToken) {
                    hasNewContent = true;
                    if (token.is_final) {
                        if (speechOn && sonioxSpeechAllowed && !isSonioxTtsConnecting && sonioxTtsWs && sonioxTtsWs.readyState === WebSocket.OPEN) {
                            sendTokenToSonioxTts(text);
                        } else {
                            appendRawTokenToBlock(unifiedBlockId, text);
                            UnifiedOverlayManager.feedSttToken(text, sonioxCurrentSpeaker);
                        }
                    } else {
                        interimTranslation += text;
                    }
                }
            }

            const isVoiceRouteActive = speechOn && sonioxSpeechAllowed && !isSonioxTtsConnecting && sonioxTtsWs && sonioxTtsWs.readyState === WebSocket.OPEN;

            if (!isVoiceRouteActive && hasNewContent) {
                const currentConfirmed = getBlockText(unifiedBlockId);
                const displayTranslation = (currentConfirmed + (interimTranslation || "")).trim();

                if (displayTranslation) {
                    chrome.runtime.sendMessage({
                        action: 'forwardV2HistorySubtitle',
                        translation: displayTranslation,
                        transcript: "",
                        blockId: unifiedBlockId,
                        sessionId: unifiedSessionId
                    }).catch(() => {});
                }
            }
        } catch (err) {}
    };

    sonioxSttWs.onerror = () => {
        chrome.runtime.sendMessage({ action: 'openAiError_ServerShutdown' });
        stopSession('ws_error');
    };

    sonioxSttWs.onclose = () => {
        stopSonioxAudioIngestion();
        if (currentPipeline === 'v4-soniox' && isSessionRunning && !isSwitchingPipeline && !isStoppingSession) {
            setTimeout(() => {
                if (currentPipeline === 'v4-soniox' && isSessionRunning && !isStoppingSession) {
                    connectSonioxSttSocket(true); // Mint fresh single-use STT key on reconnect
                }
            }, 1000);
        }
    };
}

async function startSonioxSession(sonioxData, needFreshKey = false) {
    const { sttApiKey, ttsApiKey, sttWsUrl, ttsWsUrl, speechAllowed } = sonioxData;

    if (sttApiKey) sonioxSttApiKey = sttApiKey;
    if (sttWsUrl) sonioxSttWsUrl = sttWsUrl;
    if (ttsApiKey) {
        sonioxTtsApiKey = ttsApiKey;
        lastTtsKeyMintedAt = Date.now();
    }
    if (ttsWsUrl) sonioxTtsWsUrl = ttsWsUrl;
    if (speechAllowed !== undefined) sonioxSpeechAllowed = speechAllowed;

    initQwenAudio();

    if (speechOn && sonioxSpeechAllowed && sonioxTtsWsUrl && sonioxTtsApiKey) {
        connectSonioxTtsSocket();
    }

    await connectSonioxSttSocket(needFreshKey);
    startBHeartbeat();
}

function stopSonioxSession() {
    if (sonioxRenewalTimer) { clearTimeout(sonioxRenewalTimer); sonioxRenewalTimer = null; }
    if (sonioxTtsKeepaliveInterval) { clearInterval(sonioxTtsKeepaliveInterval); sonioxTtsKeepaliveInterval = null; }
    if (sonioxStreamOrderingTimeout) { clearTimeout(sonioxStreamOrderingTimeout); sonioxStreamOrderingTimeout = null; }
    isSonioxRenewing = false;
    isSonioxTtsConnecting = false;
    stopSonioxAudioIngestion();
    stopQwenAudio();

    if (sonioxSttWs) {
        sonioxSttWs.onclose = null;
        sonioxSttWs.onerror = null;
        if (sonioxSttWs.readyState === WebSocket.OPEN) {
            try { sonioxSttWs.send(""); } catch (e) {}
            sonioxSttWs.close();
        }
        sonioxSttWs = null;
    }

    if (sonioxTtsWs) {
        sonioxTtsWs.onclose = null;
        sonioxTtsWs.onerror = null;
        endSonioxTtsStream();
        if (sonioxTtsWs.readyState === WebSocket.OPEN) {
            sonioxTtsWs.close();
        }
        sonioxTtsWs = null;
    }

    sonioxStreamBuffers.clear();
    sonioxStreamTexts.clear();
    sonioxStreamBlockIds.clear();
    sonioxPendingCompletedStreams.clear();
    historyBlockTexts.clear(); // Clean memory for next session!
    
    sonioxCurrentStreamId = null;
    sonioxCurrentStreamActive = false;
    sonioxCurrentStreamWordCount = 0;
    sonioxCurrentStreamCharCount = 0;
    sonioxTtsStreamCounter = 0;
    sonioxExpectedStreamId = 1;
    sonioxCurrentSpeaker = null;
}


// ──────────────────────────────────────────────────────────────────────
//  UNIVERSAL INACTIVITY & SILENCE MONITOR (5-MINUTE AUTO-DISCONNECT)
// ──────────────────────────────────────────────────────────────────────
// Resets the inactivity clock whenever any speech or translation occurs
function recordTranslationActivity() {
    lastTranslationActivityTime = Date.now();
}

function startUniversalInactivityMonitor() {
    stopUniversalInactivityMonitor();
    lastTranslationActivityTime = Date.now();

    const targetSec = Math.floor(INACTIVITY_TIMEOUT_MS / 1000);
    // console.log(`%c[Inactivity Watchdog] Started. Auto-disconnect limit: ${targetSec}s`, "color: #00ffaa; font-weight: bold;");

    let lastReportedBucket = 0;

    silenceCheckInterval = setInterval(() => {
        // Safety guard: if audio is playing or queued, the user is listening
        if (isQwenAudioPlaying || qwenAudioQueue.length > 0 || isPlaying) {
            lastTranslationActivityTime = Date.now();
            lastReportedBucket = 0;
            return;
        }

        const idleMs = Date.now() - lastTranslationActivityTime;
        const targetSec = Math.floor(INACTIVITY_TIMEOUT_MS / 1000);
        
        // Log clean 10-second milestone buckets (eliminates duplicate & skipped seconds!)
        const currentBucket = Math.floor(idleMs / 10000);
        if (currentBucket > lastReportedBucket && currentBucket * 10 < targetSec) {
            lastReportedBucket = currentBucket;
            // console.log(`%c[Inactivity Watchdog] Idle: ${currentBucket * 10}s / ${targetSec}s (No active translation or audio)`, "color: #ff9900; font-weight: bold;");
        }

        if (idleMs >= INACTIVITY_TIMEOUT_MS) {
            // console.warn(`[Inactivity Watchdog] Inactivity limit reached (${targetSec}s). Auto-terminating session.`);
            stopUniversalInactivityMonitor();
            chrome.runtime.sendMessage({ action: 'sessionIdleTimeout' });
            stopSession();
        }
    }, 1000);
}

function stopUniversalInactivityMonitor() {
    if (silenceCheckInterval) {
        clearInterval(silenceCheckInterval);
        silenceCheckInterval = null;
    }
}


// ──────────────────────────────────────────────────────────────────────
//  SEAMLESS MID-TRANSLATION PIPELINE SWITCHER (MUTEX-PROTECTED)
// ──────────────────────────────────────────────────────────────────────
async function switchPipeline(requestedPipeline) {
    if (audioContext && audioContext.state === 'suspended') {
        await audioContext.resume();
    }

    // ──────────────────────────────────────────────────────────────
    // SMART SUBTITLE SWITCH (WITH ICELANDIC / FILIPINO EXCEPTION):
    // ──────────────────────────────────────────────────────────────
    if (requestedPipeline === 'v3-qwen' && !speechOn) {
        if (!isQwenTextOnlyException(toLanguage)) {
            if (currentPipeline === 'v4-soniox') {
                return;
            }
            requestedPipeline = 'v4-soniox';
        }
    }

    // 1. Guard against duplicate or in-flight switches
    if (isSwitchingPipeline) {
        // console.warn(`[Pipeline Switch] Switch already in progress. Ignoring duplicate request for '${requestedPipeline}'.`);
        return;
    }
    if (currentPipeline === requestedPipeline) return;

    isSwitchingPipeline = true;
    // console.log(`%c[Pipeline Switch] Switching from '${currentPipeline}' to '${requestedPipeline}'...`, "color: #00e1ff; font-weight: bold; font-size: 14px;");

    try {
        // 2. SAFE TEARDOWN: Disarm listeners before closing to prevent triggering stopSession()!
        if (currentPipeline === 'v4-soniox') {
            stopSonioxAudioIngestion();
            if (sonioxSttWs) {
                sonioxSttWs.onclose = null;
                sonioxSttWs.onerror = null;
                try { sonioxSttWs.send(""); } catch(e) {}
                sonioxSttWs.close();
                sonioxSttWs = null;
            }
            if (sonioxTtsWs) {
                sonioxTtsWs.onclose = null;
                sonioxTtsWs.onerror = null;
                endSonioxTtsStream();
                sonioxTtsWs.close();
                sonioxTtsWs = null;
            }
        } else if (currentPipeline === 'v3-qwen') {
            stopQwenAudioIngestion();
            if (qwenAudioSettlingTimer) {
                clearTimeout(qwenAudioSettlingTimer);
                qwenAudioSettlingTimer = null;
            }
            qwenTextBuffer = "";
            qwenPendingSentence = "";
            if (qwenWs) {
                qwenWs.onclose = null;
                qwenWs.onerror = null;
                try { qwenWs.send(JSON.stringify({ type: "session.finish" })); } catch(e) {}
                qwenWs.close();
                qwenWs = null;
            }
            chrome.runtime.sendMessage({ action: 'clearQwenAuthRule' }).catch(e => {});
        } else if (currentPipeline === 'legacy' || currentPipeline === 'v2-translation') {
            if (awsWs) {
                awsWs.onclose = null;
                awsWs.onerror = null;
                awsWs.close();
                awsWs = null;
            }
            if (pc) {
                pc.oniceconnectionstatechange = null;
                pc.onconnectionstatechange = null;
                pc.close();
                pc = null;
            }
            if (openAiDc) {
                openAiDc = null;
            }
            if (audioMonitor) {
                audioMonitor.stop();
                audioMonitor = null;
            }
            if (activeCallId) {
                hangupOpenAiCall(activeCallId);
                activeCallId = null;
            }
            if (ttsAudioElement) {
                try {
                    ttsAudioElement.pause();
                    ttsAudioElement.removeAttribute('src');
                    ttsAudioElement.srcObject = null;
                    ttsAudioElement.load();
                } catch (e) {}
                ttsAudioElement = null;
            }
            if (ttsMediaSourceNode) {
                try { ttsMediaSourceNode.disconnect(); } catch (e) {}
                ttsMediaSourceNode = null;
            }
        }

        // RESET AUDIO PLAYER LOCKS: Stop previous pipeline audio immediately so new pipeline has a clean stage
        stopQwenAudio();
        isQwenAudioPlaying = false;
        resetLegacyState(); // Clears legacy locks, buffers, and sequence IDs!

        // ──────────────────────────────────────────────────────────────
        // ADVANCE UNIFIED BLOCK ID ON PIPELINE SWITCH:
        // Guarantees the new pipeline writes to a fresh row at the bottom,
        // making it mathematically impossible to overwrite earlier text!
        // ──────────────────────────────────────────────────────────────
        unifiedBlockId++;
        v2CurrentSubtitle = "";
        v2CurrentInput = "";

        // 3. Prepare WebRTC SDP offer ONLY if the NEW pipeline requires it
        let offerSdp = undefined;
        const isNewWebRtc = (requestedPipeline === 'legacy' || requestedPipeline === 'v2-translation');

        if (isNewWebRtc) {
            pc = new RTCPeerConnection();

            ttsAudioElement = new Audio();
            ttsMediaSourceNode = audioContext.createMediaElementSource(ttsAudioElement);
            const ttsGainNode = audioContext.createGain();
            ttsGainNode.gain.value = 1.0;
            ttsMediaSourceNode.connect(ttsGainNode);
            ttsGainNode.connect(audioContext.destination);

            // Restart Audio Monitor for VAD in legacy
            if (audioMonitor) { audioMonitor.stop(); audioMonitor = null; }
            const audioMonitorStream = localStream.clone();
            audioMonitor = new AudioMonitor(audioMonitorStream, (newThreshold) => {
                const roundedDuration = Math.round(newThreshold);
                if (openAiDc && openAiDc.readyState === 'open' && !speechOn) {
                    openAiDc.send(JSON.stringify({
                        type: "session.update",
                        session: {
                            type: "transcription",
                            audio: { input: { turn_detection: { type: "server_vad", silence_duration_ms: roundedDuration } } }
                        }
                    }));
                }
            });
            audioMonitor.start();

            const track = localStream.getAudioTracks()[0];
            pc.addTrack(track, localStream);

            pc.ontrack = (event) => {
                if (currentPipeline === 'v2-translation' && ttsAudioElement) {
                    if (audioContext && audioContext.state === 'suspended') audioContext.resume();
                    ttsAudioElement.srcObject = event.streams[0];
                    ttsAudioElement.playbackRate = 1.0;
                    ttsAudioElement.play().catch(e => {
                        // console.error("V2 Audio Play Error", e)
                    });
                }
            };

            openAiDc = pc.createDataChannel("oai-events");
            openAiDc.addEventListener("message", handleOpenAiMessage);

            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            offerSdp = offer.sdp;
        }

        // 4. Request authorized session package from Lambda
        const sessionResponse = await fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${currentIdToken}` },
            body: JSON.stringify({
                action: "switch_pipeline",
                sessionId: activeSessionId,
                fromLanguage: fromLanguage,
                toLanguage: toLanguage,
                pipeline: requestedPipeline,
                speechOn: speechOn,
                sdp: offerSdp
            })
        });

        if (sessionResponse.status === 403) {
            const errData = await sessionResponse.json().catch(() => ({}));
            if (errData.voiceReplicaConsentRequired) {
                chrome.runtime.sendMessage({ action: 'voiceReplicaConsentRequired' });
                stopSession('setup_error');
                return;
            }
            chrome.runtime.sendMessage({ action: 'usageLimitReached' });
            stopSession('quota_reached');
            return;
        }
        if (!sessionResponse.ok) {
            // console.error("Failed to switch pipeline on server:", await sessionResponse.text());
            return;
        }

        const sessionData = await sessionResponse.json();
        currentPipeline = sessionData.pipeline || "legacy";
        // console.log(`%c[Pipeline Switch Authorized] Now running: ${currentPipeline}`, "color: #00ffaa; font-weight: bold; font-size: 14px;");

        // Sync the server-verified user plan with background & UI
        if (sessionData.planId) {
            chrome.runtime.sendMessage({
                action: 'syncUserPlan',
                planId: sessionData.planId
            }).catch(e => {});
        }

        stopBHeartbeat();

        // 5. Start the new pipeline cleanly
        if (currentPipeline === 'v4-soniox') {
            await startSonioxSession(sessionData);
            return;
        }
        if (currentPipeline === 'v3-qwen') {
            await startQwenSession(sessionData);
            return;
        }

        // WebRTC setup for Legacy / V2
        activeCallId = sessionData.callId;
        availableTranscriptionModels = sessionData.transcriptionModels || ["gpt-4o-transcribe"];
        currentTranscriptionModelIndex = 0;

        if (currentPipeline === 'legacy') {
            resetLegacyState(); // Ensure fresh sequence IDs before opening new socket!
            awsWs = new WebSocket(`wss://24p8907qug.execute-api.eu-west-1.amazonaws.com/production?idToken=${currentIdToken}`);
            awsWs.onopen = () => {
                // console.log("%c[Legacy] AWS WebSocket connected!", "color: #00ffaa; font-weight: bold;");
            }
            awsWs.onerror = (e) => {
                // console.error("[Legacy] AWS WebSocket Error:", e);
            }
            awsWs.onmessage = handleAwsWebSocketMessage;
            awsWs.onclose = () => {
                if (currentPipeline === 'legacy' && !isSwitchingPipeline) {
                    stopSession();
                }
            };
        }

        await pc.setRemoteDescription({ type: "answer", sdp: sessionData.sdpAnswer });

        if (sessionData.leaseSeconds > 45) {
            startKeyRefreshTimer((sessionData.leaseSeconds - 30) * 1000);
        }

    } catch (err) {
        // console.error("Pipeline switch failed:", err);
    } finally {
        isSwitchingPipeline = false;
    }
}


// --- Start Session with Held Stream (Supports v4-soniox, v3-qwen, v2-translation, legacy) ---
async function startSession(stream, tokens) {
    if (isSessionRunning) return;
    isSessionRunning = true;
    isStoppingSession = false;
    activeSessionId = crypto.randomUUID();
    chrome.runtime.sendMessage({
        action: 'activeSessionStarted',
        sessionId: activeSessionId,
        idToken: tokens.idToken
    }).catch(() => {});

    if (!tokens || !tokens.idToken) {
        stopSession();
        return;
    }
    
    localStream = stream; // Assume the pre-captured held stream
    const idToken = tokens.idToken; 
    currentIdToken = idToken; // Save globally for the 25-min refresh
    
    try {
        const settings = await getSettingsFromContentScript();
        fromLanguage = settings.from;
        toLanguage = settings.to;
        translationVoice = settings.translationVoice;
        speechOn = settings.speechOn;
        uiSpeed = settings.speechSpeed || 1.0;
        speedFactor = uiSpeed * 1.15;

        let initialVolume = await getInitialVolumeFromBackground();
        setVolume = initialVolume;
        if (!speechOn) initialVolume = 1; 
        startKeepAlive();
        startUniversalInactivityMonitor(); // Starts silence clock for ALL pipelines!

        // 1. Set up Web Audio API context for capturing tab audio & playback
        audioContext = new AudioContext();
        if (audioContext.state === 'suspended') {
            audioContext.resume();
        }
        const source = audioContext.createMediaStreamSource(localStream);
        sourceGainNode = audioContext.createGain();
        sourceGainNode.gain.value = initialVolume;
        source.connect(sourceGainNode).connect(audioContext.destination);

        // 2. Resolve the active pipeline
        const configuredPipeline = await getActivePipelineFromBackground();
        let requestedPipeline = configuredPipeline || 'v4-soniox';

        // ──────────────────────────────────────────────────────────────
        // SUBTITLES-ONLY SMART SWITCH WITH ICELANDIC / FILIPINO EXCEPTION:
        // If Voice Replica (v3-qwen) is selected with Voice Mode OFF:
        // - If target language is Icelandic or Filipino: KEEP v3-qwen in text-only mode!
        // - For all other languages: Route as v4-soniox to save cost!
        // ──────────────────────────────────────────────────────────────
        if (requestedPipeline === 'v3-qwen' && !speechOn) {
            if (!isQwenTextOnlyException(toLanguage)) {
                requestedPipeline = 'v4-soniox';
            }
        }

        currentPipeline = requestedPipeline;
        // console.log("%c[Tellus Session] Active Pipeline selected: " + currentPipeline, "color: #00ffaa; font-weight: bold; font-size: 14px;");

        // Universal handler for server responses
        function handleServerSessionPackage(sessionData) {
            // 1. Sync User Plan universally across ALL pipelines
            if (sessionData.planId) {
                chrome.runtime.sendMessage({ action: 'syncUserPlan', planId: sessionData.planId }).catch(e => {});
            }

            // 2. Sync pipeline override if server rejected an unauthorized selection
            const isCostOptimizerActive = (configuredPipeline === 'v3-qwen' && !speechOn);
            if (sessionData.pipeline && !isCostOptimizerActive && sessionData.pipeline !== configuredPipeline) {
                chrome.runtime.sendMessage({ action: 'syncActivePipeline', pipeline: sessionData.pipeline }).catch(e => {});
            }

            // 3. Central check: If plan is not eligible or limit reached, enforce subtitles-only
            if (sessionData.speechAllowed === false) {
                handleDisallowSpeech(sessionData.tierCategory || sessionData.tier || 'not_eligible');
            }

            if (sessionData.is_legacy_subscriber !== undefined) {
                chrome.runtime.sendMessage({
                    action: 'syncLegacySubscriber',
                    isLegacySubscriber: Boolean(sessionData.is_legacy_subscriber)
                }).catch(e => {});
            }

            if (sessionData.ratingPromptStatus) {
                chrome.runtime.sendMessage({
                    action: 'syncRatingPromptStatusFromServer',
                    status: sessionData.ratingPromptStatus
                }).catch(() => {});
            }
        }

        // ====================================================================
        // PIPELINE 4: SONIOX REALTIME STT + TTS (v4-soniox)
        // ====================================================================
        if (currentPipeline === 'v4-soniox') {
            // console.log("[Soniox] Contacting Tellus-StartWebRTC for Soniox session...");
            const sessionResponse = await fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${idToken}`
                },
                body: JSON.stringify({
                    action: "start",
                    sessionId: activeSessionId,
                    fromLanguage: fromLanguage,
                    toLanguage: toLanguage,
                    pipeline: "v4-soniox",
                    speechOn: speechOn
                })
            });

            // If monthly quota is exhausted at start, pop up the limit dialog!
            // If voice replica has not been consented, pop up the consent dialog!
            if (sessionResponse.status === 403) {
                const errData = await sessionResponse.json().catch(() => ({}));
                chrome.runtime.sendMessage({ action: 'usageLimitReached' });
                stopSession('setup_error')
                return;
            }

            if (!sessionResponse.ok) {
                const errText = await sessionResponse.text();
                throw new Error(`Failed to start Soniox session: ${errText}`);
            }

            const sonioxData = await sessionResponse.json();
            // console.log("[Soniox] Session package received from server:", sonioxData);

            // SYNC USER PLAN IMMEDIATELY (Before early return!):
            if (sonioxData.planId) {
                chrome.runtime.sendMessage({ action: 'syncUserPlan', planId: sonioxData.planId }).catch(e => {});
            }

            handleServerSessionPackage(sonioxData);

            // Server-authoritative routing check: if server overrode to v3-qwen
            if (sonioxData.pipeline === 'v3-qwen') {
                currentPipeline = 'v3-qwen';
                await startQwenSession(sonioxData);
                return;
            }

            currentPipeline = 'v4-soniox';
            await startSonioxSession(sonioxData);
            return; // Done! Direct WebSocket streaming active.
        }
        
        // ====================================================================
        // PIPELINE 3: ALIBABA QWEN REALTIME (v3-qwen)
        // ====================================================================
        if (currentPipeline === 'v3-qwen') {
            // console.log("[Qwen] Contacting Tellus-StartWebRTC for Qwen session...");
            const sessionResponse = await fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${idToken}`
                },
                body: JSON.stringify({
                    action: "start",
                    sessionId: activeSessionId,
                    fromLanguage: fromLanguage,
                    toLanguage: toLanguage,
                    pipeline: "v3-qwen",
                    speechOn: speechOn
                })
            });

            // 1. Quota Check: ONLY triggers if user genuinely ran out of monthly seconds!
            if (sessionResponse.status === 403) {
                const errData = await sessionResponse.json().catch(() => ({}));
                
                if (errData.voiceReplicaConsentRequired) {
                    chrome.runtime.sendMessage({ action: 'voiceReplicaConsentRequired' });
                    stopSession('setup_error');
                    return;
                }

                chrome.runtime.sendMessage({ action: 'usageLimitReached' });
                stopSession('setup_error');
                return;
            }

            if (!sessionResponse.ok) {
                const errText = await sessionResponse.text();
                throw new Error(`Failed to start Qwen session: ${errText}`);
            }
            const qwenData = await sessionResponse.json();
            // console.log("[Qwen] Session package received from server:", qwenData);

            // 2. CONSENT CHECK: Intercept missing consent without triggering quota dialog!
            if (qwenData.voiceReplicaConsentRequired) {
                // console.log("[Qwen] Voice Replica consent required. Opening agreement modal...");
                chrome.runtime.sendMessage({ action: 'voiceReplicaConsentRequired' });
                stopSession('setup_error')
                return;
            }

            // SYNC USER PLAN IMMEDIATELY (Before early return!):
            if (qwenData.planId) {
                chrome.runtime.sendMessage({ action: 'syncUserPlan', planId: qwenData.planId }).catch(e => {});
            }

            handleServerSessionPackage(qwenData);

            // Server-authoritative routing check: if server overrode to v4-soniox
            if (qwenData.pipeline === 'v4-soniox') {
                currentPipeline = 'v4-soniox';
                await startSonioxSession(qwenData);
                return;
            }

            currentPipeline = 'v3-qwen';
            await startQwenSession(qwenData);
            return;
        }
        
        // ====================================================================
        // PIPELINES 1 & 2: OPENAI REALTIME / LEGACY (ONLY RUNS IF NOT QWEN OR SONIOX)
        // ====================================================================
        // 1. Connect to AWS Serverless Engine WS (For Translation, TTS & Subtitles)
        if (currentPipeline === 'legacy') {
            awsWs = new WebSocket(`wss://24p8907qug.execute-api.eu-west-1.amazonaws.com/production?idToken=${idToken}`);
            awsWs.onmessage = handleAwsWebSocketMessage;
            awsWs.onclose = (event) => { stopSession(); };
        }

        // 2. Prepare WebRTC Peer Connection
        pc = new RTCPeerConnection();

        // --- NEW: THE HTML AUDIO TO WEB AUDIO BRIDGE ---
        // 1. Clean up any leftover audio element from previous sessions
        if (ttsAudioElement) {
            ttsAudioElement.pause();
            ttsAudioElement.removeAttribute('src');
            ttsAudioElement.srcObject = null; // Clear WebRTC streams too
            ttsAudioElement.load();
        }
        // 2. Create the hidden HTML player
        ttsAudioElement = new Audio();
        // 3. Bridge it into the Web Audio API
        ttsMediaSourceNode = audioContext.createMediaElementSource(ttsAudioElement);

        // 4. NEW: OpenAI Audio Amplifier
        const ttsGainNode = audioContext.createGain();
        ttsGainNode.gain.value = 1.0; // Normal, natural volume (0 dB boost)
        ttsAudioElement.volume = 1.0;
        // Connect Source -> Amplifier -> Speakers
        ttsMediaSourceNode.connect(ttsGainNode);
        ttsGainNode.connect(audioContext.destination);

        // // 4. OLD: Connect it directly to destination so TTS plays at 100% volume
        // ttsMediaSourceNode.connect(audioContext.destination); 
        // ------------------------------------------------

        // --- OFFSCREEN ANTI-CRASH HACK ---
        // Generates an indiscernibly quiet frequency to force Chrome to keep the document alive
        const silentOsc = audioContext.createOscillator();
        const silentGain = audioContext.createGain();
        silentGain.gain.value = 0.001; 
        silentOsc.connect(silentGain);
        silentGain.connect(audioContext.destination);
        silentOsc.start();
        // ------------------------------------------------

        const audioMonitorStream = localStream.clone(); 
        audioMonitor = new AudioMonitor(audioMonitorStream, (newThreshold) => {
            const roundedDuration = Math.round(newThreshold);
            if (openAiDc && openAiDc.readyState === 'open' && !speechOn) {
                // VAD adjustments are only used in legacy transcription
                openAiDc.send(JSON.stringify({
                    type: "session.update",
                    session: {
                        type: "transcription",
                        audio: {
                            input: {
                                turn_detection: {
                                    type: "server_vad",
                                    silence_duration_ms: roundedDuration
                                }
                            }
                        }
                    }
                }));
            }
        });
        audioMonitor.start();

        const track = localStream.getAudioTracks()[0];
        pc.addTrack(track, localStream); 

        // NEW: Handle incoming V2 WebRTC Audio Track
        pc.ontrack = (event) => {
            if (currentPipeline === 'v2-translation' && ttsAudioElement) {
                // Wake up audio context if suspended
                if (audioContext && audioContext.state === 'suspended') {
                    audioContext.resume();
                }
                ttsAudioElement.srcObject = event.streams[0];
                ttsAudioElement.playbackRate = 1.0; // CRITICAL: Live WebRTC streams freeze if speed !== 1.0
                ttsAudioElement.play().catch(e => {
                    // console.error("V2 Audio Play Error", e)    
                });
            }
        };

        openAiDc = pc.createDataChannel("oai-events");
        openAiDc.addEventListener("message", handleOpenAiMessage);

        // 3. Create the SDP Offer LOCALLY
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        // 4. Send the SDP Offer to AWS Lambda (Unified Interface)
        // POST to new WebRTC endpoint with pipeline parameters
        const sdpResponse = await fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
            method: "POST",
            headers: { 
                "Content-Type": "application/json",
                "Authorization": `Bearer ${idToken}` 
            },
            body: JSON.stringify({ 
                action: "start",
                sessionId: activeSessionId,
                sdp: offer.sdp,
                fromLanguage: fromLanguage,
                toLanguage: toLanguage, // Needed for V2
                pipeline: currentPipeline,      // Instructs Lambda which architecture to use
                speechOn: speechOn
            }) 
        });

        // If monthly quota is exhausted at start, pop up the limit dialog!
        if (sdpResponse.status === 403) {
            chrome.runtime.sendMessage({ action: 'usageLimitReached' });
            stopSession('setup_error')
            return;
        }

        if (!sdpResponse.ok) throw new Error("Failed to start secure WebRTC session");
        
        // Lambda handles everything and returns the final Answer!
        const sessionData = await sdpResponse.json();
        const { sdpAnswer, callId, leaseSeconds, transcriptionModels } = sessionData;

        // PLAN SYNC:
        if (sessionData.planId) {
            chrome.runtime.sendMessage({
                action: 'syncUserPlan',
                planId: sessionData.planId
            }).catch(e => {});
        }

        handleServerSessionPackage(sessionData);

        // SERVER IS THE SOLE AUTHORITY:
        currentPipeline = sessionData.pipeline || "legacy";
        // console.log(`%c[Authorized Pipeline]: ${currentPipeline} | Plan: ${sessionData.planId || 'unknown'}`, "color: #00ffaa; font-weight: bold; font-size: 14px;");
        
        activeCallId = callId; 
        availableTranscriptionModels = transcriptionModels || ["gpt-4o-mini-transcribe"];
        currentTranscriptionModelIndex = 0;

        // 5. Connect directly to OpenAI with the Server's Answer
        const answer = { type: "answer", sdp: sdpAnswer };
        await pc.setRemoteDescription(answer);

        // 6. Schedule a Hot-Swap just before the dynamic lease expires
        // (Subtract 30 seconds as a safety buffer before the backend hangs us up!)
        // const refreshBufferMs = (leaseSeconds - 30) * 1000;
        // startKeyRefreshTimer(refreshBufferMs);
        /**
         * Put in an if statement instead and checking it is bigger than 45 seconds because:
         * 
         * If a user has 20 seconds left on their usage limit, (20 - 30) * 1000 = -10,000. In 
         *  JavaScript, setTimeout treats negative numbers as 0. This would cause your extension 
         *  to instantly and repeatedly request new WebRTC sessions in an infinite loop until 
         *  the balance hit zero.
         * The fix the other AI proposed is mathematically perfect. If the user has less than 
         *  45 seconds left, we shouldn't bother scheduling a refresh. We just let the session 
         *  run its natural course until the backend auditor hangs them up.
         * 
         * The "Low Balance" Hot-Swap Loop (Client-Side)
         * In Tellus-StartWebRTC, if a user only has 20 seconds left on their limit, 
         *  DEPOSIT_SECONDS will be 20.
         * In offscreen.js, you calculate const refreshBufferMs = (leaseSeconds - 30) * 1000;. 
         *  If leaseSeconds is 20, the buffer is -10,000 ms. setTimeout treats negative numbers 
         *  as 0, meaning it will instantly trigger an infinite hot-swap loop.
         * 
         * Hence: Check if leaseSeconds is less than 45. If it is, do not start the refresh timer. 
         *  The user's balance will run out, and the SidebandAuditor will automatically hang 
         *  up the call when the time is up.
         */
        if (leaseSeconds > 45) {
            const refreshBufferMs = (leaseSeconds - 30) * 1000;
            startKeyRefreshTimer(refreshBufferMs);
        }
        
        chrome.runtime.sendMessage({ action: 'translation-ready' });
    } catch (err) {
        // console.error("Session setup failed:", err);
        chrome.runtime.sendMessage({ action: 'sessionSetupFailed' });
        stopSession('setup_error')
    }
}

// --- Handle Direct OpenAI Events ---
function handleOpenAiMessage(event) {
    try {
        const msg = JSON.parse(event.data);
        const itemId = msg.item_id;

        // Error Handling & Rate Limit Fallback
        if (msg.type === "error") {
            const errorCode = msg.error?.code;

            // IGNORE HARMLESS RACE CONDITIONS
            if (errorCode === "input_audio_buffer_commit_empty") {
                return;
            }

            // Stringify the error so Chrome DevTools prints it clearly!
            // console.error("[OpenAI API Error]:", JSON.stringify(msg.error, null, 2)); 

            if (errorCode === 'rate_limit_exceeded') {
                // console.warn(`[Resilience] Rate limit exceeded for transcription. Attempting fallback...`);
                handleTranscriptionFallback();
            } else {
                // FATAL ERROR: Gracefully notify the UI and shut down the session
                chrome.runtime.sendMessage({ action: 'openAiError_ServerShutdown' });
                stopSession();
                // console.error(`[OpenAI Error]: ${msg.error?.message}`);
            }
            return;
        }

        if (msg.type === "conversation.item.input_audio_transcription.completed" || msg.type === "input_audio_buffer.speech_started" || msg.type === "session.output_transcript.delta") {
            recordTranslationActivity();
        }

        if (msg.type === "transcription_session.updated") {
            // console.log(`[Server] Transcription session updated: "${JSON.stringify(msg.session, null, 2)}"`);
        }

        // ==========================================
        // V2 ARCHITECTURE: REALTIME TRANSLATION
        // ==========================================
        if (currentPipeline === 'v2-translation') {
            if (msg.type === "session.output_transcript.delta") {
                v2CurrentSubtitle += (msg.delta || "");
                processV2Subtitles();
            }
            if (msg.type === "session.input_transcript.delta") {
                v2CurrentInput += (msg.delta || "");
                processV2Subtitles();
            }
            return; 
        }

        // ==========================================
        // LEGACY ARCHITECTURE: TRANSCRIPTION (S2T+T2T)
        // ==========================================
        // 1. OpenAI detected the start of speech
        if (msg.type === "input_audio_buffer.speech_started") {
            if (itemId) {
                seenStartedIds.add(itemId); // Can this be removed? Is it even used for anything?
                subtitleOnlyDuration[`${itemId}`] = { startTime: Date.now() };
            }
            lastSpeechStartedTime = Date.now();
            if (flushTimer) {
                clearTimeout(flushTimer); 
                flushTimer = null; 
            }

            // // --- NEW: GUARANTEED 5-SECOND MAXIMUM TURN ---
            // if (forceCommitTimer) clearTimeout(forceCommitTimer);
            // forceCommitTimer = setTimeout(() => {
            //     forceCommitAudio();
            // }, FORCE_COMMIT_TIMER); // Forces a commit exactly 5 seconds after speech starts
        }

        // 2. OpenAI detected the end of speech
        if (msg.type === "input_audio_buffer.speech_stopped") {
            if (itemId && subtitleOnlyDuration[`${itemId}`]) {
                subtitleOnlyDuration[`${itemId}`].endTime = Date.now();
                if (subtitleOnlyDuration[`${itemId}`].startTime) {
                    subtitleOnlyDuration[`${itemId}`].duration = (subtitleOnlyDuration[`${itemId}`].endTime - subtitleOnlyDuration[`${itemId}`].startTime) / 1000;   
                }
            }
            lastSpeechStartedTime = 0;

            // // Clear the 5-second timer because they stopped talking naturally!
            // if (forceCommitTimer) {
            //     clearTimeout(forceCommitTimer);
            //     forceCommitTimer = null;
            // }

            if (flushTimer) clearTimeout(flushTimer);
            flushTimer = setTimeout(() => { 
                flushBufferedContent(); 
            }, BUFFERED_WORDS_FLUSH_TIMEOUT_MS);
        }

        // 3. OpenAI successfully generated a transcript!
        if (msg.type === "conversation.item.input_audio_transcription.completed") {
            const transcript = msg.transcript || "";
            
            if (!subtitleOnlyDuration[`${itemId}`]) subtitleOnlyDuration[`${itemId}`] = {};
            if (!subtitleOnlyDuration[`${itemId}`].duration) {
                subtitleOnlyDuration[`${itemId}`].duration = isLogographic(transcript) ? transcript.length / (14.75 / 4.17) : transcript.length / 14.75;
            }

            const s2tUsage = msg.usage || { input_tokens: 0, output_tokens: 0 };
            const duration = subtitleOnlyDuration[`${itemId}`].duration;
            
            if (transcript && transcript.trim()) {
                // THE DUAL-PATH ROUTER FOR LEGACY:
                if (speechOn) {
                    // Path B: Voice Mode (TTS Generation + Synced Subtitles)
                    ttsTranscriptQueue.push({ text: transcript, s2tUsage: s2tUsage, duration: duration });
                    processTtsTranscriptQueue();
                } else {
                    // Path A: Subtitles-Only Mode
                    subtitleTranscriptQueue.push({ text: transcript, s2tUsage: s2tUsage, duration: duration });
                    processSubtitleTranscriptQueue();
                }
            }
        }
    } catch (e) {
        // console.error("Error parsing OpenAI message:", e);
    }
}

function handleTranscriptionFallback() {
    if (currentTranscriptionModelIndex >= availableTranscriptionModels.length - 1) return;
    currentTranscriptionModelIndex++;
    initiateKeyRefresh(currentTranscriptionModelIndex);
}

// --------------------------------------------------------------------
// PATH A: SUBTITLE-ONLY PRE-TRANSLATION BUFFER
// --------------------------------------------------------------------
function processSubtitleTranscriptQueue() {
    if (isProcessingSubtitleTranscript || subtitleTranscriptQueue.length === 0) return;
    isProcessingSubtitleTranscript = true;

    const item = subtitleTranscriptQueue.shift();
    const sentence = item.text.trim();
    const d = item.duration;

    const isShort = (!isLogographic(sentence) && (sentence.split(' ').length === 1 || sentence.length < 12)) || (isLogographic(sentence) && sentence.length === 1);

    if (subtitleShortBuffer.length > 0) {
        const combinedText = [...subtitleShortBuffer, sentence].join(' ');
        const combinedDuration = subtitleDurationBuffer.reduce((acc, num) => acc + num, 0) + d;
        
        if (combinedText.length > 50) {
            sendToLambdaForTranslation(combinedText, combinedDuration, "subtitle");
            subtitleShortBuffer = [];
            subtitleDurationBuffer = [];
        } else if (isShort) {
            subtitleShortBuffer.push(sentence);
            subtitleDurationBuffer.push(d);
            
            // Check if user is still speaking
            if (lastSpeechStartedTime === 0) { // Not speaking
                subtitleSpeechStartTimeout = setTimeout(() => {
                    const finalText = subtitleShortBuffer.join(' ');
                    const finalDur = subtitleDurationBuffer.reduce((acc, num) => acc + num, 0);
                    sendToLambdaForTranslation(finalText, finalDur, "subtitle");
                    subtitleShortBuffer = [];
                    subtitleDurationBuffer = [];
                }, 1000);
            }
        } else {
            sendToLambdaForTranslation(combinedText, combinedDuration, "subtitle");
            subtitleShortBuffer = [];
            subtitleDurationBuffer = [];
        }
    } else {
        if (!isShort) {
            sendToLambdaForTranslation(sentence, d, "subtitle");
        } else {
            subtitleShortBuffer.push(sentence);
            subtitleDurationBuffer.push(d);
            
            if (lastSpeechStartedTime === 0) { // Not speaking
                subtitleSpeechStartTimeout = setTimeout(() => {
                    const finalText = subtitleShortBuffer.join(' ');
                    const finalDur = subtitleDurationBuffer.reduce((acc, num) => acc + num, 0);
                    sendToLambdaForTranslation(finalText, finalDur, "subtitle");
                    subtitleShortBuffer = [];
                    subtitleDurationBuffer = [];
                    subtitleSpeechStartTimeout = null;
                }, 1000);
            }
        }
    }

    isProcessingSubtitleTranscript = false;
    processSubtitleTranscriptQueue();
}

// --------------------------------------------------------------------
// PATH B: TTS PRE-TRANSLATION BUFFER
// --------------------------------------------------------------------
function processTtsTranscriptQueue() {
    if (isProcessingTtsTranscript || ttsTranscriptQueue.length === 0) return;
    isProcessingTtsTranscript = true;

    const newChunk = ttsTranscriptQueue.shift();
    const combinedTranscript = (ttsPendingFragment.text || '') + (ttsPendingFragment.text ? ' ' : '') + newChunk.text.trim();
    const combinedDuration = (ttsPendingFragment.duration || 0) + newChunk.duration;

    const wordCount = combinedTranscript.split(/\s+/).filter(Boolean).length;
    const hasPunctuation = /[.!?]$/.test(combinedTranscript);
    const SHORT_TRANSCRIPT_WORD_THRESHOLD = 3;

    if (wordCount <= SHORT_TRANSCRIPT_WORD_THRESHOLD && !hasPunctuation) {
        ttsPendingFragment = { text: combinedTranscript, duration: combinedDuration };
    } else {
        ttsPendingFragment = {};
        // Send to Lambda, tagging it as the TTS pipeline!
        sendToLambdaForTranslation(combinedTranscript, combinedDuration, "tts");
    }

    isProcessingTtsTranscript = false;
    processTtsTranscriptQueue(); 
}

// ──────────────────────────────────────────────────────────────────────
//  TRANSCRIPT PROCESSING (Local buffering before Translation)
// ──────────────────────────────────────────────────────────────────────
function flushBufferedContent() {
    flushTimer = null;
    
    // 1. Flush PATH A: Subtitle Pre-buffer
    if (subtitleShortBuffer.length > 0) {
        const finalText = subtitleShortBuffer.join(' ');
        const finalDur = subtitleDurationBuffer.reduce((acc, num) => acc + num, 0);
        sendToLambdaForTranslation(finalText, finalDur, "subtitle");
        subtitleShortBuffer = [];
        subtitleDurationBuffer = [];
        if (subtitleSpeechStartTimeout) {
            clearTimeout(subtitleSpeechStartTimeout);
            subtitleSpeechStartTimeout = null;
        }
    }

    // 2. Flush PATH B: TTS Pre-buffer
    if (ttsPendingFragment && ttsPendingFragment.text) {
        const fragmentToProcess = ttsPendingFragment;
        ttsPendingFragment = {};
        sendToLambdaForTranslation(fragmentToProcess.text, fragmentToProcess.duration, "tts");
    }

    // 3. Flush PATH B: TTS Post-Translation Fragment (Robust Sentence Logic)
    if (speechOn && pendingSentenceFragment) {
        const sentenceToProcess = pendingSentenceFragment;
        pendingSentenceFragment = '';
        
        // Push the OBJECT, not just the string, so we maintain the transcript context!
        ttsSentenceBuffer.push({
            text: sentenceToProcess, 
            transcript: ttsPendingOriginalTranscript 
        });
        
        ttsPendingOriginalTranscript = ''; // Reset the transcript accumulator
        processTtsBuffer();
    }
}

// ──────────────────────────────────────────────────────────────────────
//  DISPATCHERS TO AWS LAMBDA
// ──────────────────────────────────────────────────────────────────────
function sendToLambdaForTranslation(text, duration, pipeline) {
    if (typeof text !== 'string' || !text.trim() || !awsWs || awsWs.readyState !== WebSocket.OPEN) return;

    const payload = {
        action: "translate_transcript", 
        translationId: currentTranslationId++,
        transcript: text,
        context: translationContext,  // Send the last 5 translations
        toLanguage: toLanguage,
        duration: duration,
        pipeline: pipeline
    };
    awsWs.send(JSON.stringify(payload));
}

function sendToLambdaForTts(text, originalTranscript) {
    if (typeof text !== 'string' || !text.trim() || !awsWs || awsWs.readyState !== WebSocket.OPEN) return;

    const payload = {
        action: "generate_tts",
        ttsId: currentTtsId++,
        transcript: text, 
        originalTranscript: originalTranscript || "",
        voice: translationVoice
    };
    awsWs.send(JSON.stringify(payload));
}

// ──────────────────────────────────────────────────────────────────────
//  INCOMING MESSAGES FROM AWS LAMBDA
// ──────────────────────────────────────────────────────────────────────
function handleAwsWebSocketMessage(event) {
    // All messages from AWS are now guaranteed to be JSON strings!
    try {
        const data = JSON.parse(event.data);

        // A. Translation Completed
        if (data.type === 'translation_result') {
            pendingTranslationsBuffer.set(data.translationId, data);
            processOrderedTranslations();
        } 
        
        // B. TTS Audio Assembly (Base64 JSON approach)
        else if (data.type === 'start-translation') {
            currentAssemblingAudio = { 
                ttsId: data.ttsId,
                text: data.text, 
                base64Chunks: []
            };
        } 
        else if (data.type === 'audio-chunk') {
            if (currentAssemblingAudio) {
                currentAssemblingAudio.base64Chunks.push(data.chunk);
            }
        }
        else if (data.type === 'end-translation') { 
            if (currentAssemblingAudio) { 
                const tid = currentAssemblingAudio.ttsId;
                const text = currentAssemblingAudio.text;

                // PULL THE ORIGINAL TRANSCRIPT FROM THE MAP
                const originalTranscript = ttsIdToTranscriptMap.get(tid) || "";
                ttsIdToTranscriptMap.delete(tid); // Clean up memory


                // 1. Join all base64 string chunks together
                const fullBase64 = currentAssemblingAudio.base64Chunks.join('');
                
                // 2. Decode the base64 string into a binary string
                const binaryString = atob(fullBase64);
                
                // 3. Convert the binary string into a true ArrayBuffer
                const len = binaryString.length;
                const bytes = new Uint8Array(len);
                for (let i = 0; i < len; i++) {
                    bytes[i] = binaryString.charCodeAt(i);
                }
                
                // 4. Send the perfectly reassembled audio to the queue!
                // Add the transcript to the buffer!
                pendingTtsBuffer.set(tid, { audioData: bytes.buffer, text: text, transcript: originalTranscript });
                processOrderedTts(); 
            }
            currentAssemblingAudio = null; 
        } 
        
        // C. Admin Messages
        else if (data.type === 'usage-limit-reached') {
            chrome.runtime.sendMessage({ action: 'usageLimitReached' }); 
            stopSession(); 
        }
        else if (data.type === 'doNotAllowSpeech') {
            chrome.runtime.sendMessage({ action: 'doNotAllowSpeech', freeTierUsageStop: data.freeTierUsageStop, tier: data.tier }); 
        }
    } catch (e) {
        // If it's not JSON, or something fails parsing, we safely ignore it.
        // console.error("Error parsing AWS WebSocket message", e);
    }
}

// ──────────────────────────────────────────────────────────────────────
//  PIPELINE 1: ORDERED TRANSLATIONS (Handles Context, Subtitles, Robust Logic)
// ──────────────────────────────────────────────────────────────────────
function processOrderedTranslations() {
    const item = pendingTranslationsBuffer.get(expectedTranslationId);
    
    if (!item) {
        if (pendingTranslationsBuffer.size > 0 && !translationOrderingTimeout) {
            translationOrderingTimeout = setTimeout(() => {
                const availableIds = Array.from(pendingTranslationsBuffer.keys()).sort((a, b) => a - b);
                const nextAvailableId = availableIds.find(id => id > expectedTranslationId);
                if (nextAvailableId !== undefined) {
                    expectedTranslationId = nextAvailableId; 
                    processOrderedTranslations(); 
                }
            }, ORDERING_TIMEOUT_MS);
        }
        return;
    }

    if (translationOrderingTimeout) {
        clearTimeout(translationOrderingTimeout);
        translationOrderingTimeout = null;
    }

    pendingTranslationsBuffer.delete(expectedTranslationId);

    // 1. Keep context updated sequentially (BOTH PATHS NEED THIS)
    if (item.transcript && item.translation) {
        translationContext.push({ transcript: item.transcript, translation: item.translation });
        if (translationContext.length > CONTEXT_SIZE) {
            translationContext.shift(); 
        }

        // Send to History UI (We do this for both paths so history is always 100% complete)
        // ONLY send to history instantly if it is the SUBTITLE pipeline!
        // (If it is TTS, we wait until the audio plays!)
        if (item.pipeline === "subtitle") {
            chrome.runtime.sendMessage({
                action: 'forwardHistorySubtitles',
                translation: item.translation,
                transcript: item.transcript
            });
        }
    }

    // 2. TRUE DUAL-PATH POST-TRANSLATION ROUTING
    if (item.pipeline === "subtitle") {
        // PATH A (Speech OFF): Send straight to on-screen UI
        normalSubtitleOnlyQueue.push({
            translation: item.translation, 
            duration: item.transcriptDuration
        });
        processSubtitleOnlyQueue();
    } else if (item.pipeline === "tts") {
        // PATH B (Speech ON): Send to Robust Sentence Logic BEFORE generating audio
        if (speechOn) {
            // Buffer it through Robust Logic
            executeRobustSentenceLogic(item.translation, item.transcript);
        } else {
            // GRACEFUL TRANSITION: User turned off speech while this translation was in-flight!
            // Instantly dump it to the UI so it isn't lost.
            pushToSubtitleUI(item.translation, item.transcript);
        }
    }

    expectedTranslationId++;
    processOrderedTranslations(); 
}

// --- Robust Sentence Completion Logic (Adapted for Client) ---
function executeRobustSentenceLogic(translation, transcript) {
    if (!translation || typeof translation !== 'string') return;
    // Accumulate the original transcript for this block
    if (transcript) {
        ttsPendingOriginalTranscript += (ttsPendingOriginalTranscript ? ' ' : '') + transcript;
    }

    const combinedText = (pendingSentenceFragment + ' ' + translation).trim();
    const { sentenceEnders, isSpaceSeparated } = determineSentenceEnders(translation);
    const allPotentialSentences = splitIntoSentences(combinedText, sentenceEnders);

    if (allPotentialSentences.length === 0) {
        pendingSentenceFragment = '';
        return;
    }

    const completeSentences = allPotentialSentences.slice(0, -1);
    const lastFragment = allPotentialSentences[allPotentialSentences.length - 1];
    let sentencesForTTS = [...completeSentences];

    const isLastFragmentComplete = sentenceEnders.test(lastFragment.slice(-1));

    if (isLastFragmentComplete) {
        sentencesForTTS.push(lastFragment);
        pendingSentenceFragment = '';
    } else {
        if (isSpaceSeparated) {
            const wordCount = lastFragment.split(/\s+/).filter(Boolean).length;
            const LONG_SENTENCE_WORD_THRESHOLD = 8;
            if (wordCount >= LONG_SENTENCE_WORD_THRESHOLD) {
                const lastCommaIndex = lastFragment.lastIndexOf(',');
                if (lastCommaIndex > -1) {
                    const chunkToSend = lastFragment.substring(0, lastCommaIndex + 1);
                    const remainingFragment = lastFragment.substring(lastCommaIndex + 1).trim();
                    sentencesForTTS.push(chunkToSend);
                    pendingSentenceFragment = remainingFragment;
                } else {
                    sentencesForTTS.push(lastFragment);
                    pendingSentenceFragment = '';
                }
            } else {
                pendingSentenceFragment = lastFragment;
            }
        } else {
            const charCount = lastFragment.length;
            const LONG_SENTENCE_CHAR_THRESHOLD = 10;
            if (charCount >= LONG_SENTENCE_CHAR_THRESHOLD) {
                sentencesForTTS.push(lastFragment);
                pendingSentenceFragment = '';
            } else {
                pendingSentenceFragment = lastFragment;
            }
        }
    }

    if (sentencesForTTS.length > 0) {
        // Attach the accumulated original transcript to the first sentence in this batch
        const transcriptToAttach = ttsPendingOriginalTranscript.trim();
        ttsPendingOriginalTranscript = '';
        const objectsToPush = sentencesForTTS.map((s, i) => ({
            text: s,
            transcript: i === 0 ? transcriptToAttach : "" // Only attach to the first so we don't duplicate history
        }));

        const wasEmpty = ttsSentenceBuffer.length === 0;
        ttsSentenceBuffer.push(...objectsToPush);
        if (wasEmpty) {
            if (ttsSentenceBufferTimer) clearTimeout(ttsSentenceBufferTimer);
            ttsSentenceBufferTimer = setTimeout(processTtsBuffer, 200);
        }
    }
}

function processTtsBuffer() {
    if (ttsSentenceBuffer.length > 0) {
        const combinedText = ttsSentenceBuffer.map(o => o.text).join(' ');
        const combinedTranscript = ttsSentenceBuffer.map(o => o.transcript).filter(Boolean).join(' ');

        ttsSentenceBuffer =[];

        // SYNC MAP: Save the original transcript under this TTS ID!
        ttsIdToTranscriptMap.set(currentTtsId, combinedTranscript);
        
        sendToLambdaForTts(combinedText, combinedTranscript);
    }
}

// ──────────────────────────────────────────────────────────────────────
//  PIPELINE 2: ORDERED TTS AUDIO (Plays Synced Audio/Subtitles)
// ──────────────────────────────────────────────────────────────────────
function processOrderedTts() {
    const item = pendingTtsBuffer.get(expectedTtsId);
    
    if (!item) {
        if (pendingTtsBuffer.size > 0 && !ttsOrderingTimeout) {
            ttsOrderingTimeout = setTimeout(() => {
                const availableIds = Array.from(pendingTtsBuffer.keys()).sort((a, b) => a - b);
                const nextAvailableId = availableIds.find(id => id > expectedTtsId);
                if (nextAvailableId !== undefined) {
                    expectedTtsId = nextAvailableId;
                    processOrderedTts();
                }
            }, ORDERING_TIMEOUT_MS);
        }
        return;
    }

    if (ttsOrderingTimeout) {
        clearTimeout(ttsOrderingTimeout);
        ttsOrderingTimeout = null;
    }

    pendingTtsBuffer.delete(expectedTtsId);

    if (!speechOn) {
        // GRACEFUL TRANSITION: User turned off speech while Audio was assembling!
        // Skip audio, just dump the text to the UI gracefully!
        pushToSubtitleUI(item.text, item.transcript);

        expectedTtsId++;
        processOrderedTts();

        return;
    }

    // Include transcript in the final audio queue
    audioQueue.push({
        audioData: item.audioData,
        text: item.text,         // This is the EXACT text generated from the robust logic
        transcript: item.transcript,
        messageId: expectedTtsId 
    });
    processAudioQueue();

    expectedTtsId++;
    processOrderedTts(); 
}

// ──────────────────────────────────────────────────────────────────────
//  OPENAI CONNECTION REFRESH & CLEANUP
// ──────────────────────────────────────────────────────────────────────
function startKeyRefreshTimer(refreshDelayMs) {
    if (keyRefreshTimer) clearTimeout(keyRefreshTimer);
    
    // Fallback to 13.5 minutes if an explicit time isn't passed
    const safeDelay = refreshDelayMs > 0 ? refreshDelayMs : SERVER_FORCED_REFRESH_MS; 
    
    keyRefreshTimer = setTimeout(() => { initiateKeyRefresh(); }, safeDelay);
}

async function initiateKeyRefresh(fallbackIndex = 0, forcePipelineSwap = false) {
    if (currentPipeline === 'v3-qwen') return; // Qwen uses WebSocket lease refresh (Phase 5), bypass OpenAI WebRTC
    if (!currentIdToken || !localStream) return;

    try {
        const pendingPc = new RTCPeerConnection();
        const track = localStream.getAudioTracks()[0];
        pendingPc.addTrack(track, localStream);

        const pendingOpenAiDc = pendingPc.createDataChannel("oai-events");
        pendingOpenAiDc.addEventListener("message", handleOpenAiMessage);

        // Preserve explicit legacy configuration if selected!
        if (currentPipeline !== 'legacy') {
            currentPipeline = speechOn ? 'v2-translation' : 'legacy';
        }

        // Bind incoming audio for V2
        pendingPc.ontrack = (event) => {
            if (currentPipeline === 'v2-translation' && ttsAudioElement) {
                // Wake up audio context if suspended
                if (audioContext && audioContext.state === 'suspended') {
                    audioContext.resume();
                }
                ttsAudioElement.srcObject = event.streams[0];
                ttsAudioElement.playbackRate = 1.0; // CRITICAL: Live WebRTC streams freeze if speed !== 1.0
                ttsAudioElement.play().catch(e => {
                    // console.error("V2 Audio Play Error", e)
                });
            }
        };

        const offer = await pendingPc.createOffer();
        await pendingPc.setLocalDescription(offer);

        // ONE single fetch to the new Unified Interface Endpoint
        const sdpResponse = await fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${currentIdToken}` },
            body: JSON.stringify({ 
                sdp: offer.sdp,
                fallbackIndex: fallbackIndex,
                fromLanguage: fromLanguage,
                toLanguage: toLanguage, // Needed for V2
                pipeline: currentPipeline      // Instructs Lambda which architecture to use
            }) 
        });

        if (!sdpResponse.ok) throw new Error("Pending Secure SDP failed");

        // Extract the exact same details as startSession
        const { sdpAnswer, callId, leaseSeconds } = await sdpResponse.json();

        const answer = { type: "answer", sdp: sdpAnswer };
        await pendingPc.setRemoteDescription(answer);

        const oldCallId = activeCallId;

        // Perform the Hot-Swap
        const oldPc = pc;
        pc = pendingPc;
        openAiDc = pendingOpenAiDc;
        activeCallId = callId; 

        // KILL GHOST SESSIONS!
        if (oldCallId) {
            hangupOpenAiCall(oldCallId);
        }

        // If transitioning away from V2, clear the old srcObject
        if (ttsAudioElement && !speechOn) {
            ttsAudioElement.srcObject = null;
        }

        setTimeout(() => { if (oldPc) oldPc.close(); }, 3000);
        
        // Restart the timer for the next cycle using the new lease time
        // const refreshBufferMs = (leaseSeconds - 30) * 1000;
        // startKeyRefreshTimer(refreshBufferMs);
        /**
         * Put in an if statement instead and checking it is bigger than 45 seconds because:
         * 
         * [Read detailed note in startSession, that has the same if statement implemented.]
         */
        if (leaseSeconds > 45) {
            const refreshBufferMs = (leaseSeconds - 30) * 1000;
            startKeyRefreshTimer(refreshBufferMs);
        }

    } catch (error) {
        // console.error("[Refresh] Failed to hot-swap WebRTC connection:", error);
        keyRefreshTimer = setTimeout(() => initiateKeyRefresh(fallbackIndex), 60 * 1000);
    }
}

function updateTokens(tokens) {
    if (tokens && tokens.idToken) {
        currentIdToken = tokens.idToken;
        // console.log("[Auth] Successfully updated offscreen currentIdToken with fresh token.");
    }
    if (awsWs && awsWs.readyState === WebSocket.OPEN) {
        awsWs.send(JSON.stringify({ action: 'updateTokens', idToken: tokens.idToken, accessToken: tokens.accessToken }));
    }
}

// --- STOP/CLEANUP SESSION ---
async function stopSession(reason = 'user_stop') {
    if (isStoppingSession) return;
    isStoppingSession = true;
    isSessionRunning = false;

    const sessionIdToClose = activeSessionId;
    const tokenToClose = currentIdToken;
    activeSessionId = null;

    stopBHeartbeat();
    stopUniversalInactivityMonitor();
    UnifiedOverlayManager.reset();
    stopSonioxSession();
    if (qwenRenewalTimer) { clearTimeout(qwenRenewalTimer); qwenRenewalTimer = null; }
    isQwenRenewing = false;
    stopQwenAudio();
    stopQwenAudioIngestion();
    resetLegacyState();
    if (qwenWs) {
        if (qwenWs.readyState === WebSocket.OPEN) {
            try { qwenWs.send(JSON.stringify({ type: "session.finish" })); } catch (e) {}
            qwenWs.close();
        }
        qwenWs = null;
    }
    chrome.runtime.sendMessage({ action: 'clearQwenAuthRule' }).catch(() => {});
    if (activeCallId) {
        hangupOpenAiCall(activeCallId);
        activeCallId = null;
    }
    stopKeepAlive();
    if (audioMonitor) { audioMonitor.stop(); audioMonitor = null; }
    if (ttsAudioElement) {
        ttsAudioElement.pause();
        ttsAudioElement.removeAttribute('src');
        ttsAudioElement.load();
        ttsAudioElement = null;
    }
    if (awsWs && awsWs.readyState === WebSocket.OPEN) awsWs.close();
    if (iceRefreshTimer) { clearInterval(iceRefreshTimer); iceRefreshTimer = null; }
    if (pc) { pc.close(); pc = null; }
    if (localStream) localStream.getTracks().forEach(track => track.stop());
    if (heldStream) heldStream.getTracks().forEach(track => track.stop());
    heldStream = null;
    if (audioContext && audioContext.state !== 'closed') audioContext.close();
    audioQueue = [];
    isPlaying = false;
    if (keyRefreshTimer) {
        clearTimeout(keyRefreshTimer);
        keyRefreshTimer = null;
    }
    currentIdToken = null;
    if (openAiDc) openAiDc = null;

    // Flush exact final active seconds before closing offscreen document
    await sendSessionStopFlush(sessionIdToClose, tokenToClose, reason);
    chrome.runtime.sendMessage({ action: 'activeSessionStopped', sessionId: sessionIdToClose }).catch(() => {});
    window.close();
}

// ──────────────────────────────────────────────────────────────────────
//  MESSAGE LISTENERS 
// ──────────────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener(async (msg, sender, sendResponse) => {
    if (msg.action === 'captureAndHold') {
        try {
            heldStream = await navigator.mediaDevices.getUserMedia({
                audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: msg.streamId } }
            });
            // Check if tokens were already waiting for the stream
            if (pendingTokens) {
                startSession(heldStream, pendingTokens);
                pendingTokens = null;
            }
        } catch (err) { chrome.runtime.sendMessage({ action: 'sessionSetupFailed' }); }
    }
    else if (msg.action === 'startSessionWithTokens') {
        // --- Never allow startSession to run twice ---
        if (isSessionRunning) {
            updateTokens(msg.tokens);
            return;
        }

        // Step 2: Tokens have arrived
        if (heldStream) {
            // Stream is already ready, start immediately
            startSession(heldStream, msg.tokens);
        } else {
            // Stream is still loading (getUserMedia is slow). Store tokens and wait.
            pendingTokens = msg.tokens;
        }
    }
    else if (msg.action === 'updateTokensOffscreenCapture') {
        updateTokens(msg.tokens);
    } 
    else if (msg.action === 'stopOffscreenCapture') {

        stopSession();
    }
    else if (msg.action === 'switchPipeline') {
        switchPipeline(msg.pipeline);
    }
    else if (msg.action === 'setVolume') {
        if (sourceGainNode) { setVolume = msg.volume; sourceGainNode.gain.value = msg.volume; }
    }
    else if (msg.action === 'setSpeed') {
        uiSpeed = msg.speed;
        speedFactor = uiSpeed * 1.15; // Apply the backend multiplier math!

        // Instantly update Qwen audio element with preserved pitch
        if (qwenAudioElement) {
            qwenAudioElement.playbackRate = speedFactor;
            qwenAudioElement.preservesPitch = true;
        }
        
        // Magically update the audio playing right now, seamlessly!
        if (ttsAudioElement) {
            // ONLY apply speedFactor to legacy TTS blobs. Never to V2 WebRTC streams.
            if (currentPipeline !== 'v2-translation') {
                ttsAudioElement.playbackRate = speedFactor;
            } else {
                ttsAudioElement.playbackRate = 1.0;
            }
        }
    }
    else if (msg.action === 'setLanguages') {
        fromLanguage = msg.from;
        toLanguage = msg.to;
        // console.log(`%c[Language Changed Mid-Translation] From: ${fromLanguage} ──► To: ${toLanguage} (${currentPipeline})`, "color: #38bdf8; font-weight: bold;");

        const configuredPipeline = await getActivePipelineFromBackground();

        // Mid-translation exception router for v3-qwen in Subtitles-Only Mode:
        if (configuredPipeline === 'v3-qwen' && !speechOn) {
            const isException = isQwenTextOnlyException(toLanguage);
            if (currentPipeline === 'v4-soniox' && isException) {
                console.log("Using exception: qwen")
                // User switched target to Icelandic/Filipino: Hot-swap from Soniox to Qwen text-only!
                stopSonioxSession();
                fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${currentIdToken}` },
                    body: JSON.stringify({ fromLanguage, toLanguage, pipeline: "v3-qwen", speechOn: false, action: "switch_pipeline", sessionId: activeSessionId })
                }).then(res => res.json()).then(qwenData => {
                    currentPipeline = 'v3-qwen';
                    startQwenSession(qwenData);
                }).catch(e => {});
                return;
            } else if (currentPipeline === 'v3-qwen' && !isException) {
                console.log("NOT using exception: soniox")
                // User switched away from Icelandic/Filipino: Hot-swap back to Soniox to save cost!
                stopQwenAudio();
                stopQwenAudioIngestion();
                if (qwenWs) {
                    try { qwenWs.send(JSON.stringify({ type: "session.finish" })); } catch (e) {}
                    qwenWs.close();
                    qwenWs = null;
                }
                chrome.runtime.sendMessage({ action: 'clearQwenAuthRule' }).catch(e => {});
                fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${currentIdToken}` },
                    body: JSON.stringify({ fromLanguage, toLanguage, pipeline: "v4-soniox", speechOn: false, action: "switch_pipeline", sessionId: activeSessionId })
                }).then(res => res.json()).then(sonioxData => {
                    currentPipeline = 'v4-soniox';
                    startSonioxSession(sonioxData);
                }).catch(e => {});
                return;
            }
        }

        // ──────────────────────────────────────────────────────────
        // 1. PIPELINE 4: v4-soniox (Instant Hot-Swap)
        // ──────────────────────────────────────────────────────────
        if (currentPipeline === 'v4-soniox') {
            endSonioxTtsStream();
            sonioxCurrentStreamId = null;

            unifiedBlockId++;
            historyBlockTexts.set(unifiedBlockId, "");
            UnifiedOverlayManager.reset();

            // Reconnect Soniox STT WebSocket with the new target language
            if (sonioxSttWs) {
                sonioxSttWs.onclose = null;
                sonioxSttWs.onerror = null;
                if (sonioxSttWs.readyState === WebSocket.OPEN) {
                    try { sonioxSttWs.send(""); } catch (e) {}
                    sonioxSttWs.close();
                }
                sonioxSttWs = null;
            }
            connectSonioxSttSocket(true);
            return;
        }

        // ──────────────────────────────────────────────────────────
        // 2. PIPELINE 3: v3-qwen (Clean Reconnect to Avoid Session Lockout)
        // ──────────────────────────────────────────────────────────
        if (currentPipeline === 'v3-qwen') {
            unifiedBlockId++;
            historyBlockTexts.set(unifiedBlockId, "");
            UnifiedOverlayManager.reset();
            qwenTextBuffer = "";
            qwenPendingSentence = "";

            // Reconnect socket with new language to prevent 'Session already started' error!
            reconnectQwenSocket();
            return;
        }

        // ──────────────────────────────────────────────────────────
        // 3. PIPELINES 1 & 2: legacy / v2-translation (OpenAI)
        // ──────────────────────────────────────────────────────────
        if (currentPipeline === 'legacy' || currentPipeline === 'v2-translation') {
            if (speechOn) {
                initiateKeyRefresh(0, true);
            } else if (openAiDc && openAiDc.readyState === 'open') {
                const transcriptionConfig = {
                    model: availableTranscriptionModels[currentTranscriptionModelIndex]
                };
                if (fromLanguage && fromLanguage !== 'auto') {
                    transcriptionConfig.language = fromLanguage;
                } else {
                    transcriptionConfig.language = undefined;
                }
                openAiDc.send(JSON.stringify({
                    type: "session.update",
                    session: {
                        type: "transcription",
                        audio: { input: { transcription: transcriptionConfig } }
                    }
                }));
            }
        }
    }
    else if (msg.action === 'setVoice') {
        translationVoice = msg.translationVoice;
        // console.log(`[Voice Changed] Updated to: ${translationVoice} (Soniox Voice: ${getSonioxVoice(translationVoice)})`);
    }
    else if (msg.action === 'turnOnSpeech') {
        speechOn = true;
        UnifiedOverlayManager.reset();
        const configuredPipeline = await getActivePipelineFromBackground();

        // 1. Cost Optimizer Swap: If Pro+ user selected v3-qwen in UI, swap to Qwen Voice!
        if (configuredPipeline === 'v3-qwen' && currentPipeline === 'v4-soniox') {
            speechOn = true;
            setAndResetVolume('reset');
            // console.log("%c[Cost Optimizer] Voice Mode ON -> Hot-swapping to 'v3-qwen' Voice Replica!", "color: #00e1ff; font-weight: bold;");
            stopSonioxSession();
            
            fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": `Bearer ${currentIdToken}` },
                body: JSON.stringify({ fromLanguage, toLanguage, pipeline: "v3-qwen", speechOn: true, action: "switch_pipeline", sessionId: activeSessionId })
            }).then(async (res) => {
                const qwenData = await res.json().catch(() => ({}));
                if (res.status === 403) {
                    if (qwenData.voiceReplicaConsentRequired) {
                        chrome.runtime.sendMessage({ action: 'voiceReplicaConsentRequired' });
                        stopSession('setup_error');
                    } else {
                        chrome.runtime.sendMessage({ action: 'usageLimitReached' });
                        stopSession('quota_reached');
                    }
                    return;
                }
                if (!res.ok) return;
                currentPipeline = 'v3-qwen';
                startQwenSession(qwenData);
            }).catch(e => {
                // console.error("Hot-swap to Qwen failed:", e)
            });
            return;
        }

        // If already on Qwen (due to Icelandic/Filipino text-only exception), re-enable audio modality:
        if (currentPipeline === 'v3-qwen') {
            fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": `Bearer ${currentIdToken}` },
                body: JSON.stringify({ action: "update_mode", sessionId: activeSessionId, fromLanguage, toLanguage, pipeline: "v3-qwen", speechOn: true })
            }).then(res => res.json()).then(data => {
                if (data.speechAllowed === false) {
                    handleDisallowSpeech(data.tierCategory || 'paid');
                    return;
                }
                speechOn = true;
                setAndResetVolume('reset');
                if (qwenWs && qwenWs.readyState === WebSocket.OPEN) {
                    const normalizedTo = normalizeLanguageForPipeline(toLanguage, 'v3-qwen');
                    const hasAudioOutput = QWEN_AUDIO_LANGS.includes(normalizedTo);
                    qwenWs.send(JSON.stringify({
                        type: "session.update",
                        session: { output_modalities: hasAudioOutput ? ["text", "audio"] : ["text"] }
                    }));
                }
            }).catch(() => {});
            return;
        }

        // 2. In v4-soniox: seamlessly activate voice in background without dropping incoming speech!
        if (currentPipeline === 'v4-soniox') {
            initQwenAudio();
            isSonioxTtsConnecting = true; // Subtitles stay live while server confirms & mints TTS key

            fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": `Bearer ${currentIdToken}` },
                body: JSON.stringify({
                    action: "update_mode",
                    sessionId: activeSessionId,
                    fromLanguage,
                    toLanguage,
                    pipeline: "v4-soniox",
                    speechOn: true
                })
            }).then(res => res.json()).then(sonioxData => {
                if (sonioxData.ttsApiKey) {
                    sonioxTtsApiKey = sonioxData.ttsApiKey;
                    lastTtsKeyMintedAt = Date.now();
                }
                if (sonioxData.ttsWsUrl) sonioxTtsWsUrl = sonioxData.ttsWsUrl;
                sonioxSpeechAllowed = sonioxData.speechAllowed;

                if (!sonioxSpeechAllowed) {
                    isSonioxTtsConnecting = false;
                    handleDisallowSpeech(sonioxData.tierCategory || 'free');
                    return;
                }

                if (sonioxTtsWsUrl && sonioxTtsApiKey) {
                    connectSonioxTtsSocket();
                    speechOn = true;
                    setAndResetVolume('reset');
                }
                isSonioxTtsConnecting = false;
            }).catch(() => {
                isSonioxTtsConnecting = false;
            });
            return;
        }

        speechOn = true;
        setAndResetVolume('reset');

        if (currentPipeline === 'legacy') return;
        if (currentPipeline === 'v2-translation') initiateKeyRefresh(0, true);
    }
    else if (msg.action === 'turnOffSpeech') {
        speechOn = false;
        UnifiedOverlayManager.reset();
        isSonioxTtsConnecting = false;
        setAndResetVolume(1.0); // Restore background video volume to 100%

        // 1. Cost Optimizer Swap (With Icelandic / Filipino Exception):
        if (currentPipeline === 'v3-qwen') {
            stopQwenAudio();

            // If Icelandic or Filipino, RETAIN Qwen in text-only mode!
            if (isQwenTextOnlyException(toLanguage)) {
                if (qwenWs && qwenWs.readyState === WebSocket.OPEN) {
                    qwenWs.send(JSON.stringify({
                        type: "session.update",
                        session: { output_modalities: ["text"] }
                    }));
                }
                fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${currentIdToken}` },
                    body: JSON.stringify({
                        action: "update_mode",
                        sessionId: activeSessionId,
                        pipeline: "v3-qwen",
                        speechOn: false
                    })
                }).catch(() => {});
                return;
            }

            // For all other languages, swap to Soniox to save cost:
            stopQwenAudioIngestion();
            if (qwenWs) {
                try { qwenWs.send(JSON.stringify({ type: "session.finish" })); } catch (e) {}
                qwenWs.close();
                qwenWs = null;
            }
            chrome.runtime.sendMessage({ action: 'clearQwenAuthRule' }).catch(e => {});

            fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": `Bearer ${currentIdToken}` },
                body: JSON.stringify({ fromLanguage, toLanguage, pipeline: "v4-soniox", speechOn: false, action: "switch_pipeline", sessionId: activeSessionId })
            }).then(res => res.json()).then(sonioxData => {
                currentPipeline = 'v4-soniox';
                startSonioxSession(sonioxData);
            }).catch(e => {});
            return;
        }

        // 2. In v4-soniox: RECOVER ALL IN-FLIGHT TEXT before stopping audio!
        if (currentPipeline === 'v4-soniox') {
            stopQwenAudio();
            endSonioxTtsStream();

            // RECOVER all pending text across (1) Queue, (2) Sequencer, and (3) Active TTS!
            flushAllPendingTtsToSubtitles();

            // Safe to close TTS socket now that all text is recovered into subtitles!
            if (sonioxTtsWs) {
                sonioxTtsWs.onclose = null; 
                sonioxTtsWs.onerror = null;
                if (sonioxTtsKeepaliveInterval) { 
                    clearInterval(sonioxTtsKeepaliveInterval); 
                    sonioxTtsKeepaliveInterval = null; 
                }
                sonioxTtsWs.close();
                sonioxTtsWs = null;
            }

            fetch("https://r04a65ql8i.execute-api.eu-west-1.amazonaws.com/start-webrtc-session", {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": `Bearer ${currentIdToken}` },
                body: JSON.stringify({ action: "update_mode", sessionId: activeSessionId, pipeline: "v4-soniox", speechOn: false })
            }).then(res => res.json()).then(sonioxData => {
            }).catch(() => {})
            return;
        }

        // 3. If running legacy: clean up legacy queues and reset IDs
        if (currentPipeline === 'legacy') {
            while (audioQueue.length > 0) {
                const item = audioQueue.shift();
                pushToSubtitleUI(item.text, item.transcript);
            }

            const sortedTts = Array.from(pendingTtsBuffer.values()).sort((a,b) => a.ttsId - b.ttsId);
            for (const item of sortedTts) {
                pushToSubtitleUI(item.text, item.transcript);
            }
            pendingTtsBuffer.clear();

            if (pendingSentenceFragment) {
                ttsSentenceBuffer.push({ text: pendingSentenceFragment, transcript: ttsPendingOriginalTranscript });
                pendingSentenceFragment = '';
                ttsPendingOriginalTranscript = '';
            }
            for (const item of ttsSentenceBuffer) {
                pushToSubtitleUI(item.text, item.transcript);
            }
            ttsSentenceBuffer = [];

            expectedTtsId = currentTtsId;

            if (ttsAudioElement) {
                try { 
                    ttsAudioElement.pause(); 
                    ttsAudioElement.removeAttribute('src'); 
                    ttsAudioElement.load();
                } catch (e) {}
            }
            return;
        }

        // 4. If running v2-translation: flush any remaining V2 subtitle text before swapping
        if (currentPipeline === 'v2-translation') {
            if (v2CurrentSubtitle.trim()) {
                handleV2SubtitlesDone();
                if (v2DebounceTimer) { clearTimeout(v2DebounceTimer); v2DebounceTimer = null; }
            }
            if (ttsAudioElement) {
                try { 
                    ttsAudioElement.pause(); 
                    ttsAudioElement.srcObject = null;
                    ttsAudioElement.removeAttribute('src'); 
                    ttsAudioElement.load();
                } catch (e) {}
            }
            initiateKeyRefresh(0, true);
        }
    }
});

// Finally, add the auth iframe logic to the offscreen document
chrome.runtime.onMessage.addListener(async (msg) => {
    if (msg.action === 'fetchAuthIframe') {
        const authIframe = document.createElement('iframe');
        authIframe.style.display = 'none';
        authIframe.src = 'https://tellusai.app/extension-auth';
        document.body.appendChild(authIframe);
        
        // Failsafe auto-clean the iframe after 60 seconds
        setTimeout(() => {
            if (authIframe && document.body.contains(authIframe)) {
                document.body.removeChild(authIframe);
            }
        }, 60000);
    }
});

// Avoids race conditions
chrome.runtime.sendMessage({ action: 'offscreenReady' });

