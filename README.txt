MINECRAFT SERVER MANAGER
========================

Launch it
---------
- Double-click the "Minecraft Server Manager" shortcut on your Desktop
  (also in the Start Menu), or
- Double-click "Launch MCServerManager.cmd" in this folder.

How to host a public server
---------------------------
1. Open the app -> Servers -> "+ New server"
2. Pick a name, software (Paper recommended), version, RAM, and options.
   Tick the EULA box and hit "Create server".
3. Go to Dashboard -> "Start Server". First start downloads the right
   Java automatically — no setup needed.
4. When it says Online, copy the address under "Anyone in the world"
   and send it to friends. They add it in Minecraft -> Multiplayer ->
   Add Server.

How the public address works
----------------------------
- The app first tries UPnP port-forwarding on your router (best ping,
  no third parties). Your router supports it — verified working.
- If that fails, it automatically starts a free pinggy.io tunnel
  (no account needed, sessions last ~60 minutes — restart the tunnel
  for a new address). playit.gg is also available in Network settings
  if you want a permanent fixed address (free account required).

If friends can't connect
------------------------
- Click "Allow Java through firewall" in the Network panel once
  (asks for admin) — Windows Firewall can silently block Java.
- Check Network panel: if UPnP failed, make sure a tunnel is running.

Panels
------
- Dashboard: start/stop, addresses to copy, players online, uptime.
- Servers:   create/edit/delete servers (one runs at a time).
- Console:   live logs + run any server command (op, whitelist, say...).
- Network:   addresses, UPnP, tunnels, firewall fix.
- Settings:  autostart, UPnP/tunnel toggles, Java info.

Notes
-----
- Everything lives in this folder (app, servers, worlds, Java runtime).
- Deleting a server deletes its world — you'll be asked to confirm.
- "Online mode" ON = only paid Minecraft accounts can join (recommended).
- Servers -> World seed: set a seed before first start (only affects a
  newly generated world — use "Reset world" to apply it later).
- Servers -> Import map: use any downloaded Minecraft map (.zip or a
  world folder containing level.dat). Your existing world is kept as a
  world-backup-* folder, never deleted.

macOS
-----
- dist\MCServerManager-Mac.tar.gz contains ready .app bundles for both
  Apple Silicon and Intel — no Node/npm needed on the Mac. Extract it on
  the Mac (double-click), then double-click the right app for your chip.
- Rebuild any time with: node tools\build-mac.js
- On macOS, app data lives at ~/Documents/MCServerManager (outside the
  .app), so replacing the app keeps your servers and worlds.
