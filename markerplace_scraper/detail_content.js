// detail_content.js
// This script runs on an individual Facebook Marketplace listing page.
// It extracts the full description and all image URLs.

(async () => {
    let fullDescription = 'N/A';
    let allImageUrls = [];

    // --- Extract Full Description ---
    // This is the most critical selector to get right.
    // You MUST inspect a live individual listing page to find a reliable selector.
    // Look for a div/span that contains the full text description.
    // Common patterns: div[data-testid="marketplace_listing_description"]
    const fullDescElement = document.querySelector('div[data-testid="marketplace_listing_description"]');
    if (fullDescElement) {
        fullDescription = fullDescElement.innerText.trim();
        console.log(`detail_content.js: Found full description (length: ${fullDescription.length}).`);
    } else {
        console.warn('detail_content.js: Full description element not found with data-testid="marketplace_listing_description". Trying fallback.');
        // Fallback: Look for a common text container that might hold the description
        // This is highly heuristic and may still fail.
        const potentialDescElements = document.querySelectorAll('div[class*="x1lli2ws"], span[class*="x1lli2ws"]');
        for (const el of potentialDescElements) {
            const text = el.innerText.trim();
            // Heuristics: text is long enough, not a simple title/price/location.
            if (text.length > 100 && text.length < 2000 &&
                !text.match(/[\$€₪]/) && !text.includes('Price') && !text.includes('Location') &&
                !document.querySelector('h1')?.innerText.includes(text.substring(0, 50))) { // Avoid matching title
                fullDescription = text;
                console.log(`detail_content.js: Found fallback description (length: ${fullDescription.length}).`);
                break;
            }
        }
    }

    // --- Extract All Image URLs ---
    // Look for <img> tags. Facebook often uses a carousel or multiple image elements.
    // You MUST inspect a live individual listing page to find reliable selectors for ALL images.
    // Common patterns: img[src^="https://scontent"], img[alt*="image"], img within a specific carousel div.
    const detailPageImgElements = document.querySelectorAll('img[src^="https://scontent"], img[alt*="image"]');
    detailPageImgElements.forEach(img => {
        const src = img.getAttribute('src');
        if (src && src.startsWith('https://scontent')) {
            allImageUrls.push(src);
        }
    });
    console.log(`detail_content.js: Found ${allImageUrls.length} image URLs.`);

    // Return the extracted details. This will be sent back to background.js.
    return {
        fullDescription: fullDescription,
        allImageUrls: allImageUrls
    };
})();