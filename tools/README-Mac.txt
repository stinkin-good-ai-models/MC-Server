MINECRAFT SERVER MANAGER — macOS
=================================

INSTALL (30 seconds)
--------------------
1. Double-click "Install.command" — that's the whole install.
   It picks the right app for your chip automatically, copies it to
   /Applications, and opens it.
2. Done — the app now lives in Applications like any other Mac app
   (Launchpad, Spotlight, dock — all work).

If "Install.command" won't open (macOS may block it once), use the
manual route instead: drag the right .app into Applications yourself:
  • "Minecraft Server Manager (Apple Silicon).app"  →  M1, M2, M3, M4
  • "Minecraft Server Manager (Intel).app"          →  older Intel Macs
( menu → About This Mac tells you which chip you have.)

If the app says it's "damaged" or "can't be opened", it was quarantined
during download — run this once in Terminal:
    xattr -cr "/Applications/Minecraft Server Manager.app"

Your data
---------
Servers, worlds, Java runtimes and settings live in
   ~/Documents/MCServerManager
— NOT inside the .app — so you can update or replace the app freely.

Hosting publicly
----------------
Same as the Windows build: hit Start — the app opens the server port
on your router automatically (UPnP or NAT-PMP), directly, with no
account and no relay. Third-party tunnels are off by default (opt-in
in the Network panel, only needed behind CGNAT). If friends can't
connect, use the Firewall card in the Network panel once.
