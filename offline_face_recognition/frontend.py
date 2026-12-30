"""
Face & Video Classifier Frontend (GUI)

Modern dark-themed Tkinter GUI with:
- Responsive layout (no clipped buttons or controls)
- Thread-safe progress & log updates via Tkinter's main event loop
- Dedicated top progress header with live percentage label
- Multi-person & configurable reference_rules support

Author: Ron Misgav
Version: 2.0.0
"""
import sys
import os
import datetime
import logging
import webbrowser
import urllib.request
import threading
import subprocess
import platform
import time
from typing import Dict, Any

# --- START: Log File Redirection Setup ---
if hasattr(sys, '_MEIPASS'):
    log_dir = os.path.dirname(sys.executable)
else:
    log_dir = os.getcwd()

log_file_path = os.path.join(log_dir, "app_debug.log")

try:
    os.makedirs(os.path.dirname(log_file_path), exist_ok=True)
    logging.basicConfig(
        level=logging.DEBUG,
        format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
        datefmt='%Y-%m-%d %H:%M:%S',
        handlers=[logging.FileHandler(log_file_path, mode='a', encoding='utf-8')],
    )
    logger = logging.getLogger('my_app_logger')
    logger.setLevel(logging.DEBUG)
    logger.info(
        f"\n{'=' * 80}\nApplication Launched: {datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}\n{'=' * 80}\n"
    )

    def custom_exception_hook(exctype, value, tb):
        logger.critical(f"FATAL UNHANDLED EXCEPTION: {exctype.__name__}: {value}", exc_info=True)
        try:
            from tkinter import messagebox
            messagebox.showerror(
                "Fatal Error",
                f"An unexpected error occurred: {value}\n\nDetails logged to app_debug.log.",
            )
        except Exception as mb_e:
            logger.error(f"Could not display error messagebox: {mb_e}")
        sys.__excepthook__(exctype, value, tb)

    sys.excepthook = custom_exception_hook
except Exception as e:
    sys.__stderr__.write(f"FATAL: Could not set up logging: {e}\n")
# --- END: Log File Redirection Setup ---

import tkinter as tk
from tkinter import filedialog, messagebox, scrolledtext, ttk
import yaml
import pyperclip

from backend import (
    main_with_progress,
    estimate_image_analysis_time,
    estimate_video_analysis_time,
    load_reference_people,
    estimate_reference_analysis_time,
    MAYBE_THR_DEFAULT,
    MATCH_THR_DEFAULT,
)
from reference_rules import ReferenceRules

app_logger = logging.getLogger('my_app_logger')

# Modern Dark Slate Theme Palette
THEME = {
    "bg": "#1e222a",
    "surface": "#282c34",
    "input_bg": "#323842",
    "fg": "#e6edf3",
    "muted": "#9aa4b2",
    "border": "#3e4451",
    "accent": "#4f8ef7",
    "accent_hover": "#6ba1ff",
    "success": "#2ecc71",
    "btn_bg": "#3b4252",
    "btn_hover": "#4c566a",
}


def timestamp() -> str:
    return time.strftime("%d/%m/%Y %H:%M:%S")


def format_seconds(seconds: int) -> str:
    seconds = int(seconds)
    if seconds < 60:
        return f"{seconds} seconds"
    elif seconds < 3600:
        return f"{seconds // 60}:{seconds % 60:02d} minutes"
    else:
        return f"{seconds // 3600}:{(seconds % 3600) // 60:02d}:{seconds % 60:02d} hours"


def open_folder(folder_path: str) -> None:
    try:
        if not os.path.exists(folder_path):
            app_logger.warning(f"Folder does not exist: {folder_path}")
            return
        if platform.system() == 'Windows':
            os.startfile(folder_path)
        elif platform.system() == 'Darwin':
            subprocess.Popen(['open', folder_path])
        else:
            subprocess.Popen(['xdg-open', folder_path])
        app_logger.info(f"Opened folder: {folder_path}")
    except Exception as e:
        app_logger.error(f"Failed to open folder {folder_path}: {e}")


def validate_config(config: Dict[str, Any]) -> tuple:
    try:
        match_thr = float(config.get('match_threshold', MATCH_THR_DEFAULT))
        maybe_thr = float(config.get('maybe_threshold', MAYBE_THR_DEFAULT))
        frame_int = int(config.get('frame_interval', 30))

        if not (0.0 <= match_thr <= 1.0):
            return False, f"Match threshold must be between 0.0 and 1.0, got {match_thr}"
        if not (0.0 <= maybe_thr <= 1.0):
            return False, f"Maybe threshold must be between 0.0 and 1.0, got {maybe_thr}"
        if match_thr >= maybe_thr:
            return False, f"Match threshold ({match_thr}) must be less than Maybe threshold ({maybe_thr})"
        if frame_int <= 0:
            return False, f"Frame interval must be positive integer, got {frame_int}"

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


class App(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("Face & Video Classifier")
        self.geometry("760x560")
        self.minsize(680, 500)
        self.configure(bg=THEME["bg"])

        self.config_file_name = "config.yaml"
        self.current_config = self.load_existing_or_default_config()

        self.setup_styles()
        self.create_widgets()
        self.create_menus()

        app_logger.info("Application GUI initialized.")

    def setup_styles(self):
        s = ttk.Style(self)
        s.theme_use('clam')
        s.configure(
            'Green.Horizontal.TProgressbar',
            background=THEME["success"],
            troughcolor=THEME["input_bg"],
            bordercolor=THEME["border"],
            lightcolor=THEME["success"],
            darkcolor=THEME["success"],
            thickness=20,
        )
        s.configure(
            'Blue.Horizontal.TProgressbar',
            background=THEME["accent"],
            troughcolor=THEME["input_bg"],
            bordercolor=THEME["border"],
            lightcolor=THEME["accent"],
            darkcolor=THEME["accent"],
            thickness=20,
        )

    def get_resource_path(self, relative_path):
        if hasattr(sys, '_MEIPASS'):
            return os.path.join(sys._MEIPASS, relative_path)
        return os.path.join(os.path.abspath("."), relative_path)

    def load_existing_or_default_config(self):
        base_dir = os.path.dirname(sys.executable) if hasattr(sys, '_MEIPASS') else os.getcwd()
        config_path = os.path.join(base_dir, self.config_file_name)
        loaded_config = None

        if os.path.exists(config_path):
            try:
                with open(config_path, "r", encoding="utf-8") as f:
                    loaded_config = yaml.safe_load(f)
                    if not isinstance(loaded_config, dict) or not loaded_config:
                        loaded_config = None
            except Exception as e:
                app_logger.error(f"Error loading config: {e}")

        if loaded_config is None:
            return {
                'input_folder': "",
                'reference_folder': self.get_resource_path("reference"),
                'match_folder': self.get_resource_path("match"),
                'maybe_folder': self.get_resource_path("maybe"),
                'video_match_folder': self.get_resource_path("video_match"),
                'match_threshold': MATCH_THR_DEFAULT,
                'maybe_threshold': MAYBE_THR_DEFAULT,
                'frame_interval': 30,
            }
        return loaded_config

    def save_config_to_file(self, path):
        config_to_save = dict(self.current_config)
        config_to_save.update({
            'input_folder': self.input_folder_entry.get(),
            'reference_folder': self.reference_folder_entry.get(),
            'match_folder': self.match_folder_entry.get(),
            'maybe_folder': self.maybe_folder_entry.get(),
            'video_match_folder': self.video_match_folder_entry.get(),
            'match_threshold': float(self.match_thresh_scale.get()),
            'maybe_threshold': float(self.maybe_thresh_scale.get()),
            'frame_interval': int(self.frame_interval_entry.get()),
        })
        try:
            with open(path, "w", encoding="utf-8") as f:
                yaml.dump(config_to_save, f, allow_unicode=True, sort_keys=False)
            self.current_config = config_to_save
            app_logger.info(f"Configuration saved to: {path}")
        except Exception as e:
            app_logger.error(f"Failed to save config to {path}: {e}")
            messagebox.showerror("Save Config Error", f"Failed to save configuration:\n{e}")

    def update_gui_from_config(self, config_data):
        for key in ('input_folder', 'reference_folder', 'match_folder', 'maybe_folder', 'video_match_folder'):
            entry = getattr(self, f"{key}_entry")
            entry.delete(0, tk.END)
            entry.insert(0, config_data.get(key, ''))

        self.match_thresh_scale.set(config_data.get('match_threshold', MATCH_THR_DEFAULT))
        self.maybe_thresh_scale.set(config_data.get('maybe_threshold', MAYBE_THR_DEFAULT))

        self.frame_interval_entry.delete(0, tk.END)
        self.frame_interval_entry.insert(0, str(config_data.get('frame_interval', 30)))

    def create_widgets(self):
        # Header
        header = tk.Frame(self, bg=THEME["surface"], pady=14, padx=20)
        header.pack(fill=tk.X)
        tk.Label(
            header,
            text="Offline Face & Video Classifier",
            font=("Segoe UI", 16, "bold"),
            bg=THEME["surface"],
            fg=THEME["fg"],
        ).pack(anchor="w")
        tk.Label(
            header,
            text="Local, private face sorting — no photos ever leave your computer",
            font=("Segoe UI", 9),
            bg=THEME["surface"],
            fg=THEME["muted"],
        ).pack(anchor="w")

        # Main card
        card = tk.Frame(self, bg=THEME["bg"], padx=22, pady=16)
        card.pack(fill=tk.BOTH, expand=True)
        card.grid_columnconfigure(1, weight=1)

        fields = [
            ("Input Folder", 'input_folder'),
            ("Reference Folder", 'reference_folder'),
            ("Match Output Folder", 'match_folder'),
            ("Maybe Output Folder", 'maybe_folder'),
            ("Video Match Folder", 'video_match_folder'),
        ]

        for i, (label, key) in enumerate(fields):
            tk.Label(
                card,
                text=label,
                font=("Segoe UI", 10),
                bg=THEME["bg"],
                fg=THEME["fg"],
            ).grid(row=i, column=0, sticky='e', padx=(0, 12), pady=7)

            entry = tk.Entry(
                card,
                bg=THEME["input_bg"],
                fg=THEME["fg"],
                insertbackground=THEME["fg"],
                relief=tk.FLAT,
                font=("Segoe UI", 10),
                highlightthickness=1,
                highlightbackground=THEME["border"],
                highlightcolor=THEME["accent"],
            )
            entry.grid(row=i, column=1, sticky='ew', pady=7, ipady=4)
            setattr(self, f"{key}_entry", entry)

            btn = tk.Button(
                card,
                text="Browse",
                command=lambda e=entry: self.browse_dir(e),
                bg=THEME["btn_bg"],
                fg=THEME["fg"],
                activebackground=THEME["btn_hover"],
                activeforeground=THEME["fg"],
                relief=tk.FLAT,
                font=("Segoe UI", 9),
                padx=12,
                pady=4,
                cursor="hand2",
            )
            btn.grid(row=i, column=2, padx=(10, 0), pady=7)

        # Thresholds & interval
        tk.Label(
            card, text="Match Threshold", font=("Segoe UI", 10), bg=THEME["bg"], fg=THEME["fg"]
        ).grid(row=5, column=0, sticky='e', padx=(0, 12), pady=(14, 4))
        self.match_thresh_scale = tk.Scale(
            card,
            from_=0.0,
            to=1.0,
            resolution=0.01,
            orient=tk.HORIZONTAL,
            bg=THEME["bg"],
            fg=THEME["fg"],
            troughcolor=THEME["input_bg"],
            activebackground=THEME["accent"],
            highlightthickness=0,
        )
        self.match_thresh_scale.grid(row=5, column=1, sticky='ew', pady=(6, 4))

        tk.Label(
            card, text="Maybe Threshold", font=("Segoe UI", 10), bg=THEME["bg"], fg=THEME["fg"]
        ).grid(row=6, column=0, sticky='e', padx=(0, 12), pady=4)
        self.maybe_thresh_scale = tk.Scale(
            card,
            from_=0.0,
            to=1.0,
            resolution=0.01,
            orient=tk.HORIZONTAL,
            bg=THEME["bg"],
            fg=THEME["fg"],
            troughcolor=THEME["input_bg"],
            activebackground=THEME["accent"],
            highlightthickness=0,
        )
        self.maybe_thresh_scale.grid(row=6, column=1, sticky='ew', pady=4)

        tk.Label(
            card, text="Frame Interval", font=("Segoe UI", 10), bg=THEME["bg"], fg=THEME["fg"]
        ).grid(row=7, column=0, sticky='e', padx=(0, 12), pady=(10, 4))
        self.frame_interval_entry = tk.Entry(
            card,
            width=12,
            bg=THEME["input_bg"],
            fg=THEME["fg"],
            insertbackground=THEME["fg"],
            relief=tk.FLAT,
            font=("Segoe UI", 10),
            highlightthickness=1,
            highlightbackground=THEME["border"],
            highlightcolor=THEME["accent"],
        )
        self.frame_interval_entry.grid(row=7, column=1, sticky='w', pady=(10, 4), ipady=4)

        # Action buttons footer
        footer = tk.Frame(self, bg=THEME["surface"], pady=14, padx=22)
        footer.pack(fill=tk.X, side=tk.BOTTOM)

        self.run_btn = tk.Button(
            footer,
            text="Run Processing",
            command=self.start_processing,
            bg=THEME["accent"],
            fg="#ffffff",
            activebackground=THEME["accent_hover"],
            activeforeground="#ffffff",
            relief=tk.FLAT,
            font=("Segoe UI", 11, "bold"),
            padx=26,
            pady=8,
            cursor="hand2",
        )
        self.run_btn.pack(side=tk.RIGHT)

        self.update_gui_from_config(self.current_config)

    def create_menus(self):
        menubar = tk.Menu(self)
        self.config(menu=menubar)

        file_menu = tk.Menu(menubar, tearoff=0)
        menubar.add_cascade(label="File", menu=file_menu)
        file_menu.add_command(label="Load Config...", command=self.load_config_from_file)
        file_menu.add_command(label="Save Config As...", command=self.save_config_as_file)
        file_menu.add_separator()
        file_menu.add_command(label="Quit", command=self.app_quit)

        help_menu = tk.Menu(menubar, tearoff=0)
        menubar.add_cascade(label="Help", menu=help_menu)
        help_menu.add_command(label="Help", command=self.show_help)
        help_menu.add_command(label="About", command=self.show_about)

    def load_config_from_file(self):
        file_path = filedialog.askopenfilename(
            title="Select Configuration File",
            filetypes=[("YAML files", "*.yaml"), ("All files", "*.*")],
        )
        if file_path:
            try:
                with open(file_path, "r", encoding="utf-8") as f:
                    new_config = yaml.safe_load(f) or {}
                self.current_config = new_config
                self.update_gui_from_config(new_config)
                messagebox.showinfo("Load Config", f"Configuration loaded from:\n{file_path}")
            except Exception as e:
                messagebox.showerror("Load Config Error", f"Failed to load config:\n{e}")

    def save_config_as_file(self):
        file_path = filedialog.asksaveasfilename(
            title="Save Configuration File",
            defaultextension=".yaml",
            filetypes=[("YAML files", "*.yaml"), ("All files", "*.*")],
        )
        if file_path:
            self.save_config_to_file(file_path)
            messagebox.showinfo("Save Config", f"Configuration saved to:\n{file_path}")

    def app_quit(self):
        self.destroy()

    def show_help(self):
        help_file_path = self.get_resource_path("help.html")
        help_url = "file:///" + urllib.request.pathname2url(os.path.abspath(help_file_path))
        try:
            webbrowser.open_new_tab(help_url)
        except Exception as e:
            messagebox.showerror("Help Error", f"Could not open help page:\n{e}")

    def show_about(self):
        messagebox.showinfo(
            "About Face & Video Classifier",
            "Face & Video Classifier\nVersion: 2.0.0\nOffline privacy-first face sorting",
        )

    def show_log_window(self):
        log_window = tk.Toplevel(self)
        log_window.title("Processing Log")
        log_window.geometry("740x520")
        log_window.configure(bg=THEME["bg"])

        self.update_idletasks()
        log_width, log_height = 740, 520
        log_x = self.winfo_x() + self.winfo_width() + 12
        log_y = self.winfo_y()
        screen_w = self.winfo_screenwidth()
        screen_h = self.winfo_screenheight()
        if log_x + log_width > screen_w:
            log_x = max(0, (screen_w - log_width) // 2)
        if log_y + log_height > screen_h:
            log_y = max(0, screen_h - log_height - 40)
        log_window.geometry(f"{log_width}x{log_height}+{log_x}+{log_y}")
        log_window.transient(self)

        # Dedicated top frame so the progress bar ALWAYS stays at the top
        top_frame = tk.Frame(log_window, bg=THEME["surface"], padx=14, pady=12)
        top_frame.pack(side=tk.TOP, fill=tk.X)

        label_row = tk.Frame(top_frame, bg=THEME["surface"])
        label_row.pack(fill=tk.X, pady=(0, 6))
        tk.Label(
            label_row,
            text="Processing Progress",
            font=("Segoe UI", 10, "bold"),
            bg=THEME["surface"],
            fg=THEME["fg"],
        ).pack(side=tk.LEFT)
        pct_label = tk.Label(
            label_row,
            text="0%",
            font=("Segoe UI", 10, "bold"),
            bg=THEME["surface"],
            fg=THEME["accent"],
        )
        pct_label.pack(side=tk.RIGHT)

        progress_var = tk.IntVar(log_window, value=0)
        progress_bar = ttk.Progressbar(
            top_frame,
            maximum=100,
            variable=progress_var,
            style='Blue.Horizontal.TProgressbar',
        )
        progress_bar.pack(fill=tk.X)

        # Log text area
        text_frame = tk.Frame(log_window, bg=THEME["bg"], padx=14, pady=10)
        text_frame.pack(fill=tk.BOTH, expand=True)

        log_text_widget = scrolledtext.ScrolledText(
            text_frame,
            state='disabled',
            wrap=tk.WORD,
            bg=THEME["input_bg"],
            fg=THEME["fg"],
            font=("Consolas", 9),
            relief=tk.FLAT,
            insertbackground=THEME["fg"],
        )
        log_text_widget.pack(fill=tk.BOTH, expand=True)

        # Bottom controls
        bottom_frame = tk.Frame(log_window, bg=THEME["bg"], padx=14, pady=10)
        bottom_frame.pack(fill=tk.X, side=tk.BOTTOM)

        def copy_log_to_clipboard():
            text = log_text_widget.get("1.0", tk.END).strip()
            pyperclip.copy(text)

        tk.Button(
            bottom_frame,
            text="Copy Log",
            command=copy_log_to_clipboard,
            bg=THEME["btn_bg"],
            fg=THEME["fg"],
            activebackground=THEME["btn_hover"],
            activeforeground=THEME["fg"],
            relief=tk.FLAT,
            font=("Segoe UI", 9),
            padx=14,
            pady=5,
            cursor="hand2",
        ).pack(side=tk.RIGHT)

        class ProcessLogInterface:
            def __init__(self, text_widget, p_var, p_bar, p_label, parent_win):
                self.process_log_text = text_widget
                self.progress_var = p_var
                self.progress_bar = p_bar
                self.pct_label = p_label
                self.parent_log_window = parent_win

            def write_log(self, msg):
                if self.parent_log_window.winfo_exists():
                    self.process_log_text.configure(state='normal')
                    self.process_log_text.insert(tk.END, f"{timestamp()}  {msg}\n")
                    self.process_log_text.see(tk.END)
                    self.process_log_text.configure(state='disabled')
                    self.parent_log_window.update_idletasks()

            def set_progress(self, percent):
                if self.parent_log_window.winfo_exists():
                    pct = max(0, min(100, int(percent)))
                    self.progress_var.set(pct)
                    self.pct_label.config(text=f"{pct}%")
                    self.parent_log_window.update_idletasks()

            def set_progress_bar_style(self, style_name):
                if self.parent_log_window.winfo_exists():
                    self.progress_bar.config(style=style_name)
                    self.parent_log_window.update_idletasks()

        return ProcessLogInterface(log_text_widget, progress_var, progress_bar, pct_label, log_window)

    def start_processing(self):
        try:
            frame_interval = int(self.frame_interval_entry.get())
        except ValueError:
            messagebox.showerror("Configuration Error", "Frame interval must be a whole number.")
            return

        config_for_processing = {
            'input_folder': self.input_folder_entry.get(),
            'reference_folder': self.reference_folder_entry.get(),
            'match_folder': self.match_folder_entry.get(),
            'maybe_folder': self.maybe_folder_entry.get(),
            'video_match_folder': self.video_match_folder_entry.get(),
            'match_threshold': float(self.match_thresh_scale.get()),
            'maybe_threshold': float(self.maybe_thresh_scale.get()),
            'frame_interval': frame_interval,
        }

        is_valid, error_msg = validate_config(config_for_processing)
        if not is_valid:
            app_logger.error(f"Configuration validation failed: {error_msg}")
            messagebox.showerror("Configuration Error", f"Invalid configuration:\n{error_msg}")
            return

        base_dir = os.path.dirname(sys.executable) if hasattr(sys, '_MEIPASS') else os.getcwd()
        self.save_config_to_file(os.path.join(base_dir, self.config_file_name))

        self.run_btn.config(state='disabled')
        log_win_interface = self.show_log_window()
        log_win_interface.write_log("Starting processing...")

        def run_on_ui(fn):
            done = threading.Event()
            result_holder = {}

            def wrapper():
                try:
                    result_holder['value'] = fn()
                finally:
                    done.set()

            self.after(0, wrapper)
            done.wait()
            return result_holder.get('value')

        def safe_log(msg):
            self.after(0, lambda m=msg: log_win_interface.write_log(m))

        def safe_progress(pct):
            self.after(0, lambda p=pct: log_win_interface.set_progress(p))

        def safe_style(style_name):
            self.after(0, lambda s=style_name: log_win_interface.set_progress_bar_style(s))

        def threaded_run():
            try:
                rules = ReferenceRules.from_dict(self.current_config.get('reference_rules'))

                safe_log("[PHASE] Loading Reference Faces...")
                safe_style('Green.Horizontal.TProgressbar')
                safe_progress(0)

                _, ref_imageslen = estimate_reference_analysis_time(config_for_processing['reference_folder'])
                est_img, imageslen = estimate_image_analysis_time(config_for_processing['input_folder'])
                est_vid, framelen = estimate_video_analysis_time(
                    config_for_processing['input_folder'],
                    config_for_processing.get('frame_interval', 30),
                )
                total_steps = max(1, ref_imageslen + imageslen + framelen)

                people_encodings, _, current_global_step_offset = load_reference_people(
                    config_for_processing['reference_folder'],
                    rules=rules,
                    log_callback=safe_log,
                    progress_callback=safe_progress,
                    current_global_step_offset=0,
                    total_global_steps=total_steps,
                )

                if not people_encodings:
                    safe_log("[ERROR] No valid reference faces loaded. Processing cannot continue.")
                    run_on_ui(lambda: messagebox.showerror(
                        "Processing Error",
                        "No valid reference faces loaded. Please check your reference folder.",
                    ))
                    return

                safe_log(f"[PHASE] Loaded {len(people_encodings)} person(s). Estimating total work...")

                proceed = run_on_ui(lambda: messagebox.askyesno(
                    "Confirm",
                    f"Estimated time for {imageslen} images and {framelen} video frames\n"
                    f"is {format_seconds(est_img + est_vid)}. Continue?",
                ))
                if not proceed:
                    safe_log("Processing cancelled by user.")
                    return

                safe_style('Blue.Horizontal.TProgressbar')

                main_with_progress(
                    config_for_processing,
                    message_callback=safe_log,
                    progress_callback=safe_progress,
                    total_steps=total_steps,
                    reference_encodings=people_encodings,
                    current_global_step_offset=current_global_step_offset,
                )
                safe_log("Processing complete.")

                open_results = run_on_ui(lambda: messagebox.askyesno(
                    "Processing Complete",
                    "All tasks finished successfully!\n\nWould you like to open the output folders?",
                ))
                if open_results:
                    for key in ('match_folder', 'maybe_folder', 'video_match_folder'):
                        folder = config_for_processing.get(key, '')
                        if os.path.isdir(folder):
                            open_folder(folder)

            except Exception as e:
                app_logger.exception("Error during processing:")
                err_text = str(e)
                run_on_ui(lambda: messagebox.showerror(
                    "Processing Error",
                    f"Processing failed: {err_text}\n\nCheck app_debug.log for details.",
                ))
            finally:
                def cleanup():
                    if self.run_btn.winfo_exists():
                        self.run_btn.config(state='normal')
                self.after(0, cleanup)

        threading.Thread(target=threaded_run, daemon=True).start()

    def browse_dir(self, entry):
        folder = filedialog.askdirectory()
        if folder:
            entry.delete(0, tk.END)
            entry.insert(0, folder)
            app_logger.info(f"Folder selected: {folder}")


if __name__ == "__main__":
    app = App()
    app.mainloop()
