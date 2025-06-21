import sys
import os
import datetime # For timestamping log entries
import traceback # For getting traceback in exception hook
# --- START: Log File Redirection Setup ---
# Determine the log file path
# If running as bundled executable, place log next to it. Otherwise, in current working directory.
if hasattr(sys, '_MEIPASS'):
    # PyInstaller temp directory (for --onefile) or application root (for --onedir)
    log_dir = os.path.dirname(sys.executable)
else:
    # Development environment
    log_dir = os.getcwd()

log_file_path = os.path.join(log_dir, "app_debug.log")

try:
    # Open log file in append mode. Use a buffered writer.
    # It's good practice to ensure the directory exists
    os.makedirs(os.path.dirname(log_file_path), exist_ok=True)
    log_file_handle = open(log_file_path, "a", buffering=1) # buffering=1 for line-buffering

    # Redirect standard output and error to the log file
    sys.stdout = log_file_handle
    sys.stderr = log_file_handle

    # Add a timestamped header to the log file on each launch
    sys.stdout.write(f"\n{'= ' *80}\n")
    sys.stdout.write(f"Application Launched: {datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}\n")
    sys.stdout.write(f"{'= ' *80}\n\n")

    # Optional: Custom exception hook to log unhandled exceptions
    def custom_exception_hook(exctype, value, tb):
        # Ensure we write to the actual log file if sys.stderr gets messed up
        if log_file_handle:
            log_file_handle.write(f"\n--- UNHANDLED EXCEPTION ---\n")
            log_file_handle.write(f"Type: {exctype.__name__}\n")
            log_file_handle.write(f"Message: {value}\n")
            log_file_handle.write("Traceback:\n")
            log_file_handle.write("".join(traceback.format_tb(tb)))
            log_file_handle.write(f"--- END OF EXCEPTION ---\n\n")
            log_file_handle.flush() # Ensure it's written immediately

        # Call the default exception handler to display to console if available (e.g. during dev)
        # Or, if you want a messagebox for the user, use tk.messagebox here
        # import tkinter as tk
        # tk.messagebox.showerror("Fatal Error", f"An unexpected error occurred: {value}\n\nDetails logged to app_debug.log")

        sys.__excepthook__(exctype, value, tb) # Call default hook
        # sys.exit(1) # Consider exiting if the error is truly unrecoverable

    sys.excepthook = custom_exception_hook

except Exception as e:
    # Fallback if logging setup itself fails (very rare)
    # You might want to print to original stderr or use messagebox here
    # print(f"FATAL: Could not set up logging: {e}", file=sys.__stderr__)
    pass # In a production app, you might just silently fail logging setup if it's not critical.

# --- END: Log File Redirection Setup ---

import tkinter as tk
from tkinter import filedialog, messagebox, scrolledtext, ttk
import os
import threading
import yaml
import pyperclip
from backend import main_with_progress, estimate_image_analysis_time, estimate_video_analysis_time, load_reference_faces
from backend import MAYBE_THR_DEFAULT, MATCH_THR_DEFAULT
import time

CONFIG_FILE = "config.yaml"

## -----------Common funcitons:--------------
def timestamp():
    return time.strftime("%d/%m/%Y %H:%M:%S")

def format_seconds(seconds: int) -> str:
    seconds = int(seconds)
    if seconds < 60:
        return f"{seconds} seconds"
    elif seconds < 3600:
        minutes = seconds // 60
        sec = seconds % 60
        return f"{minutes}:{sec:02d} minutes"
    else:
        hours = seconds // 3600
        minutes = (seconds % 3600) // 60
        sec = seconds % 60
        return f"{hours}:{minutes:02d}:{sec:02d} hours"
## ----------------------------------

def load_existing_or_default_config():
    if os.path.exists(CONFIG_FILE):
        try:
            with open(CONFIG_FILE, "r", encoding="utf-8") as f:
                return yaml.safe_load(f)
        except:
            pass
    return {
        'input_folder': "",
        'reference_folder': "./reference",
        'match_folder': "./match",
        'maybe_folder': "./maybe",
        'video_match_folder': "./video_match",
        'match_threshold': MATCH_THR_DEFAULT,
        'maybe_threshold': MAYBE_THR_DEFAULT,
        'frame_interval': 30
    }

def save_config(path, config):
    with open(path, "w", encoding="utf-8") as f:
        yaml.dump(config, f, allow_unicode=True)

def show_log_window():
    log_window = tk.Toplevel()
    log_window.title("Processing Log")
    log_window.geometry("700x500")  # Default size

    # Ensure the root window has updated geometry info
    root.update_idletasks()

    # Get root window position and size
    root_x = root.winfo_x()
    root_y = root.winfo_y()
    root_width = root.winfo_width()
    root_height = root.winfo_height()

    # Get screen dimensions
    screen_width = root.winfo_screenwidth()
    screen_height = root.winfo_screenheight()

    # Default position: to the right of root
    log_x = root_x + root_width + 10
    log_y = root_y

    # Get log window height (rough guess or fixed)
    log_width = 1000
    log_height = 500

    # Check if right-side position goes off screen
    if log_x + log_width > screen_width:
        # Try placing it below the main window
        log_x = root_x
        log_y = root_y + root_height + 10

    # If that still goes off screen, move it toward the top-left a bit
    if log_y + log_height > screen_height:
        log_y = max(0, screen_height - log_height - 20)

    log_window.geometry(f"{log_width}x{log_height}+{log_x}+{log_y}")
    log_window.transient(root)
    log_window.lift()
    log_window.focus_force()

    progress_var = tk.IntVar()
    progress_bar = ttk.Progressbar(log_window, maximum=100, variable=progress_var)
    progress_bar.pack(fill="x", padx=10, pady=5)

    log_text = scrolledtext.ScrolledText(log_window, width=log_width // 8, height=25, state='disabled')
    log_text.pack(padx=10, pady=5)

    def copy_log_to_clipboard():
        text = log_text.get("1.0", tk.END).strip()
        pyperclip.copy(text)

    copy_button = tk.Button(log_window, text="Copy Log", command=copy_log_to_clipboard)
    copy_button.pack(pady=5)

    class LogInterface:

        def write_log(self, msg):
            print(f'{timestamp()} {msg}')
            log_text.configure(state='normal')
            log_text.insert(tk.END, f"{timestamp()}  {msg}\n")
            log_text.see(tk.END)
            log_text.configure(state='disabled')
            log_window.update()

        def set_progress(self, percent):
            progress_var.set(percent)
            log_window.update()

    return LogInterface()

def start_processing():
    def threaded_run():
        def write_log(msg=None, percent=None):
            if msg is not None:
                log_win.write_log(msg)
            if percent is not None:
                log_win.set_progress(percent)

        try:
            config = {
                'input_folder': input_folder.get(),
                'reference_folder': reference_folder.get(),
                'match_folder': match_folder.get(),
                'maybe_folder': maybe_folder.get(),
                'video_match_folder': video_match_folder.get(),
                'match_threshold': float(match_thresh.get()),
                'maybe_threshold': float(maybe_thresh.get()),
                'frame_interval': int(frame_interval.get()),
            }
            save_config(CONFIG_FILE, config)

            log_win = show_log_window()
            log_win.write_log("Loading Reference Images...")


            reference_encodings = load_reference_faces(
                config['reference_folder'],
                log_callback=write_log
            )

            est_img, imageslen = estimate_image_analysis_time(config['input_folder'])
            est_vid, framelen = estimate_video_analysis_time(config['input_folder'], config.get('frame_interval', 30))
            total_est = est_img + est_vid
            total_steps = imageslen + framelen
            proceed = messagebox.askyesno("Confirm", f"Estimated time for {imageslen} images and {framelen} video frames\nis {format_seconds(total_est)}. Continue?")
            if not proceed:
                return

            main_with_progress(config, progress_callback=write_log, total_steps=total_steps, reference_encodings=reference_encodings)
            write_log("Done.")
        except Exception as e:
            messagebox.showerror("Error", f"Processing failed: {e}")

    threading.Thread(target=threaded_run).start()

def browse_dir(entry):
    folder = filedialog.askdirectory()
    if folder:
        entry.delete(0, tk.END)
        entry.insert(0, folder)

# Load defaults
config = load_existing_or_default_config()

root = tk.Tk()
root.title("Face & Video Classifier Config")
root.geometry("600x400")

fields = [
    ("Input Folder", 'input_folder'),
    ("Reference Folder", 'reference_folder'),
    ("Match Output Folder", 'match_folder'),
    ("Maybe Output Folder", 'maybe_folder'),
    ("Video Match Folder", 'video_match_folder')
]

entries = {}

for i, (label, key) in enumerate(fields):
    tk.Label(root, text=label).grid(row=i, column=0, sticky='e', padx=5, pady=5)
    entry = tk.Entry(root, width=50)
    entry.insert(0, config.get(key, ''))
    entry.grid(row=i, column=1, padx=5, pady=5)
    btn = tk.Button(root, text="Browse", command=lambda e=entry: browse_dir(e))
    btn.grid(row=i, column=2, padx=5, pady=5)
    entries[key] = entry

input_folder = entries['input_folder']
reference_folder = entries['reference_folder']
match_folder = entries['match_folder']
maybe_folder = entries['maybe_folder']
video_match_folder = entries['video_match_folder']

tk.Label(root, text="Match Threshold").grid(row=6, column=0, sticky='e', padx=5)
match_thresh = tk.Scale(root, from_=0.0, to=1.0, resolution=0.01, orient=tk.HORIZONTAL, length=200)
match_thresh.set(config.get('match_threshold', MATCH_THR_DEFAULT))
match_thresh.grid(row=6, column=1, padx=5, pady=5)

tk.Label(root, text="Maybe Threshold").grid(row=7, column=0, sticky='e', padx=5)
maybe_thresh = tk.Scale(root, from_=0.0, to=1.0, resolution=0.01, orient=tk.HORIZONTAL, length=200)
maybe_thresh.set(config.get('maybe_threshold', MAYBE_THR_DEFAULT))
maybe_thresh.grid(row=7, column=1, padx=5, pady=5)

tk.Label(root, text="Frame Interval").grid(row=8, column=0, sticky='e', padx=5)
frame_interval = tk.Entry(root, width=10)
frame_interval.insert(0, str(config.get('frame_interval', 30)))
frame_interval.grid(row=8, column=1, sticky='w', padx=5, pady=5)

run_btn = tk.Button(root, text="Run Processing", command=start_processing)
run_btn.grid(row=9, column=1, pady=20)

root.mainloop()

