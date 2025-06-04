// background.js
// This is the extension's service worker. It orchestrates the scraping process.

let isScraping = false; // Flag to control the scraping process
let currentStatusMessage = 'Ready to scan.'; // Store current status for popup
let lastExtractedData = []; // Store the data that was last scraped
let currentLimit = 5; // Store the last used limit

// Helper function for human-like randomized delays
function humanLikeRandomDelay(minMs = 3000, maxMs = 7000) { // Random delay between 3 to 7 seconds
    const delay = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
    console.log(`background.js: Randomized delay: ${delay / 1000} seconds...`);
    return new Promise(resolve => setTimeout(resolve, delay));
}

// Helper function to send status updates to the popup
function sendStatusUpdate(message) {
    currentStatusMessage = message; // Update stored status
    chrome.runtime.sendMessage({ action: "updateStatus", message: message });
}

// Listen for messages from popup.js
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "getStatus") {
        // Popup is asking for the current state
        sendResponse({
            isScraping: isScraping,
            currentStatusMessage: currentStatusMessage,
            lastExtractedData: lastExtractedData,
            currentLimit: currentLimit
        });
        return true; // Keep response channel open for async response
    } else if (request.action === "startFullScrape") {
        if (isScraping) {
            sendResponse({ error: "Scraping already in progress." });
            return;
        }
        isScraping = true; // Set scraping flag
        lastExtractedData = []; // Clear previous data
        currentLimit = request.limit; // Store the limit

        const mainTabId = request.tabId;
        const limit = request.limit; // Get the limit from popup.js

        // Acknowledge that scrape has started
        sendResponse({ status: "started" });

        // Execute content.js on the main tab to get initial summary listings
        chrome.scripting.executeScript({
            target: { tabId: mainTabId },
            files: ['content.js'] // This content.js is the simplified one
        }, async (results) => {
            if (chrome.runtime.lastError) {
                console.error('background.js: Error executing content.js on main tab:', chrome.runtime.lastError.message);
                sendStatusUpdate(`Error: ${chrome.runtime.lastError.message}`);
                isScraping = false;
                chrome.runtime.sendMessage({ action: "scrapeComplete", listings: [] });
                return;
            }

            const initialListings = results && results[0] && results[0].result ? results[0].result : [];
            console.log(`background.js: Received ${initialListings.length} summary listings from main page.`);
            sendStatusUpdate(`Found ${initialListings.length} summary listings. Starting detailed scrape (Limit: ${limit})...`);

            const detailedListings = [];

            // Loop through each listing to open in a new tab and scrape details
            // Apply the limit here
            for (let i = 0; i < initialListings.length && i < limit; i++) {
                if (!isScraping) { // Check stop flag at the start of each iteration
                    console.log('background.js: Scrape stopped by user.');
                    sendStatusUpdate('Scan stopped by user.');
                    // Send the stop message to popup.js with current data
                    chrome.runtime.sendMessage({ action: "scrapeStopped", listings: detailedListings });
                    return; // Exit the loop and function
                }

                const listing = initialListings[i];
                if (!listing.link || !listing.link.includes('marketplace/item/')) {
                    console.warn(`background.js: Skipping invalid link for listing ${i + 1}:`, listing.link);
                    detailedListings.push(listing); // Add summary even if link is bad
                    continue;
                }

                console.log(`background.js: Processing listing ${i + 1}/${Math.min(initialListings.length, limit)}: ${listing.title.substring(0, 40)}...`);
                sendStatusUpdate(`Processing ${i + 1}/${Math.min(initialListings.length, limit)}: ${listing.title.substring(0, 40)}...`);

                let detailTabId = null;
                try {
                    // 1. Open a new tab for the detailed listing
                    const newTab = await chrome.tabs.create({ url: listing.link, active: true });
                    detailTabId = newTab.id;
                    console.log(`background.js: Opened new tab for ${listing.title} (ID: ${detailTabId})`);

                    // 2. Wait for the new tab to fully load (fixed 5-second wait)
                    await new Promise(resolve => setTimeout(resolve, 5000)); // Fixed 5-second wait for page to render

                    // 3. Inject detail_content.js on the new tab
                    const detailResults = await chrome.scripting.executeScript({
                        target: { tabId: detailTabId },
                        files: ['detail_content.js'] // This new script extracts details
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
                    // 4. Close the temporary tab
                    if (detailTabId !== null) {
                        await chrome.tabs.remove(detailTabId);
                        console.log(`background.js: Closed tab ${detailTabId}.`);
                    }
                    detailedListings.push(listing); // Add the processed (or partially processed) listing
                    // 5. Add a human-like randomized delay before processing the next listing
                    await humanLikeRandomDelay();
                }
            }

            console.log(`background.js: All requested listings processed. Sending results to popup.`);
            sendStatusUpdate('Scrape complete. Copying data...');
            isScraping = false; // Reset scraping flag
            lastExtractedData = detailedListings; // Store final data
            // Send the complete list of detailed listings back to popup.js
            chrome.runtime.sendMessage({ action: "scrapeComplete", listings: detailedListings });
        });

        return true;
    } else if (request.action === "stopScrape") {
        isScraping = false; // Set the flag to stop the ongoing scrape
        // The loop will eventually detect this and exit, then send "scrapeStopped" message.
        console.log('background.js: Received stop signal. Setting isScraping to false.');
        sendResponse({ status: "stopping" }); // Acknowledge receipt of stop signal
    }
});