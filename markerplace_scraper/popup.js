// popup.js
// This script runs when the extension popup is opened.

const scanButton = document.getElementById('scanButton');
const stopButton = document.getElementById('stopButton');
const downloadButton = document.getElementById('downloadButton');
const limitInput = document.getElementById('limitInput');
const statusMessage = document.getElementById('statusMessage');

let lastExtractedData = null; // Store data for download

// --- Button State Management ---
function setScanningState(isScanning) {
  limitInput.disabled = isScanning;
  scanButton.style.display = isScanning ? 'none' : 'block';
  stopButton.style.display = isScanning ? 'block' : 'none';
  downloadButton.style.display = 'none'; // Hide download button while scanning
  // Status message text will be updated by background.js
}

function setFinishedState(dataAvailable) {
  limitInput.disabled = false;
  scanButton.style.display = 'block';
  stopButton.style.display = 'none';
  downloadButton.style.display = dataAvailable ? 'block' : 'none'; // Show download if data exists
  // Status message text will be updated by background.js
}

// --- Initial State on Popup Load ---
// Ask background.js for the current state
chrome.runtime.sendMessage({ action: "getStatus" }, (response) => {
  if (chrome.runtime.lastError) {
    console.error('Error getting status from background:', chrome.runtime.lastError);
    statusMessage.textContent = 'Error: Could not retrieve current status.';
    setFinishedState(false); // Default to finished state if error
    return;
  }
  if (response) {
    if (response.isScraping) {
      setScanningState(true);
      statusMessage.textContent = response.currentStatusMessage || 'Scanning...';
    } else {
      setFinishedState(response.lastExtractedData && response.lastExtractedData.length > 0);
      statusMessage.textContent = response.currentStatusMessage || 'Ready to scan.';
      lastExtractedData = response.lastExtractedData; // Restore data for download
    }
    // Set limit input value from background if available
    if (response.currentLimit) {
        limitInput.value = response.currentLimit;
    }
  } else {
    // If no response, assume initial state
    setFinishedState(false);
    statusMessage.textContent = 'Ready to scan.';
  }
});


// --- Event Listeners ---
scanButton.addEventListener('click', () => {
  const limit = parseInt(limitInput.value, 10);
  if (isNaN(limit) || limit < 1) {
    statusMessage.textContent = 'Please enter a valid number (1 or more) for listings.';
    return;
  }

  setScanningState(true);
  lastExtractedData = null; // Clear previous data

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs.length === 0) {
      statusMessage.textContent = 'No active tab found.';
      setFinishedState(false);
      return;
    }

    const activeTab = tabs[0];
    if (!activeTab.url.includes('facebook.com/marketplace')) {
      statusMessage.textContent = 'Please navigate to Facebook Marketplace first.';
      setFinishedState(false);
      return;
    }

    // Send a message to the background script to START the full scraping process.
    chrome.runtime.sendMessage({ action: "startFullScrape", tabId: activeTab.id, limit: limit }, (response) => {
      if (chrome.runtime.lastError) {
        statusMessage.textContent = `Error: ${chrome.runtime.lastError.message}`;
        console.error('Error sending message to background:', chrome.runtime.lastError);
        setFinishedState(false);
        return;
      }
      if (response && response.status === "started") {
        // Status updates will come via chrome.runtime.onMessage listener
      } else if (response && response.error) {
        statusMessage.textContent = `Error: ${response.error}`;
        console.error('Background script error:', response.error);
        setFinishedState(false);
      } else {
        statusMessage.textContent = 'Failed to start scrape.';
        console.error('Unexpected response from background script.');
        setFinishedState(false);
      }
    });
  });
});

stopButton.addEventListener('click', () => {
  // No need to update status here, background will send an update
  chrome.runtime.sendMessage({ action: "stopScrape" });
});

downloadButton.addEventListener('click', () => {
  if (lastExtractedData) {
    const dataStr = JSON.stringify(lastExtractedData, null, 2);
    const blob = new Blob([dataStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    // Create a temporary link element to trigger the download
    const a = document.createElement('a');
    a.href = url;
    a.download = `fb_marketplace_listings_${Date.now()}.json`; // Unique filename
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url); // Clean up the URL object

    statusMessage.textContent = `Downloaded ${lastExtractedData.length} listings.`;
  } else {
    statusMessage.textContent = 'No data to download.';
  }
});

// --- Message Listener from Background Script ---
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "scrapeComplete" || request.action === "scrapeStopped") {
    lastExtractedData = request.listings; // Store data
    if (lastExtractedData && lastExtractedData.length > 0) {
      // Also copy to clipboard for convenience
      navigator.clipboard.writeText(JSON.stringify(lastExtractedData, null, 2))
        .then(() => {
          statusMessage.textContent = `${request.action === "scrapeComplete" ? 'Finished!' : 'Stopped!' } Copied ${lastExtractedData.length} listings to clipboard.`;
          console.log('Extracted data copied to clipboard and ready for download:', lastExtractedData);
        })
        .catch(err => {
          statusMessage.textContent = `${request.action === "scrapeComplete" ? 'Finished!' : 'Stopped!' } Failed to copy to clipboard.`;
          console.error('Failed to copy text:', err);
        });
    } else {
      statusMessage.textContent = `${request.action === "scrapeComplete" ? 'Finished!' : 'Stopped!' } No listings found or scrape failed.`;
      console.warn('Scrape complete/stopped, but no listings or error occurred.');
    }
    setFinishedState(lastExtractedData && lastExtractedData.length > 0); // Update button state
    sendResponse({ status: "received" }); // Acknowledge receipt
  } else if (request.action === "updateStatus") {
    statusMessage.textContent = request.message;
  }
});