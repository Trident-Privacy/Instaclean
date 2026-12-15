# InstaClean

**Hardened, local-only Instagram Web cleaner for Brave & Chromium (Manifest V3).**  
Developed by **[aditya17802](https://github.com/aditya17802)**.

## Features
- **Mass Unfollow & Remove Followers:** Load your Following or Followers list, tick specific accounts (or Select All Visible), and unfollow or remove followers in bulk.
- **Like Remover:** Load your liked posts, tick the ones you want to remove, and unlike them in bulk.
- **Unsend & Delete DMs:** Unsend your own messages inside any selected DM thread (with optional keyword filter), or tick multiple DM threads to delete/hide them from your inbox.
- **Local DM Export:** Export any DM thread directly in-browser to JSON, formula-safe CSV, or Plain Text (.txt).

## Privacy & Security Architecture
- **Zero External Servers:** Strict MV3 CSP (`connect-src https://www.instagram.com; default-src 'none';`) and `host_permissions` limited strictly to `https://www.instagram.com/*`.
- **Opt-In RAM-Only Session:** Capture is locked by default and auto-wipes when the InstaClean tab closes. Your `sessionid` cookie is never copied or stored.
- **Scoped Dynamic Headers:** `Origin`/`Referer` rewriting is restricted strictly to InstaClean's own extension ID.
- **Safety Brakes:** Conservative default delays (2000–2500ms + jitter) and automatic stop on Instagram `429` / `challenge_required` / `checkpoint_required` responses.

## Installation (Brave / Chrome / Edge)
1. Extract `instaclean-hardened.zip`.
2. Open `brave://extensions` or `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the `instaclean` folder.
4. Open `https://www.instagram.com/` (logged in), click the **InstaClean** toolbar icon, and click **Detect Session Now**.
