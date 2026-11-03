# Video Annotator

A browser-based tool for marking time intervals (events) in videos and exporting them to CSV.
It's plain HTML/CSS/JavaScript with no dependencies and no build step.

## Getting started

Open `index.html` in Chrome or Edge.

If the folder picker doesn't open from a `file://` page, serve the folder locally:

```bash
python3 -m http.server 8000
# then open http://localhost:8000
```

Firefox and Safari work too. They don't support the folder-picker API, so the app falls back
to the browser's standard folder upload dialog.

## Workflow

1. **📁 Open folder**: pick a folder. Videos in it and all its subfolders are listed on the left.
2. **Pick a video** from the list (use the filter box to search). It loads in the center.
3. **Navigate**:
   - Click or drag on the timeline to jump to a point. Hovering shows the time under the cursor.
   - The **zoom bar** below it shows a short window centred on the current position, with a time
     ruler, for precise positioning. Pick its width (30 s to 30 min, default 10 min) from the
     **Zoom** menu. The window is outlined on the main timeline and its start and end times are
     shown to the right. It stays still while you drag on it and re-centres when you let go.
   - Use the buttons to move ±1s or ±10s, step one frame, or change speed (0.5× to 16×).
4. **Mark events**:
   - **⏵ Mark start** at the start of an event, **⏹ Mark end** at its end.
   - An open (not yet ended) event shows as a striped green bar. **Cancel** discards it.
   - Saved events show as amber bars on the timeline and as rows in the **Events** panel.
5. **Fix events** in the Events panel:
   - Type a new time directly (`HH:MM:SS`, `MM:SS` or plain seconds, decimals allowed).
   - ⇤ / ⇥ set the start / end to the current position, ▶ plays the event from its start, ✕ deletes it.
   - The **This video / All videos** toggle at the top of the panel switches between the current
     video's events and every event in the folder. In **All videos**, events are grouped by video
     in folding sections (**Expand all** / **Collapse all**). ▶ on another video's event loads that
     video and plays from the event's start, and **Open** loads a video without playing it.
     Its times can be edited and deleted too, but ⇤ / ⇥ only work on the current video.
6. **⬇ Export CSV** downloads `<folder>_events.csv` with the events for all videos.

## CSV format

```csv
"video_name","beg_at","end_at"
"video.mp4",00:00:10,00:01:00
"video.mp4",00:02:05,00:02:30
"clip2.mp4",00:00:03,00:00:20
```

- The first line is the header row. Each line after it is one event.
- Video names are always double-quoted. A `"` inside a name is written as `""`.
- A video in a subfolder is written with its path relative to the chosen folder, e.g. `"day1/cam2.mp4"`.
- Times are rounded to the nearest whole second (`HH:MM:SS`).
- Rows are sorted by video name, then by start time.

## Saving and resuming

- Events save automatically in the browser's local storage, keyed by folder name.
  Reopening a folder with the same name restores its events.
- **Import CSV** loads a previously exported CSV and merges it in, skipping duplicate events.
  Use it to move work between machines or browsers, or to recover from cleared browser data.

- **🗑 Clear all** deletes the saved events for every folder from this browser, after asking you to
  confirm. It can't be undone, so export a CSV first if you need the events.

Local storage is per browser and per site. Export the CSV regularly as your real backup.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `Space` | Play / pause |
| `←` / `→` | Back / forward 1 s |
| `Shift` + `←` / `→` | Back / forward 10 s |
| `,` / `.` | Previous / next frame |
| `[` or `S` | Mark start |
| `]` or `E` | Mark end |
| `Esc` | Cancel the open event |
| `-` / `=` | Slower / faster |
| `N` / `P` | Next / previous video |

Shortcuts don't fire while you're typing in a text field.

## Limitations

- **Playable formats** depend on the browser. MP4 (H.264), WebM and most MOV files work.
  MKV and AVI often don't, and the player shows a message when a file can't be decoded.
  Convert unsupported files first, for example:
  `ffmpeg -i input.mkv -c:v libx264 -c:a aac output.mp4`
- **Frame step** assumes 30 fps, because browsers don't report a video's real frame rate.
- **Speeds above 16×** aren't supported by browsers.
- Switching to another video discards an open (unended) event.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Page layout |
| `style.css` | Styles |
| `app.js` | All application logic |
