# process_listings.py
import json
import pyperclip
import requests
import re
from datetime import datetime
import os
import time

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# --- Configuration ---
# Set to a string like 'my_listings.json' to read from a file.
# Leave as None or an empty string '' to read from the clipboard.
INPUT_FILE_PATH = os.path.join(BASE_DIR, "test_listing.json")

# --- NEW: Configure the base directory for downloaded images ---
# Set this to the path where you want the 'downloaded_listing_images' folder to be created.
# Example for Windows: r'C:\Users\YourUser\Documents\FB_Scanner_Images'
# Example for macOS/Linux: '/Users/YourUser/Documents/FB_Scanner_Images'
# If None, a 'downloaded_listing_images' folder will be created in the script's directory.
DOWNLOADED_IMAGES_BASE_DIR = os.path.join(BASE_DIR, "downloaded_images")

# The actual directory where images will be saved, created within the base dir
IMAGES_SAVE_DIR_NAME = 'downloaded_listing_images'


def download_image(image_url, listing_title, image_index):
    """
    Downloads an image from a URL and saves it locally.
    Returns the local path to the downloaded image.
    """
    if not image_url:
        return None

    # Determine the actual directory to save images
    if DOWNLOADED_IMAGES_BASE_DIR:
        final_download_dir = os.path.join(DOWNLOADED_IMAGES_BASE_DIR, IMAGES_SAVE_DIR_NAME)
    else:
        # If no base dir specified, use script's current directory + save dir name
        final_download_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), IMAGES_SAVE_DIR_NAME)

    os.makedirs(final_download_dir, exist_ok=True)  # Ensure the directory exists

    # Sanitize title for filename
    # Remove invalid characters and truncate to avoid excessively long names
    safe_title = re.sub(r'[\\/:*?"<>|]', '_', listing_title)
    safe_title = safe_title.replace('\n', '_').strip()
    if not safe_title:  # Fallback if title becomes empty after sanitization
        safe_title = "unnamed_listing"
    safe_title = safe_title[:100]  # Limit length

    # Extract file extension from URL if possible, otherwise default to .jpg
    ext = os.path.splitext(image_url.split('?')[0])[-1]  # Gets extension from URL, removes query params
    if not ext or len(ext) > 5:  # Basic check for valid extension
        ext = '.jpg'

    filename = f"{safe_title}_{image_index}{ext}"
    filepath = os.path.join(final_download_dir, filename)

    try:
        # Use requests to download the image. This is fine for CDN-hosted images.
        response = requests.get(image_url, stream=True, timeout=10)
        response.raise_for_status()  # Raise an HTTPError for bad responses (4xx or 5xx)

        with open(filepath, 'wb') as out_file:
            for chunk in response.iter_content(chunk_size=8192):
                out_file.write(chunk)
        print(f"[{datetime.now()}] Downloaded image to: {filepath}")
        return filepath
    except requests.exceptions.RequestException as e:
        print(f"[{datetime.now()}] Error downloading image {image_url}: {e}")
        return None
    except Exception as e:
        print(f"[{datetime.now()}] An unexpected error occurred during image download: {e}")
        return None


def process_listings_data(listings_data):
    """
    Processes a list of listings, downloads images, and prepares for AI analysis.
    """
    if not isinstance(listings_data, list) or not listings_data:
        print(f"[{datetime.now()}] No listings data provided or data is empty.")
        return

    print(f"[{datetime.now()}] Successfully loaded {len(listings_data)} listings.")

    # --- Iterate and analyze all listings ---
    for i, listing in enumerate(listings_data):
        print(f"\n[{datetime.now()}] Processing listing {i + 1}/{len(listings_data)}:")
        print(f"  Title: {listing.get('title', 'N/A')}")
        print(f"  Link: {listing.get('link', 'N/A')}")
        print(f"  Price: {listing.get('price', 'N/A')}")
        print(f"  Location: {listing.get('location', 'N/A')}")
        print(f"  Full Description:\n{listing.get('fullDescription', 'N/A')}")

        local_image_paths = []
        # Download all images provided by the frontend
        for img_idx, img_url in enumerate(listing.get('allImageUrls', [])):
            if img_url:
                local_path = download_image(img_url, listing.get('title', f"listing_{i}"), img_idx)
                if local_path:
                    local_image_paths.append(local_path)
            time.sleep(0.1)  # Small delay between image downloads

        listing['localImagePaths'] = local_image_paths
        print(f"[{datetime.now()}] Saved {len(local_image_paths)} images locally for this listing.")

        # --- AI ANALYSIS WILL GO HERE ---
        # Next steps:
        # 1. OCR on images (especially for price if not in text, or text on game covers)
        # 2. Image Recognition (for game covers)
        # 3. Geo-spatial analysis (for location)
        # 4. Filtering and notification

        print("--------------------------------------------\n")
        time.sleep(0.5)  # Small delay between processing listings


if __name__ == "__main__":
    listings_to_process = None

    if INPUT_FILE_PATH:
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

    if listings_to_process:
        process_listings_data(listings_to_process)
    else:
        print(f"[{datetime.now()}] No valid listings data available for processing.")