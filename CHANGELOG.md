# Changelog

Versions follow [Semantic Versioning](https://semver.org).

## [1.1.1] - 2026-12-26

Built on 1.0.0. The automatic photo editing of 1.0.1 (branch `release/v1.0.1`) is not in this version.

### Added

- **Review page** and a **Blurry** tab on the client page: finds blurry photos and closed eyes, with sliders for the
  limits, a **Keep** button for wrong results, and **Move to backup** after a confirmation (`ai/quality_check.py`).
- **Similar** tab: groups burst shots and marks the best photo, with **Make best** and a **Best photos** view
  (`ai/group_similar.py`).
- **Albums** tab: a Best Photos group, and albums with a name, order, cover and preview, exported as numbered copies
  and a PDF (`ai/export_album.py`).
- `review - blurry`, `review - closed eyes` and `review - not sure` folders in the sorted folders.
- Two import steps: "Checking blur and eyes" and "Picking the best photos".
- New Python packages: `opencv-contrib-python` and `mediapipe`.

### Changed

- Blurry photos are no longer shown in a client's events; they are in the Blurry tab.
- The web app runs `db/schema.sql` when it first uses the database, so older databases get the new columns and tables.
- `.gitignore` also covers albums, edited photos, review backups, AI models, key files and all photo files.

## [1.0.1] - 2026-12-24

Released from the branch `release/v1.0.1`: automatic photo editing (`ai/auto_edit.py`).

## [1.0.0] - 2026-12-20

First upload.
