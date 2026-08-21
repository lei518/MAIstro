"""
MAIstro full reset script.

Deletes ALL uploaded sheets, ALL practice sessions, and their
associated pitch/mistake data — plus the physical image and
MusicXML files on disk. This is a hard reset, not surgical cleanup.

Because sessions reference sheets (foreign key), and pitch_data /
mistakes reference sessions, wiping sheets means wiping ALL of
practice history too — there is no way to keep one without the
other once the sheets that history is attached to are gone.

USAGE (run from inside your backend folder, or anywhere above it):

    python wipe_sheets.py
        Reports what WOULD be deleted (counts only). Makes no
        changes. Always run this first.

    python wipe_sheets.py --confirm
        Shows the same report, then asks you to type a confirmation
        phrase before actually deleting anything.

    python wipe_sheets.py --db "C:\\path\\to\\maistro.db" --confirm
        Skip auto-detection and point at a specific database file.
"""

from __future__ import annotations

import argparse
import sqlite3
import sys
from pathlib import Path


def find_settings_py(start: Path) -> Path | None:
    for candidate in start.rglob("settings.py"):
        return candidate

    return None


def guess_paths(start: Path):
    settings_path = find_settings_py(start)

    if settings_path is None:
        return None, None, None

    # Mirrors settings.py's own defaults. If you're using
    # MAISTRO_DATA_DIR / MAISTRO_DB_PATH env var overrides, pass
    # --db explicitly instead of relying on this guess.
    data_dir = settings_path.parent / "data"

    return (
        data_dir / "maistro.db",
        data_dir / "uploads",
        data_dir / "sheets",
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)

    parser.add_argument(
        "--db",
        type=str,
        default=None,
        help="Path to maistro.db. If omitted, searches for "
        "settings.py nearby and infers the default location.",
    )

    parser.add_argument(
        "--confirm",
        action="store_true",
        help="Actually delete everything (after typing a "
        "confirmation phrase). Without this flag, only reports "
        "what would be deleted.",
    )

    args = parser.parse_args()

    if args.db:
        db_path = Path(args.db)
        data_dir = db_path.parent
        upload_dir = data_dir / "uploads"
        sheet_dir = data_dir / "sheets"
    else:
        db_path, upload_dir, sheet_dir = guess_paths(Path.cwd())

        if db_path is None:
            print(
                "Could not find maistro.db automatically. "
                "Re-run with --db \"C:\\full\\path\\to\\maistro.db\"."
            )
            return 1

    if not db_path.exists():
        print(f"Database not found at: {db_path}")
        return 1

    print(f"Database:   {db_path}")
    print(f"Upload dir: {upload_dir}")
    print(f"Sheet dir:  {sheet_dir}\n")

    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA foreign_keys=ON")

    sheet_count = conn.execute(
        "SELECT COUNT(*) FROM sheets"
    ).fetchone()[0]

    session_count = conn.execute(
        "SELECT COUNT(*) FROM sessions"
    ).fetchone()[0]

    pitch_count = conn.execute(
        "SELECT COUNT(*) FROM pitch_data"
    ).fetchone()[0]

    mistake_count = conn.execute(
        "SELECT COUNT(*) FROM mistakes"
    ).fetchone()[0]

    upload_files = (
        [f for f in upload_dir.glob("*") if f.is_file()]
        if upload_dir.exists()
        else []
    )

    sheet_files = (
        [f for f in sheet_dir.glob("*") if f.is_file()]
        if sheet_dir.exists()
        else []
    )

    print("This will permanently delete:")
    print(f"  {sheet_count} sheet(s)")
    print(f"  {session_count} practice session(s)")
    print(f"  {pitch_count} pitch data row(s)")
    print(f"  {mistake_count} mistake row(s)")
    print(f"  {len(upload_files)} uploaded image file(s)")
    print(f"  {len(sheet_files)} MusicXML file(s)")
    print()
    print(
        "NOTE: this deletes ALL practice history, not just "
        "sheets — sessions can't exist without the sheet they "
        "reference, so there's no way to keep one without the "
        "other."
    )
    print()

    if sheet_count == 0 and session_count == 0:
        print("Nothing to delete.")
        conn.close()
        return 0

    if not args.confirm:
        print("Re-run with --confirm to actually delete everything.")
        conn.close()
        return 0

    typed = input("Type DELETE ALL (exactly, in caps) to proceed: ")

    if typed != "DELETE ALL":
        print("Cancelled — nothing was deleted.")
        conn.close()
        return 0

    # Deletion order matters: children before parents, to satisfy
    # the foreign key constraints (mistakes/pitch_data -> sessions
    # -> sheets).
    conn.execute("DELETE FROM mistakes")
    conn.execute("DELETE FROM pitch_data")
    conn.execute("DELETE FROM sessions")
    conn.execute("DELETE FROM sheets")
    conn.commit()

    # Reclaim disk space now that the rows are gone.
    conn.execute("VACUUM")
    conn.close()

    deleted_files = 0

    for f in (*upload_files, *sheet_files):
        try:
            f.unlink()
            deleted_files += 1
        except OSError as exc:
            print(f"  Could not delete {f}: {exc}")

    print(
        f"\nDeleted all database rows and {deleted_files} file(s). "
        "You can now re-upload your sheets."
    )

    return 0


if __name__ == "__main__":
    sys.exit(main())