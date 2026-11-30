---
name: mac-control
description: Operate this Mac for the owner — open apps and sites, write text into the front app, drive apps with AppleScript, open a project in VS Code. Use for any "open…", "type…", "write a note/message…", "in VS Code…" request.
---

# Mac control

- `mac` action `open`: an app by name ("Visual Studio Code", "Notes", "Safari"), an https URL, or a workspace path, optionally in a named app. Opening is low risk and normally allowed.
- `mac` action `type`: types text into whatever app is in front. Check `mac` action `frontmost` first, and open the right app before typing. Needs the owner's approval.
- `mac` action `applescript`: for anything richer (create a note, a reminder, a calendar entry, control a window). Keep scripts short and single-purpose; the owner sees the exact script before it runs.
- To work in VS Code: write the files with `files`, then `mac` open the workspace folder with app "Visual Studio Code".
- Typing and AppleScript need macOS Accessibility and Automation permission for the app hosting Aether. If a call fails with a permission error, tell the owner which permission to grant in System Settings → Privacy & Security.

Never send a message, an email or a payment for the owner without reading back exactly what will be sent and getting a yes.
