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
- When the server starts, the app opens ONLY that server's TCP port on
  your router automatically (UPnP, or NAT-PMP on routers that use it).
  No account, no relay, no router settings to touch, and no added
  latency: friends connect straight to your PC.
- The port is closed again when the server stops or the app quits, and
  the router lease is renewed every 10 minutes while it runs.
- If your internet provider shares one public address between customers
  (CGNAT) the app says so clearly. Direct fixes: ask the provider for a
  public IPv4 address (often free) or bridge the router in front.
  Third-party tunnels (pinggy / playit.gg) still exist but are OFF by
  default - they add latency and route traffic through someone else.

If friends can't connect
------------------------
- Click "Allow Java through firewall" in the Network panel once
  (asks for admin) — Windows Firewall can silently block Java.
- Check the Network panel: it shows whether the router accepted the
  port-forward and warns if your address is not publicly reachable.
- UPnP can be switched off inside some routers - look for a "UPnP"
  option in the router settings.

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
