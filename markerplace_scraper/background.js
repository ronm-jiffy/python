// background.js
// This is the extension's service worker. It orchestrates the scraping process.
// Now with persistent state using chrome.storage.local, explicit sidebar control, and debug mode.

let isScraping = false; // Flag to control the scraping process
let currentStatusMessage = 'Initializing...'; // Store current status for sidebar
let lastExtractedData = []; // Store the data that was last scraped
let currentLimit = 5; // Store the last used limit
let isDebugModeEnabled = false; // Debug flag to keep tabs open

// Function to load state from chrome.storage.local
async function loadState() {
    try {
        const storedState = await chrome.storage.local.get(['isScraping', 'currentStatusMessage', 'lastExtractedData', 'currentLimit', 'isDebugModeEnabled']);
        isScraping = storedState.isScraping !== undefined ? storedState.isScraping : false;
        currentStatusMessage = storedState.currentStatusMessage || 'Ready to scan.';
        lastExtractedData = storedState.lastExtractedData || [];
        currentLimit = storedState.currentLimit !== undefined ? storedState.currentLimit : 5;
        isDebugModeEnabled = storedState.isDebugModeEnabled !== undefined ? storedState.isDebugModeEnabled : false; // Load debug state
        console.log("background.js: State loaded:", { isScraping, currentStatusMessage, lastExtractedData: lastExtractedData.length, currentLimit, isDebugModeEnabled });
        // Immediately update status message to sidebar after loading
        sendStatusUpdate(currentStatusMessage);
    } catch (e) {
        console.error("background.js: Error loading state from storage:", e);
        // Fallback to default values if storage load fails
        isScraping = false;
        currentStatusMessage = 'Ready to scan (storage error).';
        lastExtractedData = [];
        currentLimit = 5;
        isDebugModeEnabled = false;
    }
}

// Function to save state to chrome.storage.local
async function saveState() {
    try {
        await chrome.storage.local.set({
            isScraping: isScraping,
            currentStatusMessage: currentStatusMessage,
            lastExtractedData: lastExtractedData,
            currentLimit: currentLimit,
            isDebugModeEnabled: isDebugModeEnabled // Save debug state
        });
        // console.log("background.js: State saved."); // Too verbose if uncommented
    } catch (e) {
        console.error("background.js: Error saving state to storage:", e);
    }
}

// --- Initial load of state when the service worker starts ---
loadState();

// NEW: Set the side panel path when the extension is installed or updated
chrome.runtime.onInstalled.addListener(async () => {
    if (chrome.sidePanel) {
        await chrome.sidePanel.setOptions({
            path: 'sidebar.html',
            enabled: true // Enable by default
        });
        console.log("background.js: Side panel path set on installation.");
    }
});

// NEW: Ensure side panel is enabled on browser startup (for users who don't reinstall)
chrome.runtime.onStartup.addListener(async () => {
    if (chrome.sidePanel) {
        await chrome.sidePanel.setOptions({
            path: 'sidebar.html',
            enabled: true // Ensure it's enabled on startup
        });
        console.log("background.js: Side panel path set on startup.");
    }
});


// Helper function for human-like randomized delays
function humanLikeRandomDelay(minMs = 3000, maxMs = 7000) { // Random delay between 3 to 7 seconds
    const delay = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
    console.log(`background.js: Randomized delay: ${delay / 1000} seconds...`);
    return new Promise(resolve => setTimeout(resolve, delay));
}

// Helper function to send status updates to the sidebar (or popup if open)
async function sendStatusUpdate(message) {
    currentStatusMessage = message; // Update stored status
    await saveState(); // Save state immediately after status change
    // Attempt to send message to any listening UI (sidebar or popup)
    chrome.runtime.sendMessage({ action: "updateStatus", message: message });
}

// Listener for the extension icon click
chrome.action.onClicked.addListener(async (tab) => {
    // NEW: Open side panel directly from user gesture.
    // The path is already set by onInstalled/onStartup.
    if (chrome.sidePanel) {
        // We ensure `open` is called synchronously
        chrome.sidePanel.open({ tabId: tab.id }).then(() => {
            console.log("background.js: Side panel opened.");
        }).catch(err => {
            console.error("background.js: Error opening side panel:", err);
        });
    } else {
        console.warn("background.js: Side panel API not available. Cannot open UI.");
    }
});


// Listen for messages from sidebar.js (or popup.js) AND detail_content.js
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "getStatus") {
        sendResponse({
            isScraping: isScraping,
            currentStatusMessage: currentStatusMessage,
            lastExtractedData: lastExtractedData,
            currentLimit: currentLimit,
            isDebugModeEnabled: isDebugModeEnabled // Send debug state to UI
        });
        return true;
    } else if (request.action === "toggleDebugMode") { // NEW: Handle debug toggle from UI
        isDebugModeEnabled = request.enable;
        saveState(); // Persist debug mode setting
        sendStatusUpdate(`Debug Mode: ${isDebugModeEnabled ? 'Enabled (tabs will stay open)' : 'Disabled'}`);
        sendResponse({ status: "ok" });
    } else if (request.action === "startFullScrape") {
        if (isScraping) {
            sendResponse({ error: "Scraping already in progress." });
            return;
        }
        isScraping = true; // Set scraping flag
        lastExtractedData = []; // Clear previous data for a new scan
        currentLimit = request.limit; // Store the limit
        saveState(); // Save the initial state for new scan

        const mainTabId = request.tabId;
        const limit = request.limit; // Get the limit from sidebar.js

        sendResponse({ status: "started" });

        chrome.scripting.executeScript({
            target: { tabId: mainTabId },
            files: ['content.js'] // This content.js is the simplified one
        }, async (results) => {
            if (chrome.runtime.lastError) {
                console.error('background.js: Error executing content.js on main tab:', chrome.runtime.lastError.message);
                sendStatusUpdate(`Error: ${chrome.runtime.lastError.message}`);
                isScraping = false;
                await saveState();
                chrome.runtime.sendMessage({ action: "scrapeComplete", listings: [] });
                return;
            }

            const initialListings = results && results[0] && results[0].result ? results[0].result : [];
            console.log(`background.js: Received ${initialListings.length} summary listings from main page.`);
            await sendStatusUpdate(`Found ${initialListings.length} summary listings. Starting detailed scrape (Limit: ${limit})...`);

            const detailedListings = [];

            for (let i = 0; i < initialListings.length && i < limit; i++) {
                if (!isScraping) {
                    console.log('background.js: Scrape stopped by user.');
                    await sendStatusUpdate('Scan stopped by user.');
                    chrome.runtime.sendMessage({ action: "scrapeStopped", listings: detailedListings });
                    await saveState();
                    return;
                }

                const listing = initialListings[i];
                if (!listing.link || !listing.link.includes('marketplace/item/')) {
                    console.warn(`background.js: Skipping invalid link for listing ${i + 1}:`, listing.link);
                    detailedListings.push(listing);
                    await sendStatusUpdate(`Processing ${i + 1}/${Math.min(initialListings.length, limit)}: Invalid link...`);
                    continue;
                }

                console.log(`background.js: Processing listing ${i + 1}/${Math.min(initialListings.length, limit)}: ${listing.title.substring(0, 40)}...`);
                await sendStatusUpdate(`Processing ${i + 1}/${Math.min(initialListings.length, limit)}: ${listing.title.substring(0, 40)}...`);

                let detailTabId = null;
                try {
                    // 1. Open a new tab for the detailed listing
                    const newTab = await chrome.tabs.create({ url: listing.link, active: true });
                    detailTabId = newTab.id;
                    console.log(`background.js: Opened new tab for ${listing.title} (ID: ${detailTabId})`);

                    // 2. Wait for the new tab to fully load (fixed 10-second wait)
                    await new Promise(resolve => setTimeout(resolve, 10000));

                    // 3. Execute detail_content.js on the new tab
                    const detailResults = await chrome.scripting.executeScript({
                        target: { tabId: detailTabId },
                        files: ['detail_content.js']
                    });

                    if (chrome.runtime.lastError) {
                        console.error('background.js: Error executing detail_content.js:', chrome.runtime.lastError.message);
                        listing.fullDescription = 'Error: Could not scrape details.';
                        listing.allImageUrls = [];
                    } else if (detailResults && detailResults[0] && detailResults[0].result) {
                        const scrapedDetails = detailResults[0].result;
                        listing.fullDescription = scrapedDetails.fullDescription;
                        listing.allImageUrls = scrapedDetails.allImageUrls;
                        console.log(`background.js: Scraped details for ${listing.title}. Desc length: ${listing.fullDescription.length}, Images: ${listing.allImageUrls.length}`);
                    } else {
                        console.warn(`background.js: detail_content.js returned no results for ${listing.title}.`);
                        listing.fullDescription = 'N/A (No details found)';
                        listing.allImageUrls = [];
                    }

                } catch (error) {
                    console.error(`background.js: Error processing listing ${listing.title}:`, error);
                    listing.fullDescription = `Error: ${error.message}`;
                    listing.allImageUrls = [];
                } finally {
                    // 4. Close the temporary tab ONLY IF NOT IN DEBUG MODE
                    if (detailTabId !== null && !isDebugModeEnabled) { // Added condition
                        await chrome.tabs.remove(detailTabId);
                        console.log(`background.js: Closed tab ${detailTabId}.`);
                    } else if (detailTabId !== null && isDebugModeEnabled) {
                        console.log(`background.js: DEBUG MODE: Tab ${detailTabId} kept open for inspection.`);
                    }
                    detailedListings.push(listing);
                    await humanLikeRandomDelay();
                }
            }

            console.log(`background.js: All requested listings processed. Sending results to sidebar.`);
            await sendStatusUpdate('Scrape complete. Copying data...');
            isScraping = false;
            lastExtractedData = detailedListings;
            await saveState();
            chrome.runtime.sendMessage({ action: "scrapeComplete", listings: detailedListings });
        });

        return true;
    } else if (request.action === "stopScrape") {
        isScraping = false;
        console.log('background.js: Received stop signal. Setting isScraping to false.');
        sendResponse({ status: "stopping" });
    } else if (request.action === "detailContentError") { // NEW: Handle errors from detail_content.js
        console.error("background.js (from detail_content.js):", request.errorMessage);
        if (request.htmlDump) {
            console.error("background.js (HTML Dump from detail_content.js):", request.htmlDump);
        }
        sendResponse({ status: "received" });
    }
});