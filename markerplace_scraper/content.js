// content.js
// This script runs directly on the Facebook Marketplace page.
// It extracts summary data from visible listings only and sends it to the background script.

(async () => {
    const listings = [];

    // This selector targets <a> tags that have role="link" AND whose href attribute
    // contains "/marketplace/item/" (which indicates it's a link to an individual listing).
    const itemElements = document.querySelectorAll('a[role="link"][href*="/marketplace/item/"]');

    if (itemElements.length === 0) {
        console.warn('content.js: No initial listing elements found with smart selectors (a[role="link"][href*="/marketplace/item/"]).');
        return [];
    }

    itemElements.forEach(itemLink => {
        let title = 'N/A';
        let price = 'N/A';
        let location = 'N/A';
        let imageUrl = 'N/A'; // Thumbnail image
        let link = itemLink.href;

        const imgElement = itemLink.querySelector('img[src^="https://scontent"], img[alt*="image"], img');
        if (imgElement) {
            imageUrl = imgElement.src;
        }

        const priceCandidates = itemLink.querySelectorAll('span, div');
        for (const candidate of priceCandidates) {
            const text = candidate.innerText.trim();
            if (text.match(/[\$€₪]\s*\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{2})?|\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{2})?\s*[\$€₪]/)) {
                price = text;
                break;
            }
        }

        const titleCandidates = itemLink.querySelectorAll('span[dir="auto"], h3');
        for (const candidate of titleCandidates) {
            const text = candidate.innerText.trim();
            if (text && text.length > 5 && text.length < 150 && !text.match(/^\d+$/) && text !== price) {
                title = text;
                break;
            }
        }

        const locationCandidates = itemLink.querySelectorAll('span[aria-label*="location"], span, div');
        for (const candidate of locationCandidates) {
            const text = candidate.innerText.trim();
            if (text && text.length > 3 && (text.includes(',') || text.split(' ').length > 1) && !text.match(/^\d+$/) && text !== price && text !== title) {
                location = text;
                break;
            }
        }

        listings.push({
            title: title,
            price: price,
            location: location,
            imageUrl: imageUrl, // This is the thumbnail from the main page
            link: link,
            fullDescription: 'N/A', // Will be filled by detail_content.js
            allImageUrls: [] // Will be filled by detail_content.js
        });
    });

    console.log(`content.js: Finished summary scrape of ${listings.length} listings. Sending to background.`);
    return listings;
})();