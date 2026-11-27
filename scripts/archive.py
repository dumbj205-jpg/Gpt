"""Import and export bounded project ZIPs without running project code."""
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import sys
from zipfile import ZIP_DEFLATED, ZipFile
import tarfile

MAX_FILES = 12_000
MAX_BYTES = 500 * 1024 * 1024
SKIP_DIRS = {
    ".git", "node_modules", ".venv", "__pycache__", "__macosx",
    ".pytest_cache", ".ruff_cache",
}
SKIP_FILES = {".ds_store", ".npmrc", ".pypirc", ".dashboard-secret", ".dashboard-session-secret"}
TEMPLATE_ENV = {".env.example", ".env.sample", ".env.template"}
SECRET_NAME = re.compile(r"(?:token|secret|password|credentials?|api[_-]?key)$", re.IGNORECASE)
SECRET_VALUE = re.compile(
    rb"(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,8}\.[A-Za-z0-9_-]{20,}"
    rb"|(?:gsk_|sk-or-v1-|ghp_)[A-Za-z0-9_-]{15,}"
)
TEXT_EXTENSIONS = {".txt", ".log", ".md", ".js", ".mjs", ".cjs", ".ts", ".py", ".json", ".yaml", ".yml", ".toml", ".ini", ".sh", ".html"}


def clean_template(text):
    lines = []
    for line in text.splitlines():
        match = re.match(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=", line)
        if match:
            lines.append(f"{match[1]}=")
    return "\n".join(lines) + "\n"


def clean_settings(data, state):
    if isinstance(data, dict):
        for key, value in data.items():
            if SECRET_NAME.search(key) and isinstance(value, str) and value:
                state.append(value)
                data[key] = ""
            else:
                clean_settings(value, state)
    elif isinstance(data, list):
        for entry in data:
            clean_settings(entry, state)


def safe_parts(entry):
    raw = entry.orig_filename
    name = raw[:-1] if raw.endswith("/") else raw
    if not name or len(name) > 768 or "\\" in name or ":" in name or any(ord(c) < 32 or ord(c) == 127 for c in name):
        raise ValueError("The ZIP has an unsafe file path.")
    parts = name.split("/")
    if len(parts) > 40 or any(part in ("", ".", "..") or len(part.encode()) > 240 for part in parts):
        raise ValueError("The ZIP has an unsafe file path.")
    kind = stat.S_IFMT(entry.external_attr >> 16)
    if kind not in {0, stat.S_IFREG, stat.S_IFDIR} or entry.flag_bits & 1:
        raise ValueError("Use a ZIP with regular files and folders, without encryption or links.")
    return tuple(parts)


def skipped(parts):
    lower = [p.lower() for p in parts]
    name = lower[-1]
    return (
        any(p in SKIP_DIRS for p in lower)
        or name in SKIP_FILES
        or (name == ".env" or name.startswith(".env.")) and name not in TEMPLATE_ENV
        or name.endswith((".pem", ".p12", ".pfx", ".key"))
        or name in {"id_rsa", "id_ed25519"}
    )


def import_zip(source, destination):
    saved, omitted, sanitized = 0, 0, 0
    with ZipFile(source) as bundle:
        all_entries = bundle.infolist()
        if len(all_entries) > MAX_FILES or sum(entry.file_size for entry in all_entries) > MAX_BYTES:
            raise ValueError("The ZIP expands beyond the 500 MiB or 12,000-entry limit.")
        entries = []
        folders = []
        seen = set()
        known_values = []
        settings = {}
        for entry in all_entries:
            parts = safe_parts(entry)
            if parts in seen:
                raise ValueError("The ZIP contains duplicate paths.")
            seen.add(parts)
            if entry.is_dir():
                if not skipped(parts):
                    folders.append(parts)
                continue
            if skipped(parts):
                omitted += 1
                if parts[-1].lower() == ".env" and entry.file_size < 256_000:
                    for line in bundle.read(entry).decode("utf-8", "replace").splitlines():
                        key, equals, value = line.partition("=")
                        if equals and SECRET_NAME.search(key.strip()) and len(value.strip()) >= 12:
                            known_values.append(value.strip().strip("'\""))
                continue
            entries.append((entry, parts))
            if parts[-1].lower() == "config.json" and entry.file_size < 2_000_000:
                try:
                    data = json.loads(bundle.read(entry))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    continue
                changes = []
                clean_settings(data, changes)
                if changes:
                    settings[parts] = data
                    known_values.extend(value for value in changes if len(value) >= 12)
        if not entries:
            raise ValueError("The ZIP has no project files to import.")
        prefix = 0
        while all(len(parts) > prefix + 1 for _, parts in entries):
            if len({parts[prefix] for _, parts in entries}) != 1:
                break
            prefix += 1
        if prefix and any(parts[:prefix] != entries[0][1][:prefix] for parts in folders if len(parts) >= prefix):
            prefix = 0
        for parts in folders:
            if len(parts) > prefix:
                destination.joinpath(*parts[prefix:]).mkdir(parents=True, exist_ok=True)
        patterns = [value.encode() for value in set(known_values) if value]
        for entry, parts in entries:
            output = destination.joinpath(*parts[prefix:])
            output.parent.mkdir(parents=True, exist_ok=True)
            original_path = PurePosixPath(*parts)
            if parts in settings:
                output.write_text(json.dumps(settings[parts], indent=2, ensure_ascii=False) + "\n")
                sanitized += 1
            elif parts[-1].lower() in TEMPLATE_ENV:
                output.write_text(clean_template(bundle.read(entry).decode("utf-8", "replace")))
                sanitized += 1
            elif original_path.suffix.lower() in TEXT_EXTENSIONS and entry.file_size <= 4_000_000:
                raw = bundle.read(entry)
                cleaned = raw
                for pattern in patterns:
                    cleaned = cleaned.replace(pattern, b"[redacted]")
                cleaned = SECRET_VALUE.sub(b"[redacted]", cleaned)
                output.write_bytes(cleaned)
                sanitized += int(cleaned != raw)
            else:
                with bundle.open(entry) as incoming, output.open("xb") as outgoing:
                    shutil.copyfileobj(incoming, outgoing, length=1024 * 1024)
            executable = (entry.external_attr >> 16) & 0o111
            output.chmod(0o755 if executable else 0o644)
            saved += 1
    return {"files": saved, "omitted": omitted, "sanitized": sanitized}


def export_zip(source, destination):
    with ZipFile(destination, "w", ZIP_DEFLATED, compresslevel=3) as bundle:
        for path in sorted(source.rglob("*")):
            rel = path.relative_to(source)
            if path.is_symlink() or skipped(rel.parts):
                continue
            if path.is_file():
                bundle.write(path, rel.as_posix())
            elif path.is_dir() and not any(path.iterdir()):
                bundle.write(path, rel.as_posix() + "/")
    return {"ok": True}


def export_tar(source, destination):
    with tarfile.open(destination, "w") as bundle:
        for path in sorted(source.rglob("*")):
            rel = path.relative_to(source)
            if path.is_symlink() or skipped(rel.parts):
                continue
            bundle.add(path, arcname=rel.as_posix(), recursive=False)
    return {"ok": True}


if __name__ == "__main__":
    try:
        action, original, target = sys.argv[1:4]
        operations = {"import": import_zip, "export": export_zip, "tar": export_tar}
        result = operations[action](Path(original), Path(target))
        print(json.dumps(result))
    except Exception as error:
        # Path and decoder errors can include user-supplied data.
        message = str(error) if type(error) is ValueError else "The archive could not be processed."
        print(json.dumps({"error": message}))
        sys.exit(1)
