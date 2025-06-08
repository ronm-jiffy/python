// detail_content.js
// This script runs on an individual Facebook Marketplace listing page.
// It extracts the full description, price, and all image URLs from the full page HTML.

(async () => {
    // Helper function to wait for an element to appear in the DOM
    function waitForElement(selector, timeout = 25000, parent = document) {
        console.log(`detail_content.js: waitForElement: Waiting for selector: "${selector}" with timeout ${timeout}ms.`);
        return new Promise((resolve, reject) => {
            const startTime = Date.now();
            const interval = setInterval(() => {
                const element = parent.querySelector(selector);
                if (element) {
                    clearInterval(interval);
                    console.log(`detail_content.js: waitForElement: Element "${selector}" found after ${Date.now() - startTime}ms.`);
                    resolve(element);
                } else if (Date.now() - startTime > timeout) {
                    clearInterval(interval);
                    const errorMessage = `Element "${selector}" NOT found within ${timeout}ms. Current URL: ${window.location.href}`;
                    console.error(`detail_content.js: ${errorMessage}`);
                    reject(new Error(errorMessage));
                }
            }, 500); // Check every 500ms
        });
    }

    let fullDescription = 'N/A';
    let allImageUrlsSet = new Set();
    let price = 'N/A';

    // --- Main page body check ---
    // Ensure the page body is generally loaded before proceeding.
    try {
        await waitForElement('body', 5000);
        console.log('detail_content.js: Body element is present.');
    } catch (error) {
        console.warn('detail_content.js: Body element not found after waiting. Page might not have loaded correctly.', error.message);
        chrome.runtime.sendMessage({
            action: "detailContentError",
            errorMessage: `Error in detail_content.js (body not found): ${error.message}`,
            htmlDump: document.documentElement.outerHTML
        }).catch(msgError => console.error("detail_content.js: Error sending message to background:", msgError));
        return { fullDescription: `Error: Page not loaded: ${error.message}`, allImageUrls: [], price: 'N/A' };
    }

    // --- Identify the Main Details Section ---
    // This div with data-testid="marketplace_listing_details_section" appears to be a stable parent
    // for most of the core listing details (title, price, description, condition, location).
    let detailsSection;
    try {
        detailsSection = await waitForElement('div[data-testid="marketplace_listing_details_section"]', 15000);
        console.log('detail_content.js: Successfully located main details section using data-testid.');
    } catch (error) {
        console.warn('detail_content.js: Main details section (data-testid) not found. Falling back to body.', error.message);
        detailsSection = document.body; // Fallback if the specific data-testid is missing
    }

    // --- Extract Listing Title (h1) ---
    // The main title should be an <h1> tag, often containing a span[dir="auto"].
    // Using `aria-hidden="false"` and `tabindex="-1"` for specificity.
    // Scoped to the detailsSection for relevance.
    let listingTitleElement;
    try {
        listingTitleElement = await waitForElement('h1[aria-hidden="false"][tabindex="-1"] span[dir="auto"]', 10000, detailsSection);
    } catch (error) {
        console.warn(`detail_content.js: Listing title element not found: ${error.message}`);
    }
    const listingTitle = listingTitleElement ? listingTitleElement.innerText.trim() : 'N/A';
    console.log(`detail_content.js: Extracted Title: ${listingTitle}`);

    // --- Extract Price ---
    // Price usually appears as a span[dir="auto"] element.
    // We look for elements that contain a currency symbol or are purely numeric.
    // Prioritizing elements near the title/main section.
    const potentialPriceElements = detailsSection.querySelectorAll('span[dir="auto"], div[aria-label]');
    for (const el of potentialPriceElements) {
        const text = el.innerText.trim();
        // Regex to match common currency formats (e.g., $100, ₪50, 120 ILS)
        // or purely numeric strings that could represent a price.
        if (text.match(/[\$€₪₹£¥]\s*\d[\d,.]*|\d[\d,.]*\s*[\$€₪₹£¥]/) || text.match(/^\d{1,3}(?:,\d{3})*(?:\.\d+)?$/)) {
            // Further heuristics to confirm it's likely a price: short length, not the title itself.
            if (el !== listingTitleElement && text.length < 20) {
                price = text;
                console.log(`detail_content.js: Extracted Price: ${price}`);
                break;
            }
        }
    }

    // --- Extract Full Description ---
    let descriptionTextSpan = null;
    // Get all potential span[dir="auto"] elements within the details section.
    const allSpansWithDirAuto = detailsSection.querySelectorAll('span[dir="auto"]');

    // Priority 1: Look for a span that contains a "See more" or "See less" button.
    // This is the most reliable indicator for a collapsible description.
    for (const span of allSpansWithDirAuto) {
        const seeMoreOrLessButton = span.querySelector('div[role="button"] span[dir="auto"]');
        if (seeMoreOrLessButton) {
            const buttonText = seeMoreOrLessButton.innerText.trim();
            if (buttonText === 'See more') {
                console.log('detail_content.js: Found "See more" button for description. Clicking...');
                try {
                    seeMoreOrLessButton.click();
                    await new Promise(resolve => setTimeout(resolve, 1000)); // Give time for content to expand
                    fullDescription = span.innerText.trim(); // Re-read expanded text
                    descriptionTextSpan = span; // Store the element reference
                    console.log(`detail_content.js: Clicked "See more" and re-read description (length: ${fullDescription.length}).`);
                    break; // Description found and expanded, exit loop
                } catch (e) {
                    console.warn('detail_content.js: Could not click "See more" button for description:', e);
                    fullDescription = span.innerText.trim(); // Use partial text if click fails
                    descriptionTextSpan = span;
                    break;
                }
            } else if (buttonText === 'See less') { // If it's already expanded
                console.log('detail_content.js: Found already expanded description with "See less" button.');
                fullDescription = span.innerText.trim();
                descriptionTextSpan = span;
                break;
            }
        }
    }

    // Priority 2: If no "See more/less" button was found, try to identify the description
    // based on its position relative to known stable sections.
    if (!descriptionTextSpan) {
        console.log('detail_content.js: No "See more/less" button found. Attempting to extract description using positional heuristics.');

        let potentialDescriptionSpans = [];
        let afterTitleAndPrice = false;

        // Find key boundary elements
        const conditionHeader = detailsSection.querySelector('div[aria-label="Condition"] span[dir="auto"]');
        const locationHeader = detailsSection.querySelector('div[data-testid="marketplace_listing_details_section_location"] span[dir="auto"]');
        const sellerInfoHeader = detailsSection.querySelector('div[aria-label="Seller information"] span[dir="auto"]');
        const mapSectionHeader = detailsSection.querySelector('div[aria-label*="Map"] span[dir="auto"]'); // More generic for map

        // Create a list of all relevant spans in document order
        const allContentSpans = Array.from(detailsSection.querySelectorAll('span[dir="auto"]'));
        const relevantSpans = allContentSpans.filter(span => {
            const text = span.innerText.trim();
            // Filter out very short UI elements, but keep potentially short descriptions
            return text.length > 0 && !span.querySelector('div[role="button"]'); // Exclude buttons that look like text
        });

        for (const span of relevantSpans) {
            const text = span.innerText.trim();

            // Check if we are past the title and price
            if (!afterTitleAndPrice) {
                if (span === listingTitleElement || (listingTitle !== 'N/A' && text === listingTitle) || (price !== 'N/A' && text === price)) {
                    afterTitleAndPrice = true;
                    continue; // Skip the title/price itself
                }
            }

            if (afterTitleAndPrice) {
                // Check if we hit a boundary element
                if (span === conditionHeader || span === locationHeader || span === sellerInfoHeader || span === mapSectionHeader || text.includes('Map Information')) {
                    break; // Stop collecting if we reach a new section
                }

                // If it's not a boundary and we are after the title/price, consider it description content.
                // We are not filtering based on text content (like currency, "Condition" words) here
                // because descriptions can genuinely contain these.
                if (text.length > 5) { // Ensure it's not just a tiny leftover span
                    potentialDescriptionSpans.push(span);
                }
            }
        }

        if (potentialDescriptionSpans.length > 0) {
            fullDescription = potentialDescriptionSpans.map(s => s.innerText.trim()).join('\n').trim();
            descriptionTextSpan = potentialDescriptionSpans[0]; // Mark as found
            console.log(`detail_content.js: Extracted description using boundary/position heuristics (length: ${fullDescription.length}).`);
        } else {
            console.warn('detail_content.js: Could not find a reliable description element using any method. Full description will be N/A.');
        }
    }


    // --- Extract All Product Image URLs ---
    // Reverting to document-wide search using the highly stable 'alt' attribute.
    // This has proven to be a robust approach for Facebook Marketplace images.
    const productImageElements = document.querySelectorAll('img[alt^="Product photo of"], img[alt*="listing photo"], img[src^="https://scontent"]');
    productImageElements.forEach(img => {
        const src = img.getAttribute('src');
        if (src && src.startsWith('https://scontent')) { // Basic validation for Facebook CDN images
            allImageUrlsSet.add(src);
        }
    });

    const allImageUrls = Array.from(allImageUrlsSet);
    console.log(`detail_content.js: Found ${allImageUrls.length} product image URLs.`);

    // Return all extracted details.
    return {
        fullDescription: fullDescription,
        allImageUrls: allImageUrls,
        price: price
    };
})();
