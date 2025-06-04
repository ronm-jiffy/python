# process_listings.py
import json
import pyperclip
import requests
from bs4 import BeautifulSoup
import re
from datetime import datetime
import os  # For checking file existence

# --- Configuration (can be expanded later) ---
HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'
}

# NEW: Configure the input file path here.
# Set to a string like 'my_listings.json' to read from a file.
# Leave as None or an empty string '' to read from the clipboard.
#INPUT_FILE_PATH = None  # Set to None or '' to use clipboard, e.g., 'my_listings.json'
INPUT_FILE_PATH = r"C:\Python\markerplace_scraper\test_listing.json"


def get_listing_details_from_url(listing_url):
    """
    Fetches the given URL and extracts the full description and all image URLs.
    """
    print(f"[{datetime.now()}] Fetching details from: {listing_url}")
    try:
        response = requests.get(listing_url, headers=HEADERS, timeout=10)
        response.raise_for_status()

        soup = BeautifulSoup(response.text, 'html.parser')

        full_description = "N/A"
        all_image_urls = []

        # --- Extract Full Description ---
        # IMPORTANT: You will likely need to inspect an individual listing page's HTML to find this.
        # Look for a div/span that contains the full text description.
        # Common patterns: div[data-testid="marketplace_listing_description"], or a div with specific text content.
        # Example selector (often needs adjustment for current FB HTML):
        description_element = soup.find('div', {'data-testid': 'marketplace_listing_description'})
        if description_element:
            full_description = description_element.get_text(separator='\n', strip=True)
            print(f"[{datetime.now()}] Found description (first 200 chars): {full_description[:200]}...")
        else:
            print(f"[{datetime.now()}] No specific description element found. Trying generic text blocks.")
            # Fallback: look for large text blocks that might be the description
            # These class names are still volatile, but common patterns for text blocks
            potential_descriptions = soup.find_all('div', class_=lambda x: x and 'x1lli2ws' in x and 'x1n2onr6' in x)
            for pd in potential_descriptions:
                text = pd.get_text(separator='\n', strip=True)
                # Heuristics: text is long enough, not obviously a price/location/title
                if len(text) > 100 and len(
                        text) < 2000 and "price" not in text.lower() and "location" not in text.lower():
                    full_description = text
                    print(
                        f"[{datetime.now()}] Found generic description (first 200 chars): {full_description[:200]}...")
                    break
            if full_description == "N/A":
                print(f"[{datetime.now()}] Generic description not found.")

        # --- Extract All Image URLs ---
        # Look for <img> tags. They might be in a carousel, or hidden.
        # Common pattern: img tags with src starting with https://scontent.
        image_elements = soup.find_all('img', src=re.compile(r'^https://scontent\.'))
        for img in image_elements:
            src = img.get('src')
            if src and "scontent" in src:  # Basic validation
                all_image_urls.append(src)

        print(f"[{datetime.now()}] Found {len(all_image_urls)} image URLs.")

        return {
            "full_description": full_description,
            "all_image_urls": all_image_urls
        }

    except requests.exceptions.RequestException as e:
        print(f"[{datetime.now()}] Error fetching URL {listing_url}: {e}")
        return None


def process_listings_data(listings_data,listing_index=0):
    """
    Processes a list of listings and analyzes the first one in detail.
    """
    if not isinstance(listings_data, list) or not listings_data:
        print(f"[{datetime.now()}] No listings data provided or data is empty.")
        return

    print(f"[{datetime.now()}] Successfully loaded {len(listings_data)} listings.")

    # --- Analyze the first listing ---
    first_listing = listings_data[listing_index]
    print(f"\n[{datetime.now()}] Analyzing the first listing:")
    print(f"  Title: {first_listing.get('title', 'N/A')}")
    print(f"  Link: {first_listing.get('link', 'N/A')}")

    if first_listing.get('link') and "marketplace/item/" in first_listing['link']:
        detailed_info = get_listing_details_from_url(first_listing['link'])
        if detailed_info:
            print("\n--- Detailed Information from Listing Page ---")
            print(f"Full Description:\n{detailed_info['full_description']}")
            print(f"\nAll Image URLs ({len(detailed_info['all_image_urls'])} found):")
            for url in detailed_info['all_image_urls'][:5]:  # Print first 5 image URLs
                print(f"- {url}")
            if len(detailed_info['all_image_urls']) > 5:
                print(f"...and {len(detailed_info['all_image_urls']) - 5} more images.")
            print("--------------------------------------------\n")
        else:
            print(f"[{datetime.now()}] Failed to get detailed info for {first_listing['link']}")
    else:
        print(f"[{datetime.now()}] First listing does not have a valid 'marketplace/item/' link for detailed analysis.")


if __name__ == "__main__":
    # Removed argparse
    listings_to_process = None

    if INPUT_FILE_PATH:
        # Read from file
        file_path = INPUT_FILE_PATH
        if not os.path.exists(file_path):
            print(f"[{datetime.now()}] Error: File not found at '{file_path}'")
        else:
            try:
                with open(file_path, 'r', encoding='utf-8') as f:
                    listings_to_process = json.load(f)
                print(f"[{datetime.now()}] Loaded data from file: '{file_path}'")
            except json.JSONDecodeError as e:
                print(f"[{datetime.now()}] Error decoding JSON from file '{file_path}': {e}")
            except Exception as e:
                print(f"[{datetime.now()}] An error occurred reading file '{file_path}': {e}")
    else:
        # Read from clipboard
        print(f"[{datetime.now()}] No file path specified. Attempting to read listings from clipboard...")
        try:
            clipboard_content = pyperclip.paste()
            if not clipboard_content:
                print(f"[{datetime.now()}] Clipboard is empty or does not contain text.")
            else:
                listings_to_process = json.loads(clipboard_content)
                print(f"[{datetime.now()}] Loaded data from clipboard.")
        except json.JSONDecodeError as e:
            print(f"[{datetime.now()}] Error decoding JSON from clipboard: {e}")
            print("Please ensure the clipboard content is valid JSON.")
        except Exception as e:
            print(f"[{datetime.now()}] An unexpected error occurred while reading clipboard: {e}")

    # Now process the data, whether it came from a file or clipboard
    if listings_to_process:
        process_listings_data(listings_to_process)
    else:
        print(f"[{datetime.now()}] No valid listings data available for processing.")
