"""
Face & Video Classifier Frontend (GUI)

This module provides the Tkinter-based graphical user interface for the Face & Video Classifier.
It handles:
- Configuration management (loading/saving YAML configs)
- Folder selection via file dialogs
- Processing execution with progress tracking in a separate thread
- Real-time log display and progress bar updates
- Help and about dialogs

The application maintains a responsive UI by running heavy processing operations
in separate threads while keeping the main GUI thread responsive to user input.

Author: Ron Misgav
Version: 1.0.0
"""

# --- START: Log File Redirection Setup (BEFORE ANY OTHER IMPORTS OR CODE) ---
# Determine the log file path
if hasattr(sys, '_MEIPASS'):
    # If running as bundled executable, place log next to it.
    log_dir = os.path.dirname(sys.executable)
else:
    # Development environment, place log in current working directory.
    log_dir = os.getcwd()

log_file_path = os.path.join(log_dir, "app_debug.log")

try:
    # Ensure the directory for the log file exists
    os.makedirs(os.path.dirname(log_file_path), exist_ok=True)

    # Configure the root logger
    # This prevents default logging messages from going to original stdout/stderr
    # before they are fully redirected or handled by our specific handlers.
    logging.basicConfig(level=logging.DEBUG,
                        format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
                        datefmt='%Y-%m-%d %H:%M:%S',
                        handlers=[logging.FileHandler(log_file_path, mode='a', encoding='utf-8')])

    # Get the main application logger instance
    logger = logging.getLogger('my_app_logger')
    logger.setLevel(logging.DEBUG)  # Set the lowest level for the app logger

    # Add a timestamped header to the log file on each launch
    logger.info(
        f"\n{'=' * 80}\nApplication Launched: {datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}\n{'=' * 80}\n")


    # Optional: Custom exception hook to log unhandled exceptions
    def custom_exception_hook(exctype, value, tb):
        # Log the exception to the file logger
        logger.critical(f"FATAL UNHANDLED EXCEPTION: {exctype.__name__}: {value}", exc_info=True)

        # Display a messagebox for the user in the GUI
        # Make sure Tkinter is initialized before calling messagebox
        try:
            from tkinter import messagebox
            messagebox.showerror("Fatal Error",
                                 f"An unexpected error occurred: {value}\n\nDetails logged to app_debug.log.")
        except Exception as mb_e:
            # Fallback if messagebox itself fails
            logger.error(f"Could not display error messagebox: {mb_e}")

        # Call the default exception handler to ensure Python's standard behavior
        sys.__excepthook__(exctype, value, tb)
        # sys.exit(1) # Consider exiting if the error is truly unrecoverable


    sys.excepthook = custom_exception_hook

except Exception as e:
    # Fallback if logging setup itself fails (very rare, usually due to permission issues)
    # Print to original stderr as a last resort
    sys.__stderr__.write(f"FATAL: Could not set up logging: {e}\n")
    pass  # In a production app, you might just silently fail logging setup if it's not critical.

# --- END: Log File Redirection Setup ---


import tkinter as tk
from tkinter import filedialog, messagebox, scrolledtext, ttk
import os
import threading
import yaml
import pyperclip
from typing import Dict, Any, Optional, Callable
# Ensure backend imports are correct. These should be available in the bundled app.
from backend import main_with_progress, estimate_image_analysis_time, estimate_video_analysis_time, load_reference_faces
from backend import MAYBE_THR_DEFAULT, MATCH_THR_DEFAULT
import time
import subprocess
import platform

app_logger = logging.getLogger('my_app_logger')


class ProcessLogInterface:
    """
    Interface for writing logs and progress updates to the processing log window.
    
    Thread-safe communication between processing thread and GUI log window.
    """
    def __init__(self, text_widget, progress_var_instance, log_window):
        """
        Initialize the log interface.
        
        Args:
            text_widget: ScrolledText widget for displaying log messages
            progress_var_instance: Tkinter IntVar for progress bar
            log_window: Toplevel window for calling update_idletasks()
        """
        self.process_log_text = text_widget
        self.progress_var = progress_var_instance
        self.log_window = log_window

    def write_log(self, msg: str) -> None:
        """
        Write a message to the log text widget.
        
        Args:
            msg: Log message to display
        """
        self.process_log_text.configure(state='normal')
        self.process_log_text.insert(tk.END, f"{timestamp()}  {msg}\n")
        self.process_log_text.see(tk.END)
        self.process_log_text.configure(state='disabled')
        self.log_window.update_idletasks()

    def set_progress(self, percent: int) -> None:
        """
        Update the progress bar.
        
        Args:
            percent: Progress percentage (0-100)
        """
        self.progress_var.set(percent)
        self.log_window.update_idletasks()


# Get the logger instance for use throughout the app
app_logger = logging.getLogger('my_app_logger')


## -----------Common funcitons:--------------
def timestamp() -> str:
    """Generate formatted timestamp string for log entries."""


def format_seconds(seconds: int) -> str:
    """
    Convert seconds to human-readable time format.
    
    Args:
        seconds: Duration in seconds
        
    Returns:
        Formatted string like "5 seconds", "2:30 minutes", or "1:23:45 hours"
    """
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


def open_folder(folder_path: str) -> None:
    """
    Open a folder in the system file explorer.
    
    Args:
        folder_path: Path to the folder to open
    """
    try:
        if not os.path.exists(folder_path):
            app_logger.warning(f"Folder does not exist: {folder_path}")
            return
            
        if platform.system() == 'Windows':
            os.startfile(folder_path)
        elif platform.system() == 'Darwin':
            subprocess.Popen(['open', folder_path])
        else:  # Linux
            subprocess.Popen(['xdg-open', folder_path])
        app_logger.info(f"Opened folder: {folder_path}")
    except Exception as e:
        app_logger.error(f"Failed to open folder {folder_path}: {e}")


def validate_config(config: Dict[str, Any]) -> tuple:
    """
    Validate configuration values.
    
    Checks:
    - Thresholds are in range [0.0, 1.0]
    - Match threshold < Maybe threshold
    - Folders exist and are readable
    - Frame interval is positive integer
    
    Args:
        config: Configuration dictionary to validate
        
    Returns:
        Tuple of (is_valid, error_message) where error_message is None if valid
    """
    try:
        match_thr = float(config.get('match_threshold', MATCH_THR_DEFAULT))
        maybe_thr = float(config.get('maybe_threshold', MAYBE_THR_DEFAULT))
        frame_int = int(config.get('frame_interval', 30))
        
        # Validate thresholds
        if not (0.0 <= match_thr <= 1.0):
            return False, f"Match threshold must be between 0.0 and 1.0, got {match_thr}"
        if not (0.0 <= maybe_thr <= 1.0):
            return False, f"Maybe threshold must be between 0.0 and 1.0, got {maybe_thr}"
        if match_thr >= maybe_thr:
            return False, f"Match threshold ({match_thr}) must be less than Maybe threshold ({maybe_thr})"
        
        # Validate frame interval
        if frame_int <= 0:
            return False, f"Frame interval must be positive integer, got {frame_int}"
        
        # Validate folders exist
        ref_folder = config.get('reference_folder', '')
        if ref_folder and not os.path.isdir(ref_folder):
            return False, f"Reference folder does not exist: {ref_folder}"
        
        input_folder = config.get('input_folder', '')
        if input_folder and not os.path.isdir(input_folder):
            return False, f"Input folder does not exist: {input_folder}"
        
        return True, None
    except ValueError as e:
        return False, f"Invalid configuration value: {e}"
    except Exception as e:
        return False, f"Configuration validation error: {e}"


## ----------------------------------

class App(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("Face & Video Classifier Config")
        self.geometry("600x450")  # Slightly increased height for menu

        self.config_file_name = "config.yaml"  # Default config file name
        self.current_config = self.load_existing_or_default_config()

        self.create_widgets()
        self.create_menus()

        app_logger.info("Application GUI initialized.")

    def get_resource_path(self, relative_path):
        """
        Get the absolute path to a resource, works for development and for PyInstaller.
        """
        if hasattr(sys, '_MEIPASS'):
            return os.path.join(sys._MEIPASS, relative_path)
        return os.path.join(os.path.abspath("."), relative_path)

    def load_existing_or_default_config(self):
        # Use get_resource_path for the default config file if it's bundled
        # Or, if you always expect it to be next to the executable in a deployed scenario:
        config_path_for_default_load = os.path.join(
            os.path.dirname(sys.executable) if hasattr(sys, '_MEIPASS') else os.getcwd(), self.config_file_name)

        if os.path.exists(config_path_for_default_load):
            try:
                with open(config_path_for_default_load, "r", encoding="utf-8") as f:
                    app_logger.info(f"Loading default config from: {config_path_for_default_load}")
                    return yaml.safe_load(f)
            except yaml.YAMLError as e:
                app_logger.error(f"Error parsing default config file {config_path_for_default_load}: {e}")
                messagebox.showerror("Config Error", f"Error parsing default config file: {e}\nUsing default settings.")
            except Exception as e:
                app_logger.error(f"Unexpected error loading default config file {config_path_for_default_load}: {e}")
                messagebox.showerror("Config Error",
                                     f"Unexpected error loading default config: {e}\nUsing default settings.")
        else:
            app_logger.warning(
                f"Default config file not found at {config_path_for_default_load}. Creating default settings.")

        # Return default settings if file not found or error occurred
        return {
            'input_folder': "",
            'reference_folder': self.get_resource_path("reference"),  # Ensure these paths are relative to executable
            'match_folder': self.get_resource_path("match"),
            'maybe_folder': self.get_resource_path("maybe"),
            'video_match_folder': self.get_resource_path("video_match"),
            'match_threshold': MATCH_THR_DEFAULT,
            'maybe_threshold': MAYBE_THR_DEFAULT,
            'frame_interval': 30
        }

    def save_config_to_file(self, path):
        # Gather current values from GUI widgets
        config_to_save = {
            'input_folder': self.input_folder_entry.get(),
            'reference_folder': self.reference_folder_entry.get(),
            'match_folder': self.match_folder_entry.get(),
            'maybe_folder': self.maybe_folder_entry.get(),
            'video_match_folder': self.video_match_folder_entry.get(),
            'match_threshold': float(self.match_thresh_scale.get()),
            'maybe_threshold': float(self.maybe_thresh_scale.get()),
            'frame_interval': int(self.frame_interval_entry.get()),
        }
        try:
            with open(path, "w", encoding="utf-8") as f:
                yaml.dump(config_to_save, f, allow_unicode=True)
            app_logger.info(f"Configuration saved to: {path}")
            messagebox.showinfo("Save Config", f"Configuration saved successfully to:\n{path}")
        except Exception as e:
            app_logger.error(f"Failed to save config to {path}: {e}")
            messagebox.showerror("Save Config Error", f"Failed to save configuration:\n{e}")

    def update_gui_from_config(self, config_data):
        """Updates all GUI widgets with values from a config dictionary."""
        self.input_folder_entry.delete(0, tk.END)
        self.input_folder_entry.insert(0, config_data.get('input_folder', ''))

        self.reference_folder_entry.delete(0, tk.END)
        self.reference_folder_entry.insert(0, config_data.get('reference_folder', ''))

        self.match_folder_entry.delete(0, tk.END)
        self.match_folder_entry.insert(0, config_data.get('match_folder', ''))

        self.maybe_folder_entry.delete(0, tk.END)
        self.maybe_folder_entry.insert(0, config_data.get('maybe_folder', ''))

        self.video_match_folder_entry.delete(0, tk.END)
        self.video_match_folder_entry.insert(0, config_data.get('video_match_folder', ''))

        self.match_thresh_scale.set(config_data.get('match_threshold', MATCH_THR_DEFAULT))
        self.maybe_thresh_scale.set(config_data.get('maybe_threshold', MAYBE_THR_DEFAULT))

        self.frame_interval_entry.delete(0, tk.END)
        self.frame_interval_entry.insert(0, str(config_data.get('frame_interval', 30)))

        app_logger.info("GUI updated with new configuration.")

    def create_widgets(self):
        fields = [
            ("Input Folder", 'input_folder'),
            ("Reference Folder", 'reference_folder'),
            ("Match Output Folder", 'match_folder'),
            ("Maybe Output Folder", 'maybe_folder'),
            ("Video Match Folder", 'video_match_folder')
        ]

        for i, (label, key) in enumerate(fields):
            tk.Label(self, text=label).grid(row=i, column=0, sticky='e', padx=5, pady=5)
            entry = tk.Entry(self, width=50)
            entry.insert(0, self.current_config.get(key, ''))
            entry.grid(row=i, column=1, padx=5, pady=5)
            btn = tk.Button(self, text="Browse", command=lambda e=entry: self.browse_dir(e))
            btn.grid(row=i, column=2, padx=5, pady=5)
            setattr(self, f"{key}_entry", entry)  # Set as instance attribute for easy access

        tk.Label(self, text="Match Threshold").grid(row=6, column=0, sticky='e', padx=5)
        self.match_thresh_scale = tk.Scale(self, from_=0.0, to=1.0, resolution=0.01, orient=tk.HORIZONTAL, length=200)
        self.match_thresh_scale.set(self.current_config.get('match_threshold', MATCH_THR_DEFAULT))
        self.match_thresh_scale.grid(row=6, column=1, padx=5, pady=5)

        tk.Label(self, text="Maybe Threshold").grid(row=7, column=0, sticky='e', padx=5)
        self.maybe_thresh_scale = tk.Scale(self, from_=0.0, to=1.0, resolution=0.01, orient=tk.HORIZONTAL, length=200)
        self.maybe_thresh_scale.set(self.current_config.get('maybe_threshold', MAYBE_THR_DEFAULT))
        self.maybe_thresh_scale.grid(row=7, column=1, padx=5, pady=5)

        tk.Label(self, text="Frame Interval").grid(row=8, column=0, sticky='e', padx=5)
        self.frame_interval_entry = tk.Entry(self, width=10)
        self.frame_interval_entry.insert(0, str(self.current_config.get('frame_interval', 30)))
        self.frame_interval_entry.grid(row=8, column=1, sticky='w', padx=5, pady=5)

        run_btn = tk.Button(self, text="Run Processing", command=self.start_processing)
        run_btn.grid(row=9, column=1, pady=20)

        # Initial GUI update in case default config was loaded or modified
        self.update_gui_from_config(self.current_config)

    def create_menus(self):
        menubar = tk.Menu(self)
        self.config(menu=menubar)

        # File Menu
        file_menu = tk.Menu(menubar, tearoff=0)
        menubar.add_cascade(label="File", menu=file_menu)
        file_menu.add_command(label="Load Config...", command=self.load_config_from_file)
        file_menu.add_command(label="Save Config As...", command=self.save_config_as_file)
        file_menu.add_separator()
        file_menu.add_command(label="Quit", command=self.app_quit)

        # Help Menu
        help_menu = tk.Menu(menubar, tearoff=0)
        menubar.add_cascade(label="Help", menu=help_menu)
        help_menu.add_command(label="Help", command=self.show_help)
        help_menu.add_command(label="About", command=self.show_about)

    def load_config_from_file(self):
        file_path = filedialog.askopenfilename(
            title="Select Configuration File",
            filetypes=[("YAML files", "*.yaml"), ("All files", "*.*")]
        )
        if file_path:
            try:
                with open(file_path, "r", encoding="utf-8") as f:
                    new_config = yaml.safe_load(f)
                self.current_config = new_config  # Update internal config
                self.update_gui_from_config(new_config)
                app_logger.info(f"Configuration loaded from: {file_path}")
                messagebox.showinfo("Load Config", f"Configuration loaded successfully from:\n{file_path}")
            except FileNotFoundError:
                app_logger.error(f"File not found: {file_path}")
                messagebox.showerror("Load Config Error", f"File not found:\n{file_path}")
            except yaml.YAMLError as e:
                app_logger.error(f"Error parsing config file {file_path}: {e}")
                messagebox.showerror("Load Config Error", f"Error parsing config file:\n{e}")
            except Exception as e:
                app_logger.error(f"Unexpected error loading config from {file_path}: {e}")
                messagebox.showerror("Load Config Error", f"Unexpected error loading config:\n{e}")

    def save_config_as_file(self):
        file_path = filedialog.asksaveasfilename(
            title="Save Configuration File",
            defaultextension=".yaml",
            filetypes=[("YAML files", "*.yaml"), ("All files", "*.*")]
        )
        if file_path:
            self.save_config_to_file(file_path)

    def app_quit(self):
        app_logger.info("Application quitting.")
        self.destroy()  # Properly closes the Tkinter window

    def show_help(self):
        # For PyInstaller, it's safer to provide a direct URL or local HTML file
        help_file_path = self.get_resource_path("help.html")
        # Ensure the path is a proper file URL for webbrowser.open
        # urllib.parse.quote converts special characters in path to URL-safe ones
        # and then 'file:///' prefix is added for local files.
        help_url = "file:///" + urllib.request.pathname2url(os.path.abspath(help_file_path))

        app_logger.info(f"Opening help page: {help_url}")
        try:
            webbrowser.open_new_tab(help_url)
        except Exception as e:
            app_logger.error(f"Failed to open help page at {help_url}: {e}")
            messagebox.showerror("Help Error",
                                      f"Could not open help page. Ensure 'help.html' is bundled correctly.\nError: {e}")

    def show_about(self):
        app_logger.info("Displaying About dialog.")
        messagebox.showinfo(
            "About Face & Video Classifier",
            "Face & Video Classifier\n"
            "Version: 1.0.0\n"
            "Copyright © 2025 Ron Misgav\n\n"
            "Contact: ronmisgav@gmail.com"
        )

    def show_log_window(self):
        log_window = tk.Toplevel(self)  # Make it a child of the main app window
        log_window.title("Processing Log")
        log_window.geometry("700x500")

        self.update_idletasks()  # Ensure parent geometry is updated

        # Position next to the main window
        log_x = self.winfo_x() + self.winfo_width() + 10
        log_y = self.winfo_y()
        screen_width = self.winfo_screenwidth()
        screen_height = self.winfo_screenheight()

        # Adjust position if it goes off screen
        log_width = 700
        log_height = 500
        if log_x + log_width > screen_width:
            log_x = max(0, self.winfo_x() - log_width - 10)
        if log_x < 0:  # If it still goes off left, center it roughly
            log_x = (screen_width - log_width) // 2
        if log_y + log_height > screen_height:
            log_y = max(0, screen_height - log_height - 20)

        log_window.geometry(f"{log_width}x{log_height}+{log_x}+{log_y}")
        log_window.transient(self)  # Set as transient for the main window
        log_window.lift()
        log_window.focus_force()

        # These are local variables within this function's scope
        progress_tk_var = tk.IntVar(log_window)
        progress_bar = ttk.Progressbar(log_window, maximum=100, variable=progress_tk_var)
        progress_bar.pack(fill="x", padx=10, pady=5)

        log_text_widget = scrolledtext.ScrolledText(log_window, width=log_width // 8, height=25, state='disabled', wrap=tk.NONE)
        log_text_widget.pack(padx=10, pady=5, fill=tk.BOTH, expand=True)
        # Add a horizontal scrollbar
        h_scrollbar = tk.Scrollbar(log_text_widget, orient=tk.HORIZONTAL, command=log_text_widget.xview)
        h_scrollbar.pack(side=tk.BOTTOM, fill=tk.X)
        log_text_widget.config(xscrollcommand=h_scrollbar.set)


        def copy_log_to_clipboard():
            text = log_text_widget.get("1.0", tk.END).strip()
            pyperclip.copy(text)
            app_logger.info("Processing log copied to clipboard.")

        copy_button = tk.Button(log_window, text="Copy Log", command=copy_log_to_clipboard)
        copy_button.pack(pady=5)

        # Instantiate ProcessLogInterface with the log window and widgets
        return ProcessLogInterface(log_text_widget, progress_tk_var, log_window)

    def start_processing(self):
        # Get latest config from GUI before starting
        config_for_processing = {
            'input_folder': self.input_folder_entry.get(),
            'reference_folder': self.reference_folder_entry.get(),
            'match_folder': self.match_folder_entry.get(),
            'maybe_folder': self.maybe_folder_entry.get(),
            'video_match_folder': self.video_match_folder_entry.get(),
            'match_threshold': float(self.match_thresh_scale.get()),
            'maybe_threshold': float(self.maybe_thresh_scale.get()),
            'frame_interval': int(self.frame_interval_entry.get()),
        }
        
        # Validate configuration before processing
        is_valid, error_msg = validate_config(config_for_processing)
        if not is_valid:
            app_logger.error(f"Configuration validation failed: {error_msg}")
            messagebox.showerror("Configuration Error", f"Invalid configuration:\n{error_msg}")
            return

        # Save this configuration to the default file
        self.save_config_to_file(
            os.path.join(os.path.dirname(sys.executable) if hasattr(sys, '_MEIPASS') else os.getcwd(),
                         self.config_file_name))

        def threaded_run():
            try:
                # The log_win_interface is created and returned by show_log_window
                log_win_interface = self.show_log_window()
                log_win_interface.write_log("Starting processing...")

                # Use the log_win_interface for progress and messages specific to this run
                reference_encodings = load_reference_faces(
                    config_for_processing['reference_folder'],
                    log_callback=log_win_interface.write_log  # Pass the specific log function
                )

                # Ensure these functions use the log_callback if they print internally
                est_img, imageslen = estimate_image_analysis_time(config_for_processing['input_folder'])
                est_vid, framelen = estimate_video_analysis_time(config_for_processing['input_folder'],
                                                                 config_for_processing.get('frame_interval', 30))
                total_est = est_img + est_vid
                total_steps = imageslen + framelen

                # Use a Tkinter messagebox for user confirmation on the main thread
                # This needs to be done carefully from a thread.
                # A safer approach would be to use a queue or Event to signal the main thread.
                # For simplicity here, we'll assume messagebox is safe enough for short pauses.
                proceed = messagebox.askyesno("Confirm",
                                              f"Estimated time for {imageslen} images and {framelen} video frames\nis {format_seconds(total_est)}. Continue?")

                if not proceed:
                    log_win_interface.write_log("Processing cancelled by user.")
                    return

                main_with_progress(config_for_processing, progress_callback=log_win_interface.set_progress,
                                   total_steps=total_steps, reference_encodings=reference_encodings)
                log_win_interface.write_log("Processing complete.")
                
                # Offer to open output folders
                match_folder = config_for_processing.get('match_folder', '')
                maybe_folder = config_for_processing.get('maybe_folder', '')
                video_folder = config_for_processing.get('video_match_folder', '')
                
                open_results = messagebox.askyesno(
                    "Processing Complete", 
                    "All tasks finished successfully!\n\nWould you like to open the output folders?"
                )
                
                if open_results:
                    if os.path.isdir(match_folder):
                        open_folder(match_folder)
                    if os.path.isdir(maybe_folder):
                        open_folder(maybe_folder)
                    if os.path.isdir(video_folder):
                        open_folder(video_folder)

            except Exception as e:
                # Log detailed error to the file logger
                app_logger.exception("Error during processing:")
                # Display a user-friendly error in a messagebox
                messagebox.showerror("Processing Error", f"Processing failed: {e}\n\nCheck app_debug.log for details.")
            finally:
                # Ensure log_win_interface resources are cleaned up if necessary
                pass

        # Start the processing in a separate thread to keep the GUI responsive
        threading.Thread(target=threaded_run).start()

    def browse_dir(self, entry):
        folder = filedialog.askdirectory()
        if folder:
            entry.delete(0, tk.END)
            entry.insert(0, folder)
            app_logger.info(f"Folder selected: {folder}")


if __name__ == "__main__":
    app = App()
    app.mainloop()

