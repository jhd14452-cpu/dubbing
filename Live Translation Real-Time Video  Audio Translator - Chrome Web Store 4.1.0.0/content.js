function waitForShadowRoot() {
    const $ = (id) => shadowRoot.getElementById(id);

    const host = document.getElementById('tellus-root-container-idHeRsIlfS');
    if (!host || !host.shadowRoot) {
        return setTimeout(waitForShadowRoot, 100); // retry until loaded
    }

    const shadowRoot = host.shadowRoot;
    const tellusBody = $('tellus-body');

    if (!tellusBody) {
        return setTimeout(waitForShadowRoot, 100); // wait for content.html to load
    }

    // #########################################
    // Shadow Root ready, now handle other logic
    // #########################################

    const uiContainer = $('tellus');

    // Move the UI element
    function resetUIDragPos() {
        uiContainer.style.removeProperty('transform');
    }
    (function () {
        const mover = $("mover");

        let isDragging = false;
        let offset = { x: 0, y: 0 };

        mover.addEventListener("mousedown", (e) => {
            isDragging = true;

            // Get initial mouse position and tellus position
            const rect = uiContainer.getBoundingClientRect();
            offset.x = e.clientX - rect.left;
            offset.y = e.clientY - rect.top;

            // Add event listeners
            document.addEventListener("mousemove", onMouseMove);
            document.addEventListener("mouseup", onMouseUp);
        });

        function onMouseMove(e) {
            if (!isDragging) return;

            // Temporarily remove transform to get accurate position
            uiContainer.style.transform = "none";
            const left = e.clientX - offset.x;
            const top = e.clientY - offset.y;
            uiContainer.style.left = `${left}px`;
            uiContainer.style.top = `${top}px`;
        }

        function onMouseUp() {
            if (!isDragging) return;
            isDragging = false;

            // Cleanup
            document.removeEventListener("mousemove", onMouseMove);
            document.removeEventListener("mouseup", onMouseUp);
        }
    })();

    // Sends the 'hideUIGlobally' command.
    $("close").addEventListener('click', () => {
        uiContainer.classList.add('display-none');
        tellusBody.setAttribute('state', 'closed');
        updateBannerEl?.classList.add('display-none');
        migrationBannerEl?.classList.add('display-none');
        ratingBannerEl?.classList.add('display-none');
        resetUIDragPos();
        chrome.runtime.sendMessage({ action: "initDeleteTokens" });
    });

    $("hide-ui").addEventListener('click', () => {
        uiContainer.classList.add('display-none');
        tellusBody.setAttribute('state', 'closed');
        updateBannerEl?.classList.add('display-none');
        migrationBannerEl?.classList.add('display-none');
        ratingBannerEl?.classList.add('display-none');
        resetUIDragPos();
        chrome.runtime.sendMessage({ action: "initDeleteTokens" });
    });

    
    



    // --- START: Pipeline Engine Selection Logic ---

    const engineButton = $('engine-button');
    const enginePopup = $('engine-popup');
    const engineCards = shadowRoot.querySelectorAll('.engine-card');
    let currentActiveEngine = 'v4-soniox';
    let currentUserPlan = 'free_tier'; // Will update dynamically from storage/background

    //  AI TRANSLATION ENGINE CONTROLLER (UI)
    // ──────────────────────────────────────────────────────────────────
    function applyEngineUI(engineName) {
        if (!['v4-soniox', 'v3-qwen', 'legacy'].includes(engineName)) {
            engineName = 'v4-soniox';
        }
        const previousEngine = currentActiveEngine;
        currentActiveEngine = engineName;
        engineCards.forEach(card => {
            card.classList.remove('active');
            if (card.dataset.engine === engineName) {
                card.classList.add('active');
            }
        });

        // Dynamically update available languages for this pipeline
        if (previousEngine !== engineName && fromLanguageSelect && toLanguageSelect) {
            populateDropdowns(engineName);
        }
    }

    function updateEnginePlanEligibility(planId) {
        currentUserPlan = planId;
        engineCards.forEach(card => {
            const requiredPlan = card.dataset.requiredPlan;
            // Voice Replica requires Pro+
            if (requiredPlan && requiredPlan === 'pro_plus_tier_mo' && planId !== 'pro_plus_tier_mo') {
                card.classList.add('locked');
            } else {
                card.classList.remove('locked');
            }
        });

        // If user was on Voice Replica but plan doesn't allow it, revert to default
        if (currentActiveEngine === 'v3-qwen' && planId !== 'pro_plus_tier_mo') {
            setEngine('v4-soniox');
        }
    }

    function setEngine(engineName) {
        applyEngineUI(engineName);
        chrome.storage.local.set({ 'activePipeline': engineName });
    }

    function initializeEngine() {
        chrome.storage.local.get(['activePipeline', 'userPlan'], (result) => {
            currentUserPlan = result.userPlan || 'free_tier';
            updateEnginePlanEligibility(currentUserPlan);

            let saved = result.activePipeline;
            if (!saved) {
                // Default to v3-qwen for Pro+, v4-soniox for all others!
                saved = (currentUserPlan === 'pro_plus_tier_mo') ? 'v3-qwen' : 'v4-soniox';
            } else if (saved === 'v3-qwen' && currentUserPlan !== 'pro_plus_tier_mo') {
                saved = 'v4-soniox';
            }
            applyEngineUI(saved);
        });
    }

    // Automatically sync UI whenever storage updates
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local') {
            if (changes.activePipeline) {
                applyEngineUI(changes.activePipeline.newValue);
            }
            if (changes.userPlan) {
                updateEnginePlanEligibility(changes.userPlan.newValue);
            }
        }
    });

    // Card click listeners
    engineCards.forEach(card => {
        card.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (card.classList.contains('locked')) return;
            const engine = card.dataset.engine;

            // Voice Replica Just-In-Time Consent Gate
            if (engine === 'v3-qwen') {
                const stored = await chrome.storage.local.get('voiceReplicaConsented');
                if (!stored.voiceReplicaConsented) {
                    showVoiceReplicaConsentModal();
                    return;
                }
            }

            setEngine(engine);
        });
    });

    initializeEngine();


    // --- END: Pipeline Engine Selection Logic ---





    // --- START: Captions Logic ---

    // DOM Elements
    const captionsContainer = $('captions-container');
    const subtitleHistoryContainer = $('subtitles-history-container');
    const captionsContainerSample = $('cc-sample');
    const captionText = $('caption-text');
    const captionTextWrapper = $('caption-text-wrapper');
    const fontSizeSlider = $('fontSizeSlider');
    const ccButton = $('cc-button');
    const speechButton = $('speech-button');
    const volumeControlEl = $('volume-control');
    let allowHideCaption = true;
    let speechAllowed = true;
    const normalSubtitlesBtns = shadowRoot.querySelectorAll('.normal-subtitles');
    const historySubtitlesBtns = shadowRoot.querySelectorAll('.history-subtitles');
    const subtitleViewChangerMenu = shadowRoot.querySelectorAll('.subtitle-view-changer-menu');
    const logTranslation = $('log-translation');
    // const logTranscript = $('log-transcript');
    const logTranslationScrollEl = shadowRoot.querySelector('#subtitles-history-container .log-translation-container');
    // const logTranscriptScrollEl = shadowRoot.querySelector('#subtitles-history-container .log-transcript-container');

    let currentCaptionText = "";
    const captions = {
        showCaptionsEnabled: false,
        captionsActive: false,
        historyViewActive: false
    }
    // Store percentage positions for left and top
    let leftPercent = 0;
    let topPercent = 0;
    const speech = {
        showSpeechEnabled: false
    }

    // Function to update percentage positions based on current left/top
    function updatePercentagePositions() {
        if (!captionsContainer) return;
        const rect = captionsContainer.getBoundingClientRect();
        const halfWidth = rect.width / 2;
        const halfHeight = rect.height / 2;
        leftPercent = (rect.left + halfWidth) / window.innerWidth;
        topPercent = (rect.top + halfHeight) / window.innerHeight;
    }

    updatePercentagePositions();

    function applyCaptionsUIState() {
        if (!ccButton) return;
        if (captions.showCaptionsEnabled) {
            ccButton.classList.add('active');
            ccButton.setAttribute('title', 'Hide Subtitles');
        } else {
            ccButton.classList.remove('active');
            ccButton.setAttribute('title', 'Show Subtitles');
        }
    }
    
    function initializeCaptionsButton() {
        chrome.storage.local.get({ 'showCaptions': false }, (result) => {
            captions.showCaptionsEnabled = result.showCaptions;
            applyCaptionsUIState();
        });
    }

    function toggleCaptionsState() {
        captions.showCaptionsEnabled = !captions.showCaptionsEnabled;
        applyCaptionsUIState();
        chrome.storage.local.set({ 'showCaptions': captions.showCaptionsEnabled });
        if (!captions.showCaptionsEnabled) {
            hideCaptions();
            hideHistorySubtitles();
        }
        if (captions.showCaptionsEnabled && captions.captionsActive) {
            showCaptions(true);
        }
        if (captions.showCaptionsEnabled && captions.historyViewActive) {
            showHistorySubtitles(true);
        }
    }
    
    if (ccButton) {
        ccButton.addEventListener('click', () => {
            if (!allowHideCaption) return; // If speech is off, we can't allow to turn off captions
            if (!speechAllowed) return; // Do not allow to turn off if user's plan is only subtitles
            toggleCaptionsState();
        });
    }


    function applySpeechUIState() {
        if (!speechButton) return;
        if (speech.showSpeechEnabled) {
            speechButton.classList.add('active');
            speechButton.setAttribute('title', 'Turn Off Voice Mode');
        } else {
            speechButton.classList.remove('active');
            speechButton.setAttribute('title', 'Turn On Voice Mode');
        }
    }

    function initializeSpeechButton() {
        chrome.storage.local.get({ 'speechOn': false }, (result) => {
            speech.showSpeechEnabled = result.speechOn;
            applySpeechUIState();
            if (!speech.showSpeechEnabled) turnOffSpeech();
            if (speech.showSpeechEnabled) turnOnSpeech();
        });
    }

    function toggleSpeechState() {
        speech.showSpeechEnabled = !speech.showSpeechEnabled;
        applySpeechUIState();
        chrome.storage.local.set({ 'speechOn': speech.showSpeechEnabled });
        if (!speech.showSpeechEnabled) {
            turnOffSpeech();
        }
        if (speech.showSpeechEnabled) {
            turnOnSpeech();
        }
    }
    
    if (speechButton) {
        speechButton.addEventListener('click', () => {
            if (!speechAllowed) return; // Prevent toggling when plan or quota forbids voice mode
            toggleSpeechState();
        });
    }

    function turnOffSpeech() {
        // Send message to offscreen and message to server to NOT use voice
            // User should hear full volume, not the otherwise dampened (i.e. we set the volume to 100%)
            // Stop using voice AI on server (bypass it)

        allowHideCaption = false;
        if (!captions.showCaptionsEnabled) toggleCaptionsState(); // Turn on captions if not turned on

        volumeControlEl.classList.add('volume-disabled');

        // $("captions-container").classList.remove('subtitle-view-changer-menu-not-allowed');
        // $("subtitles-history-container").classList.remove('subtitle-view-changer-menu-not-allowed');

        if (port) {
            port.postMessage({
                action: "turnOffSpeech"
            });
        }
    }

    function turnOnSpeech() {
        // Send message to offscreen and message to server to use voice
            // Reset everything to normal

        allowHideCaption = true;

        volumeControlEl.classList.remove('volume-disabled');

        // $("captions-container").classList.add('subtitle-view-changer-menu-not-allowed');
        // $("subtitles-history-container").classList.add('subtitle-view-changer-menu-not-allowed');

        if (port) {
            port.postMessage({
                action: "turnOnSpeech"
            });
        }
    }


    function applyNormalCaptions() {
        normalSubtitlesBtns.forEach(normalBtn => {normalBtn.classList.add('active')});
        historySubtitlesBtns.forEach(historyBtn => {historyBtn.classList.remove('active')});
        subtitleViewChangerMenu.forEach(menu => {
            // UX fix: We need to add and remove because after a click the menu otherwise remains visible until the mouse is moved
            menu.classList.add('subtitle-view-changer-menu-temp-remove');
            setTimeout(() => {
                menu.classList.remove('subtitle-view-changer-menu-temp-remove');
            }, 100);
        });

        captions.historyViewActive = false; // Allow normal subtitles on updateCaption
        if ($('caption-text').textContent.trim().length > 0) showCaptions(true); // Show captions immediately if there are any in the pipeline (i.e. there is text in it)
        hideHistorySubtitles();
    }

    function applyHistoryCaptions() {
        normalSubtitlesBtns.forEach(normalBtn => {normalBtn.classList.remove('active')});
        historySubtitlesBtns.forEach(historyBtn => {historyBtn.classList.add('active')});
        subtitleViewChangerMenu.forEach(menu => {
            // UX fix: We need to add and remove because after a click the menu otherwise remains visible until the mouse is moved
            menu.classList.add('subtitle-view-changer-menu-temp-remove');
            setTimeout(() => {
                menu.classList.remove('subtitle-view-changer-menu-temp-remove');
            }, 100);
        });

        captions.historyViewActive = true; // Prevents normal subtitles to populate on next updateCaption
        hideCaptions(); // Removes any visible text in normal subtitles immediately
        showHistorySubtitles(true);
    }

    if (normalSubtitlesBtns) {
        normalSubtitlesBtns.forEach(btn => {
            btn.addEventListener('click', (e) => {
                applyCCType('normal');
            });
        });
    }
    if (historySubtitlesBtns) {
        historySubtitlesBtns.forEach(btn => {
            btn.addEventListener('click', (e) => {
                applyCCType('history');
            });
        });
    }


    initializeCaptionsButton();
    initializeSpeechButton();

    const textBalancer = {
        balance: function(box) {
            if (!box) return;
    
            // Save initial styles
            const origWrap = box.style.whiteSpace;
            const origFloat = box.style.float;
            const origDisp = box.style.display;
            const origPos = box.style.position;
            const origLine = box.style.lineHeight;
            box.style.lineHeight = 'normal';
    
            // Get box dimensions
            const boxW = box.offsetWidth;
            const boxH = box.offsetHeight;
    
            // Measure text unwrapped
            box.style.whiteSpace = 'nowrap';
            box.style.float = 'none';
            box.style.display = 'inline';
            box.style.position = 'static';
            let flatW = box.offsetWidth;
            let flatH = box.offsetHeight;
    
            // Calculate space size
            const wrapper = document.createElement('div');
            wrapper.style.position = 'absolute';
            wrapper.style.visibility = 'hidden';
            const spacer = document.createElement('span');
            spacer.style.fontSize = '2000px';
            spacer.innerHTML = '&nbsp;';
            wrapper.appendChild(spacer);
            box.appendChild(wrapper);
            const bounds = spacer.getBoundingClientRect();
            wrapper.parentNode.removeChild(wrapper);
            const gapW = flatH / (bounds.height / bounds.width);
    
            // Crunch text if it spills
            if (boxW > 0 && flatW > boxW && flatW < 5000) {
                let restText = box.innerHTML;
                let freshText = '';
                const isSpread = window.getComputedStyle(box).textAlign === 'justify';
                const totalRows = Math.round(boxH / flatH);
                let rowsLeft = totalRows;
    
                while (rowsLeft > 1) {
                    const targetW = Math.round((flatW + gapW) / rowsLeft - gapW);
                    let guessIdx = Math.round((restText.length + 1) / rowsLeft) - 1;
    
                    // Find split point
                    const splitRe = /([^\S\u00a0]|-|\u2014|\u2013|\u00ad)(?![^<]*>)/g;
                    let splitPoints = [];
                    let hit;
                    while ((hit = splitRe.exec(restText)) !== null) {
                        splitPoints.push(hit.index);
                    }
    
                    // Backtrack for split
                    let cutIdx = guessIdx;
                    while (cutIdx > 0 && splitPoints.indexOf(cutIdx - 1) === -1) {
                        cutIdx--;
                    }
                    // Look forward if no split found
                    if (cutIdx === 0) {
                        cutIdx = guessIdx;
                        while (cutIdx < restText.length && splitPoints.indexOf(cutIdx) === -1) {
                            cutIdx++;
                        }
                    }
    
                    // Adjust for width limits
                    box.innerHTML = restText.substr(0, cutIdx);
                    let currW = box.offsetWidth;
                    if (currW > targetW && cutIdx > 0) {
                        while (cutIdx > 0 && currW > targetW) {
                            cutIdx--;
                            while (cutIdx > 0 && splitPoints.indexOf(cutIdx - 1) === -1) {
                                cutIdx--;
                            }
                            box.innerHTML = restText.substr(0, cutIdx);
                            currW = box.offsetWidth;
                        }
                    } else if (currW < targetW && cutIdx < restText.length) {
                        while (cutIdx < restText.length && currW < targetW) {
                            cutIdx++;
                            while (cutIdx < restText.length && splitPoints.indexOf(cutIdx) === -1) {
                                cutIdx++;
                            }
                            box.innerHTML = restText.substr(0, cutIdx);
                            currW = box.offsetWidth;
                        }
                        if (currW > targetW) {
                            cutIdx--;
                            while (cutIdx > 0 && splitPoints.indexOf(cutIdx - 1) === -1) {
                                cutIdx--;
                            }
                        }
                    }
    
                    let rowText = restText.substr(0, cutIdx).replace(/\s$/, '');
                    const isSoftDash = rowText.match(/\u00ad$/);
                    if (isSoftDash) {
                        rowText = rowText.replace(/\u00ad$/, '<span>-</span>');
                    }
    
                    if (isSpread) {
                        const words = rowText.trim().split(' ').length;
                        if (words >= 2) {
                            const temp = document.createElement('span');
                            temp.innerHTML = rowText + ' ';
                            box.appendChild(temp);
                            const size = temp.offsetWidth;
                            temp.parentNode.removeChild(temp);
                            const wordGap = Math.floor((boxW - size) / (words - 1));
                            freshText += `<span style="word-spacing: ${wordGap}px">${rowText}</span>`;
                        } else {
                            freshText += rowText;
                        }
                    } else {
                        freshText += rowText;
                        const isDash = isSoftDash || rowText.match(/(-|\u2014|\u2013)$/);
                        freshText += isDash ? '<br />' : '<br aria-hidden="true" />';
                    }
    
                    restText = restText.substr(cutIdx);
                    rowsLeft--;
                    box.innerHTML = restText;
                    flatW = box.offsetWidth;
                }
    
                if (isSpread && restText.trim()) {
                    const words = restText.trim().split(' ').length;
                    if (words >= 2) {
                        const temp = document.createElement('span');
                        temp.innerHTML = restText + ' ';
                        box.appendChild(temp);
                        const size = temp.offsetWidth;
                        temp.parentNode.removeChild(temp);
                        const wordGap = Math.floor((boxW - size) / (words - 1));
                        freshText += `<span style="word-spacing: ${wordGap}px">${restText}</span>`;
                    } else {
                        freshText += restText;
                    }
                } else {
                    freshText += restText;
                }
    
                box.innerHTML = freshText;
            }
    
            // Restore initial styles
            box.style.whiteSpace = origWrap;
            box.style.float = origFloat;
            box.style.display = origDisp;
            box.style.position = origPos;
            box.style.lineHeight = origLine;
        }
    };

    // Re-centering and Clamping Logic
    function recenterAndClamp(oldCenterX, oldCenterY) {
        const newRect = captionsContainer.getBoundingClientRect();
        const newHalfWidth = newRect.width / 2;
        const newHalfHeight = newRect.height / 2;

        let newCenterX = oldCenterX;
        let newCenterY = oldCenterY;

        newCenterX = Math.max(newHalfWidth, Math.min(newCenterX, window.innerWidth - newHalfWidth));
        newCenterY = Math.max(newHalfHeight, Math.min(newCenterY, window.innerHeight - newHalfHeight));

        captionsContainer.style.left = `${newCenterX - newHalfWidth}px`;
        captionsContainer.style.top = `${newCenterY - newHalfHeight}px`;
        
        captionsContainer.style.transform = 'none';
        captionsContainer.style.bottom = 'auto';

        updatePercentagePositions();
    }

    // New Resize Handling Logic
    function handleWindowResize() {
        if (!captionsContainer) return;
        const newLeft = leftPercent * window.innerWidth;
        const newTop = topPercent * window.innerHeight;
        recenterAndClamp(newLeft, newTop);
    }

    // Add resize event listener with debounce
    window.addEventListener('resize', handleWindowResize);

    // Draggable Logic
    (function() {
        if (!captionsContainer) return;
        let isDragging = false;
        let startX, startY, startLeft, startTop;

        captionsContainer.addEventListener('mousedown', e => {
            isDragging = true;
            captionsContainer.style.cursor = 'grabbing';
            const rect = captionsContainer.getBoundingClientRect();
            if (captionsContainer.style.transform !== 'none') {
                captionsContainer.style.transform = 'none';
                captionsContainer.style.left = `${rect.left}px`;
                captionsContainer.style.top = `${rect.top}px`;
                captionsContainer.style.bottom = 'auto';
            }
            startX = e.clientX;
            startY = e.clientY;
            startLeft = captionsContainer.offsetLeft;
            startTop = captionsContainer.offsetTop;
            document.addEventListener('mousemove', onMouseMove);
            document.addEventListener('mouseup', onMouseUp);
        });

        function onMouseMove(e) {
            if (!isDragging) return;
            e.preventDefault();
            let newLeft = startLeft + e.clientX - startX;
            let newTop = startTop + e.clientY - startY;
            const rect = captionsContainer.getBoundingClientRect();
            newLeft = Math.max(0, Math.min(newLeft, window.innerWidth - rect.width));
            newTop = Math.max(0, Math.min(newTop, window.innerHeight - rect.height));
            captionsContainer.style.left = `${newLeft}px`;
            captionsContainer.style.top = `${newTop}px`;
        }

        function onMouseUp() {
            isDragging = false;
            captionsContainer.style.cursor = 'move';
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
            updatePercentagePositions();
        }
    })();

    // ──────────────────────────────────────────────────────────────────
    //  TYPEWRITER ANIMATION ENGINE (NORMAL VIDEO SUBTITLES)
    // ──────────────────────────────────────────────────────────────────
    let captionTypewriterTimer = null;
    let captionTargetText = "";
    let captionCurrentText = "";

    const updateCaption = (newText, isV2 = false) => {
        if (!captionText || !captionTextWrapper) return;

        captionText.dir = isRtl ? "rtl" : "ltr";
        captionTargetText = newText;

        if (isV2) {
            captionsContainer.style.width = '50vw';
            captionsContainer.style.maxWidth = '800px';
            captionTextWrapper.style.width = '100%';
            captionTextWrapper.style.display = 'block';
            const alignEdge = isRtl ? "right" : "left";
            captionTextWrapper.style.textAlign = alignEdge;
            captionText.style.textAlign = alignEdge;
            captionText.style.display = 'block';
        } else {
            captionsContainer.style.width = '';
            captionsContainer.style.maxWidth = '';
            captionTextWrapper.style.width = '';
            captionTextWrapper.style.display = '';
            captionTextWrapper.style.textAlign = '';
            captionText.style.textAlign = '';
            captionText.style.display = '';
        }

        // If target is cleared, clear immediately and hide the container so no empty dark box is visible!
        if (!newText || !newText.trim()) {
            captionCurrentText = "";
            captionText.innerHTML = "";
            if (captionTypewriterTimer) {
                cancelAnimationFrame(captionTypewriterTimer);
                captionTypewriterTimer = null;
            }
            hideCaptions(); // CRITICAL: Never display an empty dark box!
            return;
        }

        // If typewriter is already running, it consumes the updated captionTargetText
        if (captionTypewriterTimer) return;

        let lastFrameTime = performance.now();

        function typeStep(now) {
            const delta = now - lastFrameTime;

            // Match common prefix
            let matchLen = 0;
            while (matchLen < captionCurrentText.length && 
                   matchLen < captionTargetText.length && 
                   captionCurrentText[matchLen] === captionTargetText[matchLen]) {
                matchLen++;
            }

            // Snap to common prefix if text diverged
            if (matchLen < captionCurrentText.length) {
                captionCurrentText = captionCurrentText.substring(0, matchLen);
            }

            const charsToType = captionTargetText.length - captionCurrentText.length;

            if (charsToType > 0) {
                const paceMs = charsToType > 20 ? 4 : (charsToType > 10 ? 7 : 11);

                if (delta >= paceMs) {
                    const stepSize = charsToType > 25 ? 3 : (charsToType > 12 ? 2 : 1);
                    captionCurrentText = captionTargetText.substring(0, captionCurrentText.length + stepSize);
                    captionText.innerHTML = captionCurrentText;
                    lastFrameTime = now;

                    if (!isV2 && window.textBalancer) {
                        textBalancer.balance(captionText);
                    }
                    // CRITICAL FIX: Do NOT call recenterAndClamp here!
                    // Calling recenterAndClamp on text updates causes the 15.779px upward drift ratchet!
                }

                captionTypewriterTimer = requestAnimationFrame(typeStep);
            } else {
                captionCurrentText = captionTargetText;
                captionText.innerHTML = captionCurrentText;
                captionTypewriterTimer = null;
                // CRITICAL FIX: Do NOT call recenterAndClamp here either!
            }
        }

        captionTypewriterTimer = requestAnimationFrame(typeStep);
    };

    // OLD (v2 OLD; previously replaced v1)
    // const updateCaption = (newText, isV2 = false) => {
    //     if (!captionText || !captionTextWrapper) return;
        
    //     const oldRect = captionsContainer.getBoundingClientRect();
    //     const oldCenterX = oldRect.left + oldRect.width / 2;
    //     const oldCenterY = oldRect.top + oldRect.height / 2;

    //     // --- RTL LOGIC ---
    //     captionText.dir = isRtl ? "rtl" : "ltr";
    //     currentCaptionText = newText;
    //     captionText.innerHTML = newText;

    //     if (isV2) {
    //         // V2 STREAMING MODE: Fixed 50% width, locked background, edge-aligned
    //         captionsContainer.style.width = '50vw';
    //         captionsContainer.style.maxWidth = '800px';
            
    //         // Force the wrappers to stretch so the dark background fills the whole 50vw immediately
    //         captionTextWrapper.style.width = '100%';
    //         captionTextWrapper.style.display = 'block';
            
    //         // Strictly align the text to the edge (Left for standard, Right for RTL)
    //         const alignEdge = isRtl ? "right" : "left";
    //         captionTextWrapper.style.textAlign = alignEdge;
    //         captionText.style.textAlign = alignEdge;
    //         captionText.style.display = 'block'; // Overrides inline-block centering
            
    //     } else {
    //         // LEGACY MODE: Revert to dynamic squishy box sizing and balanced center alignment
    //         captionsContainer.style.width = '';
    //         captionsContainer.style.maxWidth = '';
            
    //         captionTextWrapper.style.width = '';
    //         captionTextWrapper.style.display = '';
    //         captionTextWrapper.style.textAlign = '';
            
    //         captionText.style.textAlign = '';
    //         captionText.style.display = '';
            
    //         textBalancer.balance(captionText);
    //     }

    //     // Use requestAnimationFrame to ensure the browser has rendered the new width
    //     // before we calculate the clamping so it stays perfectly centered!
    //     requestAnimationFrame(() => {
    //         recenterAndClamp(oldCenterX, oldCenterY);
    //     });
    // };

    // OLD (original v1) - worked well on legacy subtitles, so save for future: 
    // // Global Control Functions
    // const updateCaption = (newText, isV2 = false) => {
    //     if (!captionText || !captionTextWrapper) return;
    //     const oldRect = captionsContainer.getBoundingClientRect();
    //     const oldCenterX = oldRect.left + oldRect.width / 2;
    //     const oldCenterY = oldRect.top + oldRect.height / 2;

    //     // --- RTL LOGIC ---
    //     captionText.dir = isRtl ? "rtl" : "ltr";

    //     currentCaptionText = newText;
    //     captionText.innerHTML = newText;
    //     textBalancer.balance(captionText);

    //     setTimeout(() => {
    //         recenterAndClamp(oldCenterX, oldCenterY);
    //     }, 0);
    // };

    const toggleCaptions = () => {
        if (captionsContainer) {
            captionsContainer.classList.toggle('visibility-hidden');
        }
    };
    const showCaptions = (showCaptions) => {
        if (captionsContainer && showCaptions && captions.showCaptionsEnabled && !captions.historyViewActive) {
            captionsContainer.classList.remove('visibility-hidden');
        }
    }
    const hideCaptions = () => {
        if (captionsContainer) {
            captionsContainer.classList.add('visibility-hidden');
        }
    }

    // --- START: updateHistorySubtitles Typewriter animation ---

    // // Original static adding
    // const updateHistorySubtitles = (translation, transcript) => {
    //     const translationItemEl = document.createElement('div');
    //     translationItemEl.innerText = translation;
    //     logTranslation.appendChild(translationItemEl);
    // }
    
    const animationQueueHistorySubtitles = [];
    let isAnimatingHistorySubtitles = false;

    const updateHistorySubtitles = (translation, transcript) => {
        const translationItemEl = document.createElement('div');
        translationItemEl.classList.add('subtitle-line');

        // --- NEW: RTL LOGIC ---
        translationItemEl.dir = isRtl ? "rtl" : "ltr";
        translationItemEl.style.textAlign = isRtl ? "right" : "left";

        // Step 1: temporarily insert full text invisibly to measure height
        translationItemEl.textContent = translation;
        translationItemEl.style.visibility = 'hidden';
        logTranslation.appendChild(translationItemEl);

        const finalHeight = translationItemEl.offsetHeight; // measure height

        // Step 2: clear text but keep reserved height
        translationItemEl.textContent = '';
        translationItemEl.style.visibility = '';
        translationItemEl.style.height = `${finalHeight}px`;

        // Step 3: queue the typewriter animation
        animationQueueHistorySubtitles.push({ element: translationItemEl, text: translation });

        if (!isAnimatingHistorySubtitles) processQueue();
    };

    // --- V2 Real-Time History Subtitles ---
    // ──────────────────────────────────────────────────────────────────
    //  TYPEWRITER ANIMATION ENGINE (HISTORY SUBTITLES BOX)
    // ──────────────────────────────────────────────────────────────────
    function typewriteHistoryBlock(blockEl, targetText, scrollEl, wasNearBottom) {
        blockEl.dataset.targetText = targetText;

        if (blockEl.isTypewriting) return;
        blockEl.isTypewriting = true;

        let lastFrameTime = performance.now();

        function step(now) {
            const current = blockEl.textContent || "";
            const target = blockEl.dataset.targetText || "";

            let matchLen = 0;
            while (matchLen < current.length && 
                   matchLen < target.length && 
                   current[matchLen] === target[matchLen]) {
                matchLen++;
            }

             // ──────────────────────────────────────────────────────────
            // PREVENT FULL-ROW WIPEOUT:
            // If the target extends the current text (even with slight whitespace differences),
            // NEVER erase the line! Preserve what's already on screen and only type the new text!
            // ──────────────────────────────────────────────────────────
            if (matchLen < current.length) {
                const trimmedCurrent = current.trim();
                if (trimmedCurrent.length > 0 && target.includes(trimmedCurrent)) {
                    // Match up to the end of existing text so zero characters are re-typed!
                    matchLen = current.length;
                } else {
                    blockEl.textContent = current.substring(0, matchLen);
                }
            }

            const charsToType = target.length - blockEl.textContent.length;

            if (charsToType > 0) {
                const paceMs = charsToType > 20 ? 4 : (charsToType > 10 ? 7 : 10);
                if (now - lastFrameTime >= paceMs) {
                    const stepSize = charsToType > 25 ? 3 : (charsToType > 12 ? 2 : 1);
                    blockEl.textContent = target.substring(0, blockEl.textContent.length + stepSize);
                    lastFrameTime = now;

                    if (wasNearBottom) {
                        scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: 'auto' });
                    }
                }
                requestAnimationFrame(step);
            } else {
                blockEl.textContent = target;
                blockEl.isTypewriting = false;
                if (wasNearBottom) {
                    scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: 'auto' });
                }
            }
        }

        requestAnimationFrame(step);
    }
    const updateHistorySubtitlesRealtime = (translation, transcript, blockId, sessionId) => {
        const uniqueId = `${sessionId}-${blockId}`;
        let blockEl = logTranslation.querySelector(`.subtitle-line[data-block-id="${uniqueId}"]`);
        
        const scrollEl = logTranslationScrollEl;
        const wasNearBottom = (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight) <= 100;

        if (!blockEl) {
            blockEl = document.createElement('div');
            blockEl.classList.add('subtitle-line');
            blockEl.dataset.blockId = uniqueId;
            blockEl.dir = isRtl ? "rtl" : "ltr";
            blockEl.style.textAlign = isRtl ? "right" : "left";
            logTranslation.appendChild(blockEl);
        }

        // Animate incoming text smoothly character-by-character!
        typewriteHistoryBlock(blockEl, translation, scrollEl, wasNearBottom);
    };
    // OLD (original v1)
    // const updateHistorySubtitlesRealtime = (translation, transcript, blockId, sessionId) => {
    //     // Create a universally unique ID for this specific block
    //     const uniqueId = `${sessionId}-${blockId}`;
    //     let blockEl = logTranslation.querySelector(`.subtitle-line[data-block-id="${uniqueId}"]`);
        
    //     // 1. Check if the user is currently scrolled to the bottom BEFORE we add text
    //     const scrollEl = logTranslationScrollEl;
    //     const wasNearBottom = (scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight) <= 100;

    //     // 2. Create the block if it doesn't exist
    //     if (!blockEl) {
    //         blockEl = document.createElement('div');
    //         blockEl.classList.add('subtitle-line');
    //         blockEl.dataset.blockId = uniqueId;
    //         blockEl.dir = isRtl ? "rtl" : "ltr";
    //         blockEl.style.textAlign = isRtl ? "right" : "left";
    //         logTranslation.appendChild(blockEl);
    //     }

    //     // 3. Instantly update the text
    //     blockEl.textContent = translation; 

    //     // 4. If the user was near the bottom, force the scroll down AFTER the browser calculates the new text wrap height
    //     if (wasNearBottom) {
    //         requestAnimationFrame(() => {
    //             scrollEl.scrollTo({
    //                 top: scrollEl.scrollHeight,
    //                 behavior: 'auto' // 'auto' ensures it snaps instantly so it keeps up with fast streaming words
    //             });
    //         });
    //     }
    // }

    async function processQueue() {
        isAnimatingHistorySubtitles = true;

        while (animationQueueHistorySubtitles.length > 0) {
            const { element, text } = animationQueueHistorySubtitles.shift();
            await typeText(element, text);

            // Step 4: remove fixed height after animation is complete
            element.style.height = '';
        }

        isAnimatingHistorySubtitles = false;
    }

    function typeText(element, text) {
        return new Promise(resolve => {
            let i = 0;
            const interval = setInterval(() => {
                element.textContent += text.charAt(i);
                i++;
                if (i >= text.length) {
                    clearInterval(interval);
                    resolve();
                }
            }, 10); // very fast typing
        });
    }

    // --- END: updateHistorySubtitles Typewriter animation ---

    // // Set up a MutationObserver to detect when new nodes are added
    // Auto scrolls down EVERY time, whether the user has scrolled up or not
    // const logTranslationObserver = new MutationObserver(() => {
    //     // Scroll to the bottom smoothly whenever new content is added
    //     logTranslationScrollEl.scrollTo({
    //         top: logTranslationScrollEl.scrollHeight,
    //         behavior: 'smooth'
    //     });
    // });
    // ONLY auto scrolls down if the user is at the bottom
    const LOG_SCROLL_THRESHOLD = 20; // Define the pixel threshold
    let logScrollHeightBefore = logTranslationScrollEl.scrollHeight;

    const logTranslationObserver = new MutationObserver(mutations => {
        // Before measuring, get old height and scroll position
        const scrollHeight = logTranslationScrollEl.scrollHeight;
        const scrollTop = logTranslationScrollEl.scrollTop;
        const clientHeight = logTranslationScrollEl.clientHeight;

        const addedTextItemHeight = scrollHeight - logScrollHeightBefore;
        const detectionMargin = addedTextItemHeight + LOG_SCROLL_THRESHOLD;
      
        const distanceFromBottom = scrollHeight - scrollTop - clientHeight;

        const scrollTrigger = distanceFromBottom <= detectionMargin;

        logScrollHeightBefore = scrollHeight;
      
        // Defer scrolling to next animation frame so new nodes are laid out
        requestAnimationFrame(() => {
          if (scrollTrigger) {
            logTranslationScrollEl.scrollTo({
              top: logTranslationScrollEl.scrollHeight,
              behavior: 'smooth'
            });
          }
        });
      });
    
    // Start observing for changes in child elements
    logTranslationObserver.observe(logTranslation, {
        childList: true,  // watch for added/removed elements
        subtree: false    // only direct children
    });

    const showHistorySubtitles = (showHistorySubtitles) => {
        if (subtitleHistoryContainer && showHistorySubtitles && captions.showCaptionsEnabled) {
            subtitleHistoryContainer.classList.remove('visibility-hidden');
        }
    }
    const hideHistorySubtitles = () => {
        if (subtitleHistoryContainer) {
            subtitleHistoryContainer.classList.add('visibility-hidden');
        }
    }

    // Font Size Slider Logic
    if (fontSizeSlider) {
        const updateFontSize = () => {
            const oldRect = captionsContainer.getBoundingClientRect();
            const oldCenterX = oldRect.left + oldRect.width / 2;
            const oldCenterY = oldRect.top + oldRect.height / 2;

            const val = fontSizeSlider.value;
            const min = fontSizeSlider.min;
            const max = fontSizeSlider.max;

            captionsContainer.style.fontSize = `${val}px`;
            captionsContainerSample.style.fontSize = `${val}px`;

            const percentage = ((val - min) / (max - min)) * 100;
            fontSizeSlider.style.setProperty('--tellus-value-percent', `${percentage}%`);

            textBalancer.balance(captionText);

            setTimeout(() => {
                recenterAndClamp(oldCenterX, oldCenterY);
            }, 0);
        };

        fontSizeSlider.addEventListener('input', updateFontSize);
        updateFontSize();
    }

    // --- END: Captions Logic ---



    // --- START: Subtitles History Resize Logic ---
    
    const dragElements = subtitleHistoryContainer.querySelectorAll('.drag');
    const scaleElements = subtitleHistoryContainer.querySelectorAll('.scale');

    let isDraggingSH = false;
    let isScalingSH = false;
    let startXSH, startYSH, startLeftSH, startTopSH, startWidthSH, startHeightSH;
    let activeScalerSH = null;

    // --- FIX: Initialize Element Position ---
    // This function runs immediately to fix the initial positioning bug.
    // It converts the CSS `right` positioning to an inline `style.left` positioning.
    // This ensures that scaling from the right-hand side works correctly from the start.
    (function initializePosition() {
        subtitleHistoryContainer.style.left = `${subtitleHistoryContainer.offsetLeft}px`;
        subtitleHistoryContainer.style.top = `${subtitleHistoryContainer.offsetTop}px`;
        subtitleHistoryContainer.style.right = 'auto'; // Remove the influence of the CSS 'right' property
    })();


    // Dragging functionality
    dragElements.forEach(dragElement => {
        dragElement.addEventListener('mousedown', (e) => {
            e.preventDefault();

            isDraggingSH = true;
            startXSH = e.clientX;
            startYSH = e.clientY;
            startLeftSH = subtitleHistoryContainer.offsetLeft;
            startTopSH = subtitleHistoryContainer.offsetTop;

            document.addEventListener('mousemove', onDragSH);
            document.addEventListener('mouseup', onDragEndSH);
        });
    });

    function onDragSH(e) {
        if (!isDraggingSH) return;

        const dx = e.clientX - startXSH;
        const dy = e.clientY - startYSH;

        let newLeft = startLeftSH + dx;
        let newTop = startTopSH + dy;

        // Constrain movement within the viewport
        const containerRect = subtitleHistoryContainer.getBoundingClientRect();
        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;

        if (newLeft < 0) newLeft = 0;
        if (newTop < 0) newTop = 0;
        if (newLeft + containerRect.width > viewportWidth) newLeft = viewportWidth - containerRect.width;
        if (newTop + containerRect.height > viewportHeight) newTop = viewportHeight - containerRect.height;

        subtitleHistoryContainer.style.left = `${newLeft}px`;
        subtitleHistoryContainer.style.top = `${newTop}px`;
    }

    function onDragEndSH() {
        isDraggingSH = false;
        document.removeEventListener('mousemove', onDragSH);
        document.removeEventListener('mouseup', onDragEndSH);
    }

    // Scaling functionality
    scaleElements.forEach(scaler => {
        scaler.addEventListener('mousedown', (e) => {
            e.preventDefault();

            isScalingSH = true;
            activeScalerSH = scaler;
            startXSH = e.clientX;
            startYSH = e.clientY;
            startLeftSH = subtitleHistoryContainer.offsetLeft;
            startTopSH = subtitleHistoryContainer.offsetTop;
            startWidthSH = subtitleHistoryContainer.offsetWidth;
            startHeightSH = subtitleHistoryContainer.offsetHeight;

            document.addEventListener('mousemove', onScaleSH);
            document.addEventListener('mouseup', onScaleEndSH);
        });
    });

    function onScaleSH(e) {
        if (!isScalingSH) return;

        const dx = e.clientX - startXSH;
        const dy = e.clientY - startYSH;
        
        const minWidth = 100;
        const minHeight = 100;

        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;

        if (activeScalerSH.classList.contains('scale-br')) {
            let newWidth = startWidthSH + dx;
            let newHeight = startHeightSH + dy;

            if (newWidth < minWidth) newWidth = minWidth;
            if (newHeight < minHeight) newHeight = minHeight;
            if (startLeftSH + newWidth > viewportWidth) newWidth = viewportWidth - startLeftSH;
            if (startTopSH + newHeight > viewportHeight) newHeight = viewportHeight - startTopSH;

            subtitleHistoryContainer.style.width = `${newWidth}px`;
            subtitleHistoryContainer.style.height = `${newHeight}px`;

        } else if (activeScalerSH.classList.contains('scale-bl')) {
            let newWidth = startWidthSH - dx;
            let newHeight = startHeightSH + dy;
            let newLeft = startLeftSH + dx;

            if (newWidth < minWidth) {
                newWidth = minWidth;
                newLeft = startLeftSH + startWidthSH - minWidth;
            }
            if (newHeight < minHeight) newHeight = minHeight;
            if (newLeft < 0) {
                newWidth = startWidthSH + startLeftSH;
                newLeft = 0;
            }
            if (startTopSH + newHeight > viewportHeight) newHeight = viewportHeight - startTopSH;

            subtitleHistoryContainer.style.width = `${newWidth}px`;
            subtitleHistoryContainer.style.height = `${newHeight}px`;
            subtitleHistoryContainer.style.left = `${newLeft}px`;

        } else if (activeScalerSH.classList.contains('scale-tr')) {
            let newWidth = startWidthSH + dx;
            let newHeight = startHeightSH - dy;
            let newTop = startTopSH + dy;

            if (newWidth < minWidth) newWidth = minWidth;
            if (newHeight < minHeight) {
                newHeight = minHeight;
                newTop = startTopSH + startHeightSH - minHeight;
            }
            if (newTop < 0) {
                newHeight = startHeightSH + startTopSH;
                newTop = 0;
            }
            if (startLeftSH + newWidth > viewportWidth) newWidth = viewportWidth - startLeftSH;

            subtitleHistoryContainer.style.width = `${newWidth}px`;
            subtitleHistoryContainer.style.height = `${newHeight}px`;
            subtitleHistoryContainer.style.top = `${newTop}px`;

        } else if (activeScalerSH.classList.contains('scale-tl')) {
            let newWidth = startWidthSH - dx;
            let newHeight = startHeightSH - dy;
            let newLeft = startLeftSH + dx;
            let newTop = startTopSH + dy;

            if (newWidth < minWidth) {
                newWidth = minWidth;
                newLeft = startLeftSH + startWidthSH - minWidth;
            }
            if (newHeight < minHeight) {
                newHeight = minHeight;
                newTop = startTopSH + startHeightSH - minHeight;
            }
            if (newLeft < 0) {
                newWidth = startWidthSH + startLeftSH;
                newLeft = 0;
            }
            if (newTop < 0) {
                newHeight = startHeightSH + startTopSH;
                newTop = 0;
            }

            subtitleHistoryContainer.style.width = `${newWidth}px`;
            subtitleHistoryContainer.style.height = `${newHeight}px`;
            subtitleHistoryContainer.style.left = `${newLeft}px`;
            subtitleHistoryContainer.style.top = `${newTop}px`;
        }
    }

    function onScaleEndSH() {
        isScalingSH = false;
        activeScalerSH = null;
        document.removeEventListener('mousemove', onScaleSH);
        document.removeEventListener('mouseup', onScaleEndSH);
    }

    // Function to check and adjust element position on resize
    function constrainToViewport() {
        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;
        
        const containerRect = subtitleHistoryContainer.getBoundingClientRect();
        let currentLeft = subtitleHistoryContainer.offsetLeft;
        let currentTop = subtitleHistoryContainer.offsetTop;

        if (currentLeft + containerRect.width > viewportWidth) {
            currentLeft = viewportWidth - containerRect.width;
        }
        if (currentLeft < 0) {
            currentLeft = 0;
        }

        if (currentTop + containerRect.height > viewportHeight) {
            currentTop = viewportHeight - containerRect.height;
        }
        if (currentTop < 0) {
            currentTop = 0;
        }
        
        subtitleHistoryContainer.style.left = `${currentLeft}px`;
        subtitleHistoryContainer.style.top = `${currentTop}px`;



        // Update logScrollHeightBefore for auto scrolling of the subtitle history container
        logScrollHeightBefore = logTranslationScrollEl.scrollHeight;
    }

    // Add event listener for window resize
    window.addEventListener('resize', constrainToViewport);

    // --- END: Subtitles History Resize Logic ---



    function applyGlobalSettings(settings) {
        if (!settings) return;

        const fromWrapper = $("from-language-selector");
        const toWrapper = $("to-language-selector");

        // --- From Language ---
        if (settings.fromLanguage) {
            const isAvailable = settings.fromLanguage === 'auto' || [...fromLanguageSelect.options].some(opt => opt.value === settings.fromLanguage);
            fromLanguageSelect.value = isAvailable ? settings.fromLanguage : 'auto';
            toggleAutoWarning();
        }

        // --- To Language (with custom logic) ---
        if (settings.toLanguage) {
            const isAvailable = [...toLanguageSelect.options].some(opt => opt.value === settings.toLanguage);
            const isStandard = ALL_LANGUAGES.some(lang => lang.code === settings.toLanguage);
            isRtl = RTL_LANGUAGES.includes(settings.toLanguage);
            const toCustomOption = $('to-custom-option');

            if (isAvailable) {
                toLanguageSelect.value = settings.toLanguage;
                if (toCustomOption) toCustomOption.dataset.customValue = '';
            } else if (toCustomOption && !isStandard) {
                toLanguageSelect.value = 'custom';
                toCustomOption.dataset.customValue = settings.toLanguage;
            } else {
                toLanguageSelect.value = 'en';
                if (toCustomOption) toCustomOption.dataset.customValue = '';
            }
        }

        // --- Forcefully update the custom UI to reflect the new state ---
        if (fromWrapper.update) fromWrapper.update();
        if (toWrapper.update) toWrapper.update();

        // --- Volume, Speed & Voice Application ---
        if (settings.volume !== undefined) {
            const linearVolume = Math.pow(settings.volume, 1/3);
            volumeSlider.value = linearVolume;
            updateSliderFillVolume(volumeSlider);
            updateVolumeIcon(volumeSlider.value);
        }
        if (settings.speechSpeed !== undefined) {
            speedSliderEl.value = settings.speechSpeed;
            updateSliderFillSpeed(speedSliderEl);
        }
        if (settings.translationVoice) {
            applyVoice(settings.translationVoice);
        }
    }


    // ──────────────────────────────────────────────────────────────────
    // VOICE REPLICA CONSENT MODAL CONTROLLER
    // ──────────────────────────────────────────────────────────────────
    const voiceConsentModal = $('voiceReplicaConsent');
    const voiceConsentCloseBtns = shadowRoot.querySelectorAll('.voiceReplicaConsentClose');
    const voiceConsentAgreeBtn = $('voiceReplicaAgreeBtn');

    function showVoiceReplicaConsentModal() {
        if (!voiceConsentModal) return;
        voiceConsentModal.classList.remove('display-none');
    }

    function hideVoiceReplicaConsentModal() {
        if (!voiceConsentModal) return;
        voiceConsentModal.classList.add('display-none');
        setEngine('v4-soniox'); // Revert to Ultra Stream if user cancels
    }

    voiceConsentCloseBtns.forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            hideVoiceReplicaConsentModal();
        });
    });

    if (voiceConsentAgreeBtn) {
        voiceConsentAgreeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            voiceConsentAgreeBtn.innerHTML = '<span class="loader"></span>';
            voiceConsentAgreeBtn.disabled = true;

            // Submit consent to Lambda through background.js
            port?.postMessage({ action: 'submitVoiceReplicaConsent' });
        });
    }
    // --- END: VOICE REPLICA CONSENT MODAL LOGIC ---


    // --- START: Login Required Popup ---
    const usageLimitReached = $('usageLimitReached');
    const usageLimitReachedClose = shadowRoot.querySelectorAll('.usageLimitReachedClose');
    usageLimitReachedClose.forEach(btn => {
        btn.addEventListener('click', () => {
            usageLimitReached.classList.add('display-none');
        });
    });
    $('usageLimitReachedUpdatePlan').addEventListener('click', () => {
        usageLimitReached.classList.add('display-none');
    });
    // --- END: Login Required Popup ---

    // --- START: Error Message Popup ---
    const errorMessage = $('errorMessage');
    const errorMessageClose = shadowRoot.querySelectorAll('.errorMessageClose');
    errorMessageClose.forEach(btn => {
        btn.addEventListener('click', () => {
            errorMessage.classList.add('display-none');
        });
    });
    // --- END: Error Message Popup ---



    function populateWarning(msg, type) {
        // Prevent duplicate warning banners from stacking in the DOM
        const existingWarnings = tellusBody.querySelectorAll('.warning');
        for (const w of existingWarnings) {
            if (w.textContent.includes(msg) || (msg.includes("voice mode") && w.textContent.includes("voice mode"))) {
                return; // Already visible!
            }
        }

        const warningElContainer = document.createElement('div');
        if (type === "login") {
            warningElContainer.innerHTML = `
            <div class="warning">
                <div class="warning-svg-squish-protect">
                    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-triangle-alert-icon lucide-triangle-alert"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>
                </div>
                <span>Please sign in at <a style="color: #ffffff;" href="https://tellusai.app/login?error=extension_login_failure" target="_blank">tellusai.app</a> to start translating.</span>
                <button class="warning-close warningClose">
                    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-x-icon lucide-x"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
                </button>
            </div>
            `;
        } else if (type === "upgrade") {
            warningElContainer.innerHTML = `
            <div class="warning">
                <div class="warning-svg-squish-protect">
                    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-triangle-alert-icon lucide-triangle-alert"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>
                </div>
                <span>You’ve reached your free Tellus AI voice trial limit. <a style="color: #ffffff;" href="https://tellusai.app/dashboard" target="_blank">Upgrade to Pro</a> to keep Voice Mode on!</span>
                <button class="warning-close warningClose">
                    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-x-icon lucide-x"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
                </button>
            </div>
            `;
        } else {
            warningElContainer.innerHTML = `
            <div class="warning">
                <div class="warning-svg-squish-protect">
                    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-triangle-alert-icon lucide-triangle-alert"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>
                </div>
                ${msg}
                <button class="warning-close warningClose">
                    <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-x-icon lucide-x"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
                </button>
            </div>
            `;
        }
    
        const warningElement = warningElContainer.firstElementChild;
    
        // Attach close handler to the button inside this warning
        const closeBtn = warningElement.querySelector('.warningClose');
        closeBtn.addEventListener('click', () => {
            warningElement.remove(); // removes the popup from DOM
        });
    
        // Append to container
        tellusBody.appendChild(warningElement);
    }



    function populatePopup(type) {
        if (type === 'usageLimitReached') {
            usageLimitReached.classList.remove('display-none');
        }
        if (type === 'errorMessage' && usageLimitReached.classList.contains('display-none')) {
            errorMessage.classList.remove('display-none');
        }
        if (type === 'warningMessage-unknown') {
            populateWarning("Tellus AI: Unknown error occurred, please try again later...")
        }
    }



    // --- START: Top Floating V4 Update Banner Logic ---
    const updateBannerEl = $('tellus-update-banner');
    const updateBannerCloseBtn = $('tellus-update-banner-close');

    function checkAndShowUpdateBanner() {
        if (!updateBannerEl) return;
        chrome.storage.local.get({ 'notice_dismissed': false }, (res) => {
            // Only show if not previously dismissed AND the extension is currently visible
            if (!res.notice_dismissed && !uiContainer.classList.contains('display-none')) {
                updateBannerEl.classList.remove('display-none');
            } else {
                updateBannerEl.classList.add('display-none');
            }
        });
    }

    if (updateBannerCloseBtn) {
        updateBannerCloseBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (updateBannerEl) updateBannerEl.classList.add('display-none');
            chrome.storage.local.set({ 'notice_dismissed': true });
        });
    }
    // --- END: Top Floating V4 Update Banner Logic ---


    // --- START: Settings Menu ---

    const settingsContainer = $("settings");
    const settingsMenu = $("settings-menu");

    settingsContainer.addEventListener('click', () => {
        const isMenuVisible = !settingsMenu.classList.contains("display-none");
        if (isMenuVisible) {
            settingsMenu.classList.add("display-none");
        } else {
            settingsMenu.classList.remove("display-none");
        }
    });

    // --- Logic for the buttons INSIDE the menu ---

    $("resize").addEventListener('click', (e) => {
        e.stopPropagation();
        const tellus = $("tellus");
        const currentSize = tellus.getAttribute("menu-type");
        const newSize = currentSize === "tiny" ? "main" : "tiny";
        
        uiContainer.setAttribute("menu-type", newSize);
        tellusBody.setAttribute("global-menu-type", newSize);
        
        // When changing back to the main view, reset any position changes.
        if (newSize === 'main') {
            uiContainer.style.left = '';
            uiContainer.style.top = '';
        }
        
        settingsMenu.classList.add("display-none");
    });

    $("info").addEventListener('click', (e) => {
        e.stopPropagation(); 

        $("infoContainer").classList.toggle("display-none");
        uiContainer.classList.add('display-none');
        tellusBody.setAttribute('state', 'closed');

        // Always close the menu after an action
        settingsMenu.classList.add("display-none");
    });

    $("infoClose").addEventListener('click', (e) => {
        e.stopPropagation(); 

        $("infoContainer").classList.toggle("display-none");
        uiContainer.classList.remove('display-none');
        tellusBody.setAttribute('state', 'open');
    });

    // --- END: Settings Menu ---



    // --- START: Voice Switcher ---

    const voiceButton = $('voice');
    const voiceMenu = voiceButton.querySelector('.voice-menu');
    const voiceItems = voiceMenu.querySelectorAll('.voice-item');

    function applyVoice(voiceName) {
        if (!['nova', 'echo'].includes(voiceName)) {
            voiceName = 'nova';
        }
        voiceItems.forEach(item => {
            item.classList.remove('active');
            if (item.dataset.voice === voiceName) {
                item.classList.add('active');
            }
        });
    }

    function setVoice(voiceName) {
        applyVoice(voiceName);
        chrome.storage.local.set({ 'translationVoice': voiceName });
        try {
            port?.postMessage({
                action: 'setVoice',
                translationVoice: voiceName
            });
        } catch (e) { /* This error is fine */ }
    }

    function initializeVoice() {
        chrome.storage.local.get('translationVoice', (result) => {
            const savedVoice = result['translationVoice'] || 'nova'; // Default to the 'nova' voice
            applyVoice(savedVoice);
        });
    }

    voiceButton.addEventListener('click', (e) => {
        e.stopPropagation(); 
        voiceButton.classList.toggle('open');
        ccTypeButton.classList.remove('open');
        themeButton.classList.remove('open');
        ccSizeButton.classList.remove('open');
    });

    voiceItems.forEach(item => {
        item.addEventListener('click', (e) => {
            e.stopPropagation();
            const newVoice = item.dataset.voice;
            setVoice(newVoice);
            voiceButton.classList.remove('open');
        });
    });

    initializeVoice();

    // --- END: Voice Switcher ---




    // --- START: CC Type Switcher ---

    const ccTypeButton = $('cc-type');
    const ccTypeMenu = ccTypeButton.querySelector('.cc-type-menu');
    const ccTypeItems = ccTypeMenu.querySelectorAll('.cc-type-item');

    function applyCCType(ccTypeName) {
        if (!['normal', 'history'].includes(ccTypeName)) {
            ccTypeName = 'history';
        }
        ccTypeItems.forEach(item => {
            item.classList.remove('active');
            if (item.dataset.ccType === ccTypeName) {
                item.classList.add('active');
            }
        });
        if (ccTypeName === 'normal') applyNormalCaptions();
        if (ccTypeName === 'history') applyHistoryCaptions();
    }

    function setCCType(ccTypeName) {
        applyCCType(ccTypeName);
        chrome.storage.local.set({ 'ccType': ccTypeName });
        try {
            chrome.runtime.sendMessage({
                action: 'broadcastCCType',
                ccType: ccTypeName
            });
        } catch (e) { /* This error is fine */ }
    }

    function initializeCCType() {
        chrome.storage.local.get('ccType', (result) => {
            const savedCCType = result['ccType'] || 'history'; // Default to the 'history' CC type
            applyCCType(savedCCType);
        });
    }

    ccTypeButton.addEventListener('click', (e) => {
        e.stopPropagation(); 
        ccTypeButton.classList.toggle('open');
        voiceButton.classList.remove('open');
        themeButton.classList.remove('open');
        ccSizeButton.classList.remove('open');
    });

    ccTypeItems.forEach(item => {
        item.addEventListener('click', (e) => {
            e.stopPropagation();
            const newCCType = item.dataset.ccType;
            setCCType(newCCType);
            ccTypeButton.classList.remove('open');
        });
    });

    initializeCCType();

    // --- END: CC Type Switcher ---

    

    // --- START: Theme Switcher ---

    const themeButton = $('theme');
    const themeMenu = themeButton.querySelector('.theme-menu');
    const themeItems = themeMenu.querySelectorAll('.theme-item');

    function applyTheme(themeName) {
        if (!['light', 'dark', 'device'].includes(themeName)) {
            themeName = 'dark';
        }
        tellusBody.setAttribute('theme', themeName);
        themeItems.forEach(item => {
            item.classList.remove('active');
            if (item.dataset.theme === themeName) {
                item.classList.add('active');
            }
        });
    }

    // Broadcast theme
    function setAndBroadcastTheme(themeName) {
        applyTheme(themeName);
        chrome.storage.local.set({ 'theme': themeName });
        try {
            chrome.runtime.sendMessage({
                action: 'broadcastTheme',
                theme: themeName
            });
        } catch (e) { /* This error is fine */ }
    }

    function initializeTheme() {
        chrome.storage.local.get('theme', (result) => {
            const savedTheme = result['theme'] || 'dark'; // Default to dark
            applyTheme(savedTheme);
        });
    }

    themeButton.addEventListener('click', (e) => {
        e.stopPropagation(); 
        themeButton.classList.toggle('open');
        ccTypeButton.classList.remove('open');
        voiceButton.classList.remove('open');
        ccSizeButton.classList.remove('open');
    });

    themeItems.forEach(item => {
        item.addEventListener('click', (e) => {
            e.stopPropagation();
            const newTheme = item.dataset.theme;
            // Use the new master function here
            setAndBroadcastTheme(newTheme);
            themeButton.classList.remove('open');
        });
    });

    initializeTheme();

    // --- END: Theme Switcher ---






    // --- START: CC Size Slider ---

    const ccSizeButton = $('cc-size');
    const ccMenu = ccSizeButton.querySelector('.cc-menu');

    function updateSliderFillCCSize(slider) {
        const min = slider.min;
        const max = slider.max;
        const val = slider.value;
        const percentage = ((val - min) / (max - min)) * 100;
        slider.style.setProperty('--tellus-value-percent', `${percentage}%`);
    }

    function applyFontSize(size) {
        if (!captionsContainer || !fontSizeSlider) return;
        captionsContainer.style.fontSize = `${size}px`;
        captionsContainerSample.style.fontSize = `${size}px`;
        fontSizeSlider.value = size;
        updateSliderFillCCSize(fontSizeSlider);
        if (window.textBalancer && typeof window.recenterAndClamp === 'function') {
            const oldRect = captionsContainer.getBoundingClientRect();
            const oldCenterX = oldRect.left + oldRect.width / 2;
            const oldCenterY = oldRect.top + oldRect.height / 2;
            
            textBalancer.balance(captionText);

            setTimeout(() => {
                recenterAndClamp(oldCenterX, oldCenterY);
            }, 0);
        }
    }

    function initializeFontSize() {
        chrome.storage.local.get({ 'captionFontSize': 22 }, (result) => {
            const savedSize = result.captionFontSize;
            applyFontSize(savedSize); // Apply the loaded or default size
        });
    }

    ccSizeButton.addEventListener('click', (e) => {
        e.stopPropagation();
        ccSizeButton.classList.toggle('open');
        ccTypeButton.classList.remove('open');
        voiceButton.classList.remove('open');
        themeButton.classList.remove('open');
    });

    fontSizeSlider.addEventListener('input', () => {
        const newSize = fontSizeSlider.value;
        applyFontSize(newSize);
        chrome.storage.local.set({ 'captionFontSize': newSize });
    });

    ccMenu.addEventListener('click', (e) => {
        e.stopPropagation();
    });

    initializeFontSize();

    // --- END: CC Size Slider ---



    // --- START: Volume Slider ---

    // 1. Get references to all the elements we need to work with
    const volumeSlider = $('volumeSlider');
    const volumeHighIcon = $('volumeHigh');
    const volumeLowIcon = $('volumeLow');
    const volumeOffIcon = $('volumeOff');

    // 2. Function to update the slider's visual fill
    function updateSliderFillVolume(slider) {
        const min = +slider.min || 0;
        const max = +slider.max || 1;
        const value = +slider.value;
        const percentage = ((value - min) / (max - min)) * 100;
        slider.style.setProperty('--tellus-value-percent', `${percentage}%`);
    }

    // 3. Function to update which volume icon is visible
    function updateVolumeIcon(value) {
        const volume = parseFloat(value);

        // Hide all icons by default, then show the correct one.
        // This is a clean way to manage the state.
        volumeHighIcon.style.display = 'none';
        volumeLowIcon.style.display = 'none';
        volumeOffIcon.style.display = 'none';

        if (volume >= 0.5) {
            // High volume
            volumeHighIcon.style.display = 'block';
        } else if (volume > 0) { // Catches anything from 0.01 to 0.49
            // Low volume
            volumeLowIcon.style.display = 'block';
        } else { // Volume is exactly 0
            // Muted
            volumeOffIcon.style.display = 'block';
        }
    }

    // 4. Listen for the 'input' event on the slider
    volumeSlider.addEventListener('input', () => {
        // When the slider moves, run both update functions
        updateSliderFillVolume(volumeSlider);
        updateVolumeIcon(volumeSlider.value);
    });

    // 5. Run both functions once on page load to set the initial state correctly
    document.addEventListener('DOMContentLoaded', () => {
        updateSliderFillVolume(volumeSlider);
        updateVolumeIcon(volumeSlider.value);
    });

    // --- END: Volume Slider ---


    // --- START: Speed Slider ---
    const speedSliderEl = $('speedSlider');
    const speedValueEl = $('speed-value');

    function updateSliderFillSpeed(slider) {
        const min = +slider.min || 0.5;
        const max = +slider.max || 2.0;
        const value = +slider.value;
        const percentage = ((value - min) / (max - min)) * 100;
        slider.style.setProperty('--tellus-value-percent', `${percentage}%`);
        speedValueEl.textContent = value.toFixed(2) + 'x';
    }

    speedSliderEl.addEventListener('input', (event) => {
        updateSliderFillSpeed(speedSliderEl);
        // We broadcast change immediately on drag for real-time updates!
        try {
            port?.postMessage({
                action: 'setSpeed',
                speed: parseFloat(event.target.value)
            });
        } catch(e) {}
    });

    document.addEventListener('DOMContentLoaded', () => {
        updateSliderFillSpeed(speedSliderEl);
    });
    // --- END: Speed Slider ---



    // ---### START: Language Data and Population ####---

    // --- RTL Language Support ---
    // Languages with right-aligned text in the subtitles
    let isRtl = false;
    const RTL_LANGUAGES = ['ar', 'he', 'fa', 'ur', 'ps', 'sd', 'yi']; // Arabic, Hebrew, Persian, Urdu (as well as Pashto, Sindhi, and Yiddish, which have not yet been added as supported languages but are here just in case)

    // --- PIPELINE LANGUAGE CATALOGS ---
    const ALL_LANGUAGES = [
        { name: "Afrikaans", code: "af" }, { name: "Albanian", code: "sq" }, { name: "Arabic", code: "ar" },
        { name: "Armenian", code: "hy" }, { name: "Asturian", code: "ast" }, { name: "Azerbaijani", code: "az" },
        { name: "Basque", code: "eu" }, { name: "Belarusian", code: "be" }, { name: "Bengali", code: "bn" },
        { name: "Bosnian", code: "bs" }, { name: "Bulgarian", code: "bg" }, { name: "Cantonese", code: "yue" },
        { name: "Catalan", code: "ca" }, { name: "Cebuano", code: "ceb" }, { name: "Chinese", code: "zh" },
        { name: "Croatian", code: "hr" }, { name: "Czech", code: "cs" }, { name: "Danish", code: "da" },
        { name: "Dutch", code: "nl" }, { name: "English", code: "en" }, { name: "Estonian", code: "et" },
        { name: "Filipino", code: "fil" }, { name: "Finnish", code: "fi" }, { name: "French", code: "fr" },
        { name: "Galician", code: "gl" }, { name: "German", code: "de" }, { name: "Greek", code: "el" },
        { name: "Gujarati", code: "gu" }, { name: "Hebrew", code: "he" }, { name: "Hindi", code: "hi" },
        { name: "Hungarian", code: "hu" }, { name: "Icelandic", code: "is" }, { name: "Indonesian", code: "id" },
        { name: "Italian", code: "it" }, { name: "Japanese", code: "ja" }, { name: "Javanese", code: "jv" },
        { name: "Kannada", code: "kn" }, { name: "Kazakh", code: "kk" }, { name: "Korean", code: "ko" },
        { name: "Kyrgyz", code: "ky" }, { name: "Latvian", code: "lv" }, { name: "Lithuanian", code: "lt" },
        { name: "Macedonian", code: "mk" }, { name: "Malay", code: "ms" }, { name: "Malayalam", code: "ml" },
        { name: "Maori", code: "mi" }, { name: "Marathi", code: "mr" }, { name: "Nepali", code: "ne" },
        { name: "Norwegian", code: "no" }, { name: "Persian", code: "fa" }, { name: "Polish", code: "pl" },
        { name: "Portuguese", code: "pt" }, { name: "Punjabi", code: "pa" }, { name: "Romanian", code: "ro" },
        { name: "Russian", code: "ru" }, { name: "Serbian", code: "sr" }, { name: "Slovak", code: "sk" },
        { name: "Slovenian", code: "sl" }, { name: "Spanish", code: "es" }, { name: "Swahili", code: "sw" },
        { name: "Swedish", code: "sv" }, { name: "Tagalog", code: "tl" }, { name: "Tajik", code: "tg" },
        { name: "Tamil", code: "ta" }, { name: "Telugu", code: "te" }, { name: "Thai", code: "th" },
        { name: "Turkish", code: "tr" }, { name: "Ukrainian", code: "uk" }, { name: "Urdu", code: "ur" },
        { name: "Vietnamese", code: "vi" }, { name: "Welsh", code: "cy" }
    ];

    const SONIOX_LANG_CODES = new Set([
        "af", "sq", "ar", "az", "eu", "be", "bn", "bs", "bg", "ca", "zh", "hr", "cs", "da", "nl",
        "en", "et", "fi", "fr", "gl", "de", "el", "gu", "he", "hi", "hu", "id", "it", "ja", "kn",
        "kk", "ko", "lv", "lt", "mk", "ms", "ml", "mr", "no", "fa", "pl", "pt", "pa", "ro", "ru",
        "sr", "sk", "sl", "es", "sw", "sv", "tl", "ta", "te", "th", "tr", "uk", "ur", "vi", "cy"
    ]);

    const QWEN_LANG_CODES = new Set([
        "ar", "zh", "cs", "da", "nl", "en", "fil", "fi", "fr", "de", "he", "hi", "is", "id", "it",
        "ja", "ko", "ms", "no", "fa", "pl", "pt", "ru", "es", "sv", "th", "tr", "ur", "vi"
    ]);

    function getLanguagesForPipeline(pipeline) {
        if (pipeline === 'v4-soniox') {
            return ALL_LANGUAGES.filter(lang => SONIOX_LANG_CODES.has(lang.code));
        }
        if (pipeline === 'v3-qwen') {
            return ALL_LANGUAGES.filter(lang => QWEN_LANG_CODES.has(lang.code));
        }
        return ALL_LANGUAGES; // 'legacy' supports all
    }

    const fromLanguageSelect = $("fromLanguageSelect");
    const toLanguageSelect = $("toLanguageSelect");
    const fromLanguageWrapper = $("from-language-selector");
    const toLanguageWrapper = $("to-language-selector");

    const autoWarning = shadowRoot.querySelector('#from-language-selector .auto-warning');
    function toggleAutoWarning() {
        if (!autoWarning) return;
        if (fromLanguageSelect.value === "auto") {
            autoWarning.classList.remove('display-none');
        } else {
            autoWarning.classList.add('display-none');
        }
    }

    /**
     * Builds the custom UI around a <select> element.
     * This is now robust and handles a "Custom" input field for the 'To' language.
     */
    function initializeCustomSelect(wrapper) {
        const selectElement = wrapper.querySelector('.language-select');
        if (!selectElement) return;
        if (wrapper.querySelector('.custom-select-trigger')) return;
    
        const trigger = document.createElement('div');
        trigger.className = 'custom-select-trigger';
        wrapper.appendChild(trigger);
        
        const selectedValueSpan = document.createElement('span');
        selectedValueSpan.className = 'selected-value';
        trigger.appendChild(selectedValueSpan);
    
        let customInput = null;
    
        // --- Custom Input Logic for 'To' Language ---
        if (wrapper.id === 'to-language-selector') {
            customInput = document.createElement('input');
            customInput.name = 'to-custom-option-input';
            customInput.type = 'text';
            customInput.className = 'custom-language-input';
            customInput.placeholder = 'Enter language...';
            customInput.style.display = 'none';
            customInput.maxLength = 33;
            trigger.appendChild(customInput);
    
            // Event listener for typing in the custom input
            customInput.addEventListener('input', () => {
                const toCustomOption = selectElement.querySelector('#to-custom-option');
                if (toCustomOption) {
                    toCustomOption.dataset.customValue = customInput.value;
                }
                selectElement.dispatchEvent(new Event('change'));
            });
    
            customInput.addEventListener('click', (e) => e.stopPropagation());
    
            customInput.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === 'Escape') {
                    event.preventDefault();
                    customInput.blur();
                    wrapper.classList.remove('open');
                }
            });
        }
    
        const customOptions = document.createElement('div');
        customOptions.className = 'custom-options';
        wrapper.appendChild(customOptions);
    
        function updateCustomUI() {
            const selectedOption = selectElement.options[selectElement.selectedIndex];
            if (!selectedOption) return;
    
            if (customInput && selectElement.value === 'custom') {
                selectedValueSpan.style.display = 'none';
                customInput.style.display = 'block';
                const toCustomOption = selectElement.querySelector('#to-custom-option');
                customInput.value = toCustomOption.dataset.customValue || '';
            } else {
                if (customInput) {
                    selectedValueSpan.style.display = 'block';
                    customInput.style.display = 'none';
                }
                selectedValueSpan.textContent = selectedOption.textContent;
            }
    
            [...customOptions.children].forEach(optionEl => {
                optionEl.classList.remove('selected');
                if (optionEl.dataset.value === selectElement.value) {
                    optionEl.classList.add('selected');
                    if (wrapper.classList.contains('open')) {
                        optionEl.scrollIntoView({ block: 'nearest' });
                    }
                }
            });
        }
    
        function buildCustomOptions() {
            customOptions.innerHTML = '';
            [...selectElement.options].forEach(option => {
                const optionEl = document.createElement('div');
                optionEl.className = 'custom-option';
                optionEl.textContent = option.textContent;
                optionEl.dataset.value = option.value;
                customOptions.appendChild(optionEl);
    
                optionEl.addEventListener('click', (e) => {
                    e.stopPropagation();
                    selectElement.value = option.value;
                    selectElement.dispatchEvent(new Event('change'));
                    wrapper.classList.remove('open');
                    
                    // If the user specifically clicked the "Custom" option, focus the input field.
                    if (option.id === 'to-custom-option' && customInput) {
                        // Use a minimal timeout to ensure the element is visible before focusing.
                        setTimeout(() => customInput.focus(), 0);
                    }
                });
            });
        }
    
        wrapper.update = updateCustomUI;
        wrapper.buildOptions = buildCustomOptions;

        buildCustomOptions();
        updateCustomUI();
    
        selectElement.addEventListener('change', updateCustomUI);

        selectElement.addEventListener('keydown', (event) => {
            if (!wrapper.classList.contains('open')) return;
            if (event.key === 'Enter' || event.key === 'Escape') {
                event.preventDefault();
                wrapper.classList.remove('open');
                selectElement.blur();
            }
        });
    
        wrapper.addEventListener('click', (event) => {
            event.preventDefault();
            if (event.target.classList.contains('custom-option') || event.target.tagName === 'INPUT') return;
            const isOpen = wrapper.classList.toggle('open');
            if (isOpen) {
                setTimeout(() => selectElement.focus(), 0);
            } else {
                selectElement.blur();
            }
        });
    }

    /**
     * Creates the <option> elements for both language dropdowns.
     */
    /**
     * Dynamically populates dropdowns and ensures fallback defaults:
     * - From Language falls back to 'auto' if unsupported.
     * - To Language falls back to 'en' if unsupported.
     */
    function populateDropdowns(pipeline = currentActiveEngine) {
        const availableLangs = getLanguagesForPipeline(pipeline);
        const prevFrom = fromLanguageSelect.value || "auto";
        let prevTo = toLanguageSelect.value || "en";

        // If previously custom in legacy, preserve customValue
        const toCustomOption = $('to-custom-option');
        const customValue = toCustomOption?.dataset?.customValue || '';

        // 1. Rebuild From Language
        fromLanguageSelect.innerHTML = '<option value="auto">Auto-Detect</option>';
        availableLangs.forEach(lang => {
            const opt = document.createElement('option');
            opt.value = lang.code;
            opt.textContent = lang.name;
            fromLanguageSelect.appendChild(opt);
        });

        // 2. Rebuild To Language
        toLanguageSelect.innerHTML = '';
        if (pipeline === 'legacy') {
            toLanguageSelect.innerHTML = '<option id="to-custom-option" value="custom" data-custom-value="">Custom (Experimental)</option>';
        }
        availableLangs.forEach(lang => {
            const opt = document.createElement('option');
            opt.value = lang.code;
            opt.textContent = lang.name;
            toLanguageSelect.appendChild(opt);
        });

        // 3. Fallback checks
        const isFromValid = prevFrom === "auto" || availableLangs.some(l => l.code === prevFrom);
        const newFrom = isFromValid ? prevFrom : "auto";
        fromLanguageSelect.value = newFrom;

        let newTo = "en";
        if (prevTo === 'custom' && pipeline === 'legacy') {
            newTo = 'custom';
            const newCustomOpt = $('to-custom-option');
            if (newCustomOpt) newCustomOpt.dataset.customValue = customValue;
        } else if (availableLangs.some(l => l.code === prevTo)) {
            newTo = prevTo;
        }
        toLanguageSelect.value = newTo;

        isRtl = RTL_LANGUAGES.includes(newTo);

        // 4. Rebuild Custom UI containers
        if (fromLanguageWrapper?.buildOptions) fromLanguageWrapper.buildOptions();
        if (toLanguageWrapper?.buildOptions) toLanguageWrapper.buildOptions();
        if (fromLanguageWrapper?.update) fromLanguageWrapper.update();
        if (toLanguageWrapper?.update) toLanguageWrapper.update();

        toggleAutoWarning();

        // 5. If values had to fall back, persist and notify backend
        if (newFrom !== prevFrom || newTo !== prevTo) {
            chrome.storage.session.set({ fromLanguage: newFrom });
            chrome.storage.local.set({ toLanguage: newTo });
            sendLanguageUpdate();
        }
    }

    /**
     * Sends the current language settings to the background script to be saved and used.
     * This is now smart enough to handle the custom language value.
     */
    function sendLanguageUpdate() {
        let fromValue = fromLanguageSelect.value;
        let toValue = toLanguageSelect.value;

        isRtl = RTL_LANGUAGES.includes(toLanguageSelect.value);

        // If the selected option is 'custom', get the real value from our data attribute.
        if (toValue === 'custom') {
            const customOption = $('to-custom-option');
            toValue = customOption.dataset.customValue || ''; // Send the typed text or an empty string
        }

        try {
            port?.postMessage({
                action: 'setLanguages',
                from: fromValue,
                to: toValue
            });
        } catch (e) { /* This error is fine */ }
    }

    populateDropdowns(currentActiveEngine);

    initializeCustomSelect(fromLanguageWrapper);
    initializeCustomSelect(toLanguageWrapper);

    let timeoutIdLangUpdate;
    const DEBOUNCE_DELAY = 1000; // If user is writing to search their desired language in the dropdown, this prevents spamming updates to server
    function scheduleUpdate() {
        clearTimeout(timeoutIdLangUpdate);
        timeoutIdLangUpdate = setTimeout(sendLanguageUpdate, DEBOUNCE_DELAY);
    }
    fromLanguageSelect.addEventListener('change', scheduleUpdate);
    toLanguageSelect.addEventListener('change', scheduleUpdate);

    toggleAutoWarning(); // Ensure warning is shown/hidden based on initial value
    fromLanguageSelect.addEventListener('change', toggleAutoWarning);

    // ---### END: Language Data and Population ####---



    // --- START: Close When Clicking Outside ---

    // --- Logic to close the menu when clicking outside ---
    document.addEventListener('click', (event) => {
        // Use composedPath() to get the true path of the click, even through shadow DOMs.
        const path = event.composedPath();
        const clickedElement = path[0]; // The actual element that was clicked.

        // The following if blocks test if any popup/menu if opened AND if click was outside it,
        // and if true, we close that popup/menu:

        // --- Voice Replica Consent Modal Check ---
        if (voiceConsentModal && !voiceConsentModal.classList.contains('display-none') && !voiceConsentModal.contains(clickedElement)) {
            hideVoiceReplicaConsentModal();
        }

        // --- Usage Limited Reached Popup ---
        if (!usageLimitReached.classList.contains('display-none') && !usageLimitReached.contains(clickedElement)) {
            usageLimitReached.classList.add('display-none');
        }

        // --- Error Message Popup ---
        if (!errorMessage.classList.contains('display-none') && !errorMessage.contains(clickedElement)) {
            errorMessage.classList.add('display-none');
        }

        // --- Settings Menu Check ---
        if (!settingsMenu.classList.contains("display-none") && !settingsContainer.contains(clickedElement)) {
            settingsMenu.classList.add("display-none");
        }

        // --- Voice Menu Check ---
        if (voiceButton.classList.contains('open') && !voiceButton.contains(clickedElement)) {
            voiceButton.classList.remove('open');
        }

        // --- CC Type Menu Check ---
        if (ccTypeButton.classList.contains('open') && !ccTypeButton.contains(clickedElement)) {
            ccTypeButton.classList.remove('open');
        }

        // --- CC Size Slider Check ---
        if (ccSizeButton.classList.contains('open') && !ccSizeButton.contains(clickedElement)) {
            ccSizeButton.classList.remove('open');
        }

        // --- Theme Menu Check ---
        if (themeButton.classList.contains('open') && !themeButton.contains(clickedElement)) {
            themeButton.classList.remove('open');
        }

        // --- Language Selector Check ---
        // Find all open dropdowns.
        const openDropdowns = shadowRoot.querySelectorAll('.language-selector-wrapper.open');
        openDropdowns.forEach(wrapper => {
            if (!wrapper.contains(clickedElement)) {
                wrapper.classList.remove('open');
            }
        });

        // --- START: Info Popup ---
        const infoContainer = $("infoContainer");
        // We also check that the click wasn't on the 'info' button itself, which prevents
        // the popup from closing the instant it opens.
        if (!infoContainer.classList.contains("display-none") && !infoContainer.contains(clickedElement) && clickedElement.id !== 'info') {
            infoContainer.classList.add("display-none");
            uiContainer.classList.add('display-none'); // Also, re-show the main UI if it was hidden
            tellusBody.setAttribute('state', 'closed');
        }
        // --- END: Info Popup ---

    });

    // --- END: Close When Clicking Outside ---


    // --- START: Close Menus with Escape Key ---

    // This single listener handles the Escape key for all relevant pop-up menus.
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            const isVoiceMenuOpen = voiceButton.classList.contains('open');
            const isThemeMenuOpen = themeButton.classList.contains('open');
            const isCcMenuOpen = ccSizeButton.classList.contains('open');
            const isCcTypeOpen = ccTypeButton.classList.contains('open');

            if (isVoiceMenuOpen || isThemeMenuOpen || isCcMenuOpen || isCcTypeOpen) {
                event.preventDefault()
                voiceButton.classList.remove('open');
                themeButton.classList.remove('open');
                ccSizeButton.classList.remove('open');
                ccTypeButton.classList.remove('open');
            }
        }
    });

    // --- END: Close Menus with Escape Key ---



    let port;
    let heartbeatInterval;
    let tokenRefreshInterval;

    // Prevents duplicate voice limit warnings from stacking on top of each other
    let hasShownVoiceLimitWarning = false;

    // Establish a persistent connection to the background script
    function setupPort() {
        try {
            port = chrome.runtime.connect({ name: "content-script-connection" });
            port.onDisconnect.addListener(() => { // When the connection is lost, set it up again; Handles cases where the background script is updated or crashes
                // Connection to background script was lost. Attempt to reconnect.
                port = null;
                if (heartbeatInterval) {
                    clearInterval(heartbeatInterval);
                    heartbeatInterval = null;
                }
                setTimeout(setupPort, 500); // Attempt to reconnect after a short delay
            });
            port.onMessage.addListener((response) => {
                // Intercept missing consent during session start
                if (response.action === "voiceReplicaConsentRequired") {
                    loader(false);
                    listening(false);
                    updateButtons(false, false);
                    showVoiceReplicaConsentModal();
                }
                // Handle consent success & auto-restart translation
                if (response.action === "voiceReplicaConsentSuccess") {
                    if (voiceConsentAgreeBtn) {
                        voiceConsentAgreeBtn.innerHTML = 'I Agree & Enable';
                        voiceConsentAgreeBtn.disabled = false;
                    }
                    if (voiceConsentModal) voiceConsentModal.classList.add('display-none');
                    setEngine('v3-qwen');
                    
                    // Auto-start translation now that consent is permanently saved in DynamoDB!
                    setTimeout(() => {
                        startButtonEl.click();
                    }, 150);
                }
                if (response.action === "voiceReplicaConsentFailed") {
                    if (voiceConsentAgreeBtn) {
                        voiceConsentAgreeBtn.innerHTML = 'I Agree & Enable';
                        voiceConsentAgreeBtn.disabled = false;
                    }
                    hideVoiceReplicaConsentModal();
                    populateWarning("Could not save consent. Please try again later.");
                }
                if (response.settings && response.settings.planId) {
                    updateEnginePlanEligibility(response.settings.planId);
                }
                if (response.action === "updateUserPlan") {
                    updateEnginePlanEligibility(response.planId);
                    // Re-enable voice UI if user upgraded without refreshing the tab
                    if (response.planId === 'pro_tier_mo' || response.planId === 'pro_plus_tier_mo') {
                        speechAllowed = true;
                        if (speechButton) {
                            speechButton.disabled = false;
                            applySpeechUIState();
                        }
                        if (volumeControlEl) {
                            volumeControlEl.removeAttribute('title');
                        }
                    }
                }
                if (response.action === "updateActivePipeline") {
                    applyEngineUI(response.pipeline);
                }
                if (response.action === "updateState") {
                    updateButtons(response.isRecording, response.isRecordingThisTab);
                    applyGlobalSettings(response.settings);
                    if (response.settings && response.settings.planId) {
                        updateEnginePlanEligibility(response.settings.planId);
                    }
                }
                if (response.action === "updateCaption") {
                    listening(false);
                    updateCaption(response.text, response.isV2);
                    // Self-healing: Since caption updates only occur during active recording,
                    // ensure the UI reflects the recording state by showing the end button,
                    // hiding the start button, disabling loading, and confirming listening is off.
                    loader(false);
                    updateButtons(true, true); // Assumes recording is active on this tab during caption updates
                    // Optionally we can change the code in background.js forwarding "updateCaption" to include
                    //  the 'isRecording' and 'isRecordingThisTab' for accuracy instead of assuming (true, true)
                }
                if (response.action === "showCaptions") {
                    captions.captionsActive = true;
                    showCaptions(response.showCaptions);
                }
                if (response.action === "hideCaptions") {
                    captions.captionsActive = false;
                    hideCaptions();
                }
                if (response.action === "updateHistorySubtitles") {
                    updateHistorySubtitles(response.translation, response.transcript);
                }
                if (response.action === "updateV2HistorySubtitle") {
                    listening(false);
                    updateButtons(true, true); 

                    if (response.translation.trim()) {
                        // CRITICAL: Only updates the History Box. Does NOT force the video overlay open!
                        updateHistorySubtitlesRealtime(response.translation, response.transcript, response.blockId, response.sessionId);
                    }
                }
                if (response.action === "doNotAllowSpeech") {
                    speechAllowed = false;
                    speech.showSpeechEnabled = false;
                    applySpeechUIState();
                    chrome.storage.local.set({ 'speechOn': false });

                    allowHideCaption = false;
                    if (!captions.showCaptionsEnabled) {
                        toggleCaptionsState(); // Force subtitles on so user doesn't miss speech
                    }

                    if (speechButton) {
                        speechButton.disabled = true;
                        speechButton.classList.remove('active');
                        speechButton.setAttribute('title', 'Upgrade to use Voice Mode');
                    }

                    if (volumeControlEl) {
                        volumeControlEl.classList.add('volume-disabled');
                        volumeControlEl.setAttribute('title', 'Upgrade to use Voice Mode');
                    }

                    // Display warning once per session (supports both tierCategory and legacy tier)
                    const voiceTier = response.tierCategory || response.tier;
                    if (response.freeTierUsageStop && !hasShownVoiceLimitWarning) {
                        hasShownVoiceLimitWarning = true;
                        if (voiceTier === 'not_eligible') {
                            populateWarning("You’ve reached your 3-minute Voice Mode preview. Upgrade to Pro to unlock AI Voice!");
                        } else if (voiceTier === 'free') {
                            populateWarning("You’ve reached your free Tellus AI voice trial limit. Upgrade to Pro to keep Voice Mode on!", "upgrade");
                        } else {
                            populateWarning("You’ve reached your monthly Voice Mode hours limit. Continuing with live subtitles.");
                        }
                    }
                }
                if (response.action === "warningMessage-idleTimeout") {
                    populateWarning("Translation stopped due to 5 minutes of silence.");
                    closeUI();
                }
                if (response.action === "pong") {
                    // For debug, log: console.log("Received pong from background script.");
                }
                if (response.action === "getInitialSettings") {
                    let currentVoice = 'nova'; // Default voice in case the query fails
                    const activeVoiceItem = shadowRoot.querySelector('.voice-item.active');
                    if (activeVoiceItem && activeVoiceItem.dataset.voice) {
                        currentVoice = activeVoiceItem.dataset.voice;
                    }
                    port.postMessage({
                        action: 'initialSettingsResponse',
                        from: fromLanguageSelect.value,
                        to: toLanguageSelect.value,
                        volume: volumeSliderEl.value,
                        translationVoice: currentVoice,
                        speechOn: speech.showSpeechEnabled,
                        speechSpeed: parseFloat(speedSliderEl.value),
                    });
                }
                if (response.action === "authTimeout") {
                    populateWarning("Sign-in check timed out. Please log in at tellusai.app and try again.");
                    closeUI();
                }
                if (response.action === "authFailed") {
                    // background.js handles opening the login tab via chrome.tabs.create (bypasses popup blockers)
                    populateWarning("Please sign in at tellusai.app to start translating.", "login");
                    closeUI();
                }
                if (response.action === "stopLoadingAnim") {
                    loader(false);
                    listening(true);
                }
                if (response.action === "usageLimitReached") {
                    populatePopup('usageLimitReached');
                    closeUI();
                }
                if (response.action === "openAiError_ServerShutdown") {
                    populatePopup('errorMessage');
                    closeUI();
                }
            });

            port.postMessage({ action: "getRecordingState" });

            // Heartbeat send a message every 25 seconds to keep the service worker alive.
            // This is to make sure that the UI will work when the user has been idle and 
            // after a while continues interacting with the UI
            heartbeatInterval = setInterval(() => {
                if (port) {
                    try {
                        port?.postMessage({ action: "ping" });
                    } catch(e) {
                        // This catch is a final safety net, but the onDisconnect logic
                        // should prevent this from being called on a dead port.
                        // console.warn("Heartbeat failed, port was likely disconnected.");
                        clearInterval(heartbeatInterval);
                    }
                } else {
                    clearInterval(heartbeatInterval);
                }
            }, 25 * 1000); // 25 seconds is a safe interval
        } catch (error) {
            if (error.message.includes('Extension context invalidated')) {
                // This is an unrecoverable error. The content script is a "zombie".
                // console.warn('Extension has been reloaded. Please reload this page to re-activate the extension on this tab.');
                if (heartbeatInterval) {
                    clearInterval(heartbeatInterval);
                }
                port = null;
                return;
            }

            // For any other type of error, it might be transient, so we can retry
            // console.warn("Failed to connect to the background script. Retrying in 1 second.", error.message);
            port = null; 
            setTimeout(setupPort, 1000);
        }
    }





    function loader(add) {
        const startButtonLoader = startButtonEl.querySelector('.loader');
        const startButtonSVG = startButtonEl.querySelector('svg');
        const endButtonLoader = endButtonEl.querySelector('.loader');
        const endButtonSVG = endButtonEl.querySelector('svg');
        if (add) {
            startButtonLoader.classList.remove('display-none');
            startButtonSVG.classList.add('display-none');
            endButtonLoader.classList.remove('display-none');
            endButtonSVG.classList.add('display-none');
        } else {
            startButtonLoader.classList.add('display-none');
            startButtonSVG.classList.remove('display-none');
            endButtonLoader.classList.add('display-none');
            endButtonSVG.classList.remove('display-none');
        }
    }

    function listening(add) {
        const startListeningEl = startButtonEl.querySelector('.listening');
        const endListeningEl = endButtonEl.querySelector('.listening');
        if (add) {
            startListeningEl.classList.remove('display-none');
            endListeningEl.classList.remove('display-none');
        } else {
            startListeningEl.classList.add('display-none');
            endListeningEl.classList.add('display-none');
        }
    }

    const startButtonEl = $("startButton");
    const endButtonEl = $("endButton");

    function updateButtons(isRecording, isThisTab) {
        startButtonEl.hidden = isRecording;
        endButtonEl.hidden = !isRecording;
        endButtonEl.disabled = !isRecording;
        if (!isRecording) {
            loader(false);
            listening(false);
            hasShownVoiceLimitWarning = false; // Reset for next session!
        }
        tellusBody.setAttribute('playing-state', isRecording ? 'on' : 'off');
    }

    function closeUI() {
        if (tokenRefreshInterval) { clearInterval(tokenRefreshInterval); }
        uiContainer.setAttribute('menu-type', 'main');
        tellusBody.setAttribute('global-menu-type', 'main');
        uiContainer.style.left = '';
        uiContainer.style.top = '';
        uiContainer.classList.add('display-none');
        tellusBody.setAttribute('state', 'closed');
        hideCaptions();
        port?.postMessage({ action: "stopRecording" });
    }



    // --- INITIAL SETUP ---
    setupPort();


    
    startButtonEl.addEventListener("click", () => {        
        uiContainer.setAttribute('menu-type', 'tiny');
        tellusBody.setAttribute('global-menu-type', 'tiny');
        loader(true);
        port?.postMessage({
            action: 'startRecording'
        });
    });

    endButtonEl.addEventListener("click", () => {
        closeUI();
    });

    chrome.runtime.onMessage.addListener((request) => {
        if (!request.action) return;
        switch (request.action) {
            case "toggleUIVisibility": // This is the command from the background script's onClicked
                const isVisible = !uiContainer.classList.contains('display-none');
                if (isVisible) {
                    uiContainer.classList.add('display-none'); 
                    tellusBody.setAttribute('state', 'closed');
                    updateBannerEl?.classList.add('display-none'); // Hide when UI closes
                    migrationBannerEl?.classList.add('display-none');
                    ratingBannerEl?.classList.add('display-none');
                }
                else if (!isVisible) {
                    uiContainer.classList.remove('display-none'); 
                    tellusBody.setAttribute('state', 'open');
                    checkAndShowUpdateBanner(); // Show if not dismissed
                    checkAndShowMigrationBanner();
                    checkAndShowRatingBanner();
                }
                if (!$("infoContainer").classList.contains("display-none")) {
                    $("infoContainer").classList.add("display-none");
                }
                if (isVisible) {
                    resetUIDragPos();
                    chrome.runtime.sendMessage({ action: "initDeleteTokens" });
                }
                if (!isVisible) {
                    if (request.isRecordingThisTab) {
                        uiContainer.setAttribute('menu-type', 'tiny');
                        tellusBody.setAttribute('global-menu-type', 'tiny');
                    } else {
                        uiContainer.setAttribute('menu-type', 'main');
                        tellusBody.setAttribute('global-menu-type', 'main');
                        // Ensure position is reset when showing the main view
                        uiContainer.style.left = '';
                        uiContainer.style.top = '';
                    }
                    // After setting the size, pull the latest button/language/volume states.
                    port?.postMessage({ action: "getRecordingState" });
                }
                break;

            case "showUI":
                uiContainer.setAttribute('menu-type', 'tiny');
                tellusBody.setAttribute('global-menu-type', 'tiny');
                uiContainer.classList.remove('display-none');
                tellusBody.setAttribute('state', 'open');
                checkAndShowUpdateBanner(); // Show if not dismissed
                checkAndShowMigrationBanner();
                checkAndShowRatingBanner();
                port?.postMessage({ action: "getRecordingState" });
                break;

            case "hideUI":
                uiContainer.classList.add('display-none');
                tellusBody.setAttribute('state', 'closed');
                updateBannerEl?.classList.add('display-none'); // Hide banner
                migrationBannerEl?.classList.add('display-none');
                ratingBannerEl?.classList.add('display-none');
                settingsMenu.classList.add("display-none");
                $("infoContainer").classList.add("display-none");
                const openDropdowns = shadowRoot.querySelectorAll('.language-selector-wrapper.open');
                openDropdowns.forEach(wrapper => { wrapper.classList.remove('open'); });
                break;

            case "updateGlobalSettings":
                applyGlobalSettings(request.settings);
                break;

            case "updateRecordingState":
                updateButtons(request.isRecording, request.isRecordingThisTab);
                if (!request.isRecording) {
                    uiContainer.setAttribute('menu-type', 'main');
                    tellusBody.setAttribute('global-menu-type', 'main');
                    uiContainer.style.left = '';
                    uiContainer.style.top = '';
                    if (tokenRefreshInterval) { clearInterval(tokenRefreshInterval); }
                }
                break;

            case "applyThemeBroadcast":
                applyTheme(request.theme);
                break;

            case "applyCCTypeBroadcast":
                applyCCType(request.ccType);
                break;

            case "webSocketDisconnected":
                // The websocket connection closed for some reason (ws.onclose or ws.onerror in offscreen.js)
                // console.warn(`Websocket connection disconnected abruptly. Type: ${request.type}; Message: ${request.message}`);
                closeUI();
                populatePopup('warningMessage-unknown');
                break;

            case "updateLegacySubscriber":
                checkAndShowMigrationBanner(); // <--- Re-evaluates if status synced mid-session
                break;
        }
    });



    // --- Background Volume Control ---

    const volumeSliderEl = $('volumeSlider');

    function volumeExpTransformer(v) {
        if (v < 0 || v > 1) {
            v = 0.125; // Default volume of original tab audio being translated - we lower it so we can hear the newly generated translation audio over it
            return v;
        }
        return Math.pow(v, 3);
    }

    volumeSliderEl.addEventListener('input', (event) => {
        try {
            port?.postMessage({
                action: 'setRealtimeVolume',
                volume: volumeExpTransformer(event.target.value)
            });
        } catch(e) { /* This error is fine, port likely closed */ }
        updateSliderFillVolume(volumeSliderEl);
        updateVolumeIcon(volumeSliderEl.value);
    });

    volumeSliderEl.addEventListener('change', (event) => {
        try {
            port?.postMessage({
                action: 'setVolume',
                volume: volumeExpTransformer(event.target.value)
            });
        } catch(e) { /* This error is fine, port likely closed */ }
    });



    // Since style.css has loaded now, we remove the display property hiding the main elements in #tellus-body 
    // when loading the DOM so that the 'display-none' classes now rule showing/hiding elements:
    $("infoContainer").style.removeProperty('display');
    usageLimitReached.style.removeProperty('display');
    errorMessage.style.removeProperty('display');
    if (voiceConsentModal) voiceConsentModal.style.removeProperty('display');



    // Signal initialization complete to background.js so we know when root.js and content.js scrip
    // are ready after injection
    chrome.runtime.sendMessage({
        action: 'scriptsInjectedAndLoaded',
        tabId: chrome.runtime.id // Optional, for debugging
    });



    // --- START: Migration Banner Logic (4-Hour Dismissal Cooldown) ---
    const migrationBannerEl = $('tellus-migration-banner');
    const migrationCloseBtn = $('tellus-migration-banner-close');

    function checkAndShowMigrationBanner() {
        if (!migrationBannerEl) return;

        chrome.storage.local.get(['is_legacy_subscriber', 'tellus_migration_dismissed_until'], (res) => {
            // 1. If not a legacy subscriber, clean up storage and hide
            if (!res.is_legacy_subscriber) {
                migrationBannerEl.classList.add('display-none');
                if (res.tellus_migration_dismissed_until) {
                    chrome.storage.local.remove('tellus_migration_dismissed_until');
                }
                return;
            }

            const now = Date.now();
            const dismissedUntil = res.tellus_migration_dismissed_until || 0;

            // 2. If 4 hours have passed since last dismissal
            if (now > dismissedUntil) {
                // Clean up the expired cooldown timestamp
                if (res.tellus_migration_dismissed_until) {
                    chrome.storage.local.remove('tellus_migration_dismissed_until');
                }
                // Show banner only if the main extension UI is currently open
                if (!uiContainer.classList.contains('display-none')) {
                    migrationBannerEl.classList.remove('display-none');
                }
            } else {
                // Still in cooldown period
                migrationBannerEl.classList.add('display-none');
            }
        });
    }

    if (migrationCloseBtn) {
        migrationCloseBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (migrationBannerEl) migrationBannerEl.classList.add('display-none');
            
            // Set cooldown strictly for 4 hours
            const fourHoursMs = 4 * 60 * 60 * 1000;
            chrome.storage.local.set({ 'tellus_migration_dismissed_until': Date.now() + fourHoursMs });
        });
    }
    // --- END: Migration Banner Logic ---

    // --- START: Policy-Compliant Rating & Feedback Banner Logic ---
    const ratingBannerEl = $('tellus-rating-banner');
    const ratingRateBtn = $('tellus-rating-rate-btn');
    const ratingAlreadyBtn = $('tellus-rating-already-btn');
    const ratingFeedbackBtn = $('tellus-rating-feedback-btn');
    const ratingCloseBtn = $('tellus-rating-banner-close');

    function checkAndShowRatingBanner() {
        if (!ratingBannerEl) return;

        chrome.storage.local.get([
            'tellus_installed_at',
            'tellus_active_seconds',
            'tellus_sessions_count',
            'tellus_rating_status',
            'tellus_rating_next_at',
            'userPlan',
            'is_legacy_subscriber',
            'tellus_migration_dismissed_until'
        ], (res) => {
            // Never show if UI is closed
            if (uiContainer.classList.contains('display-none')) {
                ratingBannerEl.classList.add('display-none');
                return;
            }

            // Never ask again once rated, explicitly marked "Already rated", or dismissed twice
            if (res.tellus_rating_status === 'completed' || res.tellus_rating_status === 'never') {
                ratingBannerEl.classList.add('display-none');
                return;
            }

            const now = Date.now();
            if (res.tellus_rating_status === 'snoozed' && now < (res.tellus_rating_next_at || 0)) {
                ratingBannerEl.classList.add('display-none');
                return;
            }

            // Avoid stacking on top of the legacy billing migration banner
            const migrationActive = res.is_legacy_subscriber && now > (res.tellus_migration_dismissed_until || 0);
            if (migrationActive) {
                ratingBannerEl.classList.add('display-none');
                return;
            }

            const installedAt = res.tellus_installed_at || now;
            if (!res.tellus_installed_at) {
                chrome.storage.local.set({ tellus_installed_at: installedAt });
            }

            const activeSeconds = res.tellus_active_seconds || 0;
            const sessionsCount = res.tellus_sessions_count || 0;
            const plan = res.userPlan || 'free_tier';
            const hoursSinceInstall = (now - installedAt) / (1000 * 60 * 60);

            const isPaidUser = plan !== 'free_tier' && sessionsCount >= 1;
            const isEngagedFreeUser = hoursSinceInstall >= 24 && activeSeconds >= 600 && sessionsCount >= 2;

            if (isPaidUser || isEngagedFreeUser) {
                ratingBannerEl.classList.remove('display-none');
            } else {
                ratingBannerEl.classList.add('display-none');
            }
        });
    }

    function markRatingPermanent(status) {
        if (ratingBannerEl) ratingBannerEl.classList.add('display-none');
        chrome.storage.local.set({ tellus_rating_status: status });
        chrome.runtime.sendMessage({ action: 'syncRatingPromptStatus', status }).catch(() => {});
    }

    if (ratingRateBtn) {
        ratingRateBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const reviewUrl = `https://chromewebstore.google.com/detail/${chrome.runtime.id}/reviews`;
            window.open(reviewUrl, '_blank');
            markRatingPermanent('completed');
        });
    }

    if (ratingAlreadyBtn) {
        ratingAlreadyBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            markRatingPermanent('completed');
        });
    }

    if (ratingFeedbackBtn) {
        ratingFeedbackBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (ratingBannerEl) ratingBannerEl.classList.add('display-none');
            // Snooze 14 days when reporting an issue
            chrome.storage.local.set({
                tellus_rating_status: 'snoozed',
                tellus_rating_next_at: Date.now() + (14 * 24 * 60 * 60 * 1000)
            });
        });
    }

    if (ratingCloseBtn) {
        ratingCloseBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (ratingBannerEl) ratingBannerEl.classList.add('display-none');

            chrome.storage.local.get(['tellus_rating_dismiss_count'], (res) => {
                const count = (res.tellus_rating_dismiss_count || 0) + 1;
                if (count >= 2) {
                    chrome.storage.local.set({
                        tellus_rating_dismiss_count: count,
                        tellus_rating_status: 'never'
                    });
                    chrome.runtime.sendMessage({ action: 'syncRatingPromptStatus', status: 'never' }).catch(() => {});
                } else {
                    chrome.storage.local.set({
                        tellus_rating_dismiss_count: count,
                        tellus_rating_status: 'snoozed',
                        tellus_rating_next_at: Date.now() + (7 * 24 * 60 * 60 * 1000)
                    });
                }
            });
        });
    }
    // --- END: Policy-Compliant Rating & Feedback Banner Logic ---
}

waitForShadowRoot();
