# Foxmate for Firefox

*[Українською](README.uk.md)*

Claude Code in your own Firefox, with your own sign-ins. It reads pages, clicks, types and takes screenshots, on the sites you allow. You see its cursor on the page and can stop it with one button.

![Claude's cursor, the glow around the page and the Stop button](docs/foxmate.png)

Unofficial: not made or endorsed by Anthropic or Mozilla.

## Try asking

- "Open my shop's orders page in Firefox and list the orders that have not been sent."
- "I have a long article open. Summarise it and find what it says about prices."
- "Fill in this form with the details from `contacts.csv`, but do not send it."
- "Check that the sign-up page on localhost works, and show me a screenshot of what breaks."

## Install

You need [Claude Code](https://code.claude.com/docs/en/setup), Firefox 142 or newer and [Node.js](https://nodejs.org) 22 or newer.

1. **Claude Code.** Run this in it, then restart it:

       /plugin install foxmate --marketplace 4bit33/foxmate

2. **Firefox.** Foxmate is not in the Firefox add-on store yet. Download this repository, open `about:debugging#/runtime/this-firefox`, press **Load Temporary Add-on** and choose `extension/manifest.json`. Firefox forgets temporary add-ons when it restarts.
3. **Key, once.** Ask Claude to do something in Firefox. It shows you a key. Copy it, press the Foxmate button in Firefox and paste it under **Key**.

## Use

- If the site is already open, Claude works in that tab. Otherwise it opens a new one. It never takes your own tab to another site.
- When work starts, Firefox flashes on the taskbar and the tab is ready in front. If you are in Firefox at that moment, your tabs are left alone.
- The tab Claude works in has an orange dot on its icon. Claude's screenshots do not include its cursor and glow.
- **Stop Claude** at the bottom of the page disconnects it. Turn it on again in the Foxmate menu.

### Permissions

Firefox asks you about every new site:

| Answer | Meaning |
|---|---|
| **Always** | Do not ask about this site again |
| **This time** | Until Claude has not used the site for 30 minutes |
| **No** | The site is closed, and Claude does not see it when it searches your tabs |
| **Allow all sites and stop asking** | Only sites you answered **No** stay closed |

`google.com` and `mail.google.com` count as different sites. Change your decisions in the Foxmate menu. Without permission Claude can learn only the site and title of an open tab, and only if they match its search.

## Safety

- **What it runs and sends.** The plugin runs one program on your computer, `server.mjs`, and creates one file, `.foxmate-key`. It opens your other files only to attach them to a page. Claude Code receives the text, screenshots and addresses of the pages it works on and sends them to Anthropic to answer you. Foxmate itself talks only to Firefox on the same computer: no analytics, no downloads.
- **Key.** Everything between Claude Code and the extension is encrypted. Without the key another program cannot control Firefox, read your pages or repeat an old command. The key is in the file `.foxmate-key` in your home folder. It does not stop a program that can read all your files: that program can read the key, and your Firefox profile too.
- **Passwords, one-time codes and payment cards.** Claude does not fill in these fields and does not see their contents in the page text. Fields that the page does not mark are recognised by name, so mistakes are possible. On a screenshot Claude sees what you see.
- **Journal.** "What Claude did" in the menu lists the last 300 actions. It never includes typed text and never leaves Firefox.
- A page can contain text that tries to give Claude orders. Claude is told to treat it as data, but no such defence is perfect. Watch what it does on important sites.

More in the [privacy policy](PRIVACY.md).

## How it works

    Claude Code ── stdio (MCP) ── server.mjs ── http://127.0.0.1:47813 ── extension ── the sites you allowed

No dependencies. Any number of Claude sessions can share one Firefox profile.

## If something does not work

| The Foxmate badge | What to do |
|---|---|
| nothing | Claude Code is not running, or the plugin is not installed: check `/mcp` |
| `KEY` | Ask Claude to do something in Firefox and paste the key it shows |
| `OFF` | You stopped Claude: turn it on in the Foxmate menu |
| `ON` | Everything is connected |

- After an update, restart all Claude sessions.
- Clicks and keys are synthetic, because Firefox gives extensions no real ones. A few sites ignore them, and CSS `:hover` does not react.
- Firefox does not let extensions into `about:` pages, addons.mozilla.org, PDFs and error pages.
- Another problem? [Open an issue](https://github.com/4bit33/foxmate/issues).

## Development

    node test.mjs

This starts a separate hidden Firefox with a temporary profile, key and port, and never touches yours. The parts can run at the same time: `node test.mjs ui`, `sites`, `scroll`, `tools`; `slow` checks scrolling at 8 frames a second. Set `FIREFOX` if Firefox is not in `C:/Program Files/Mozilla Firefox`.

Package the extension for Mozilla with `git archive -o foxmate.zip HEAD:extension`.

[MIT license](LICENSE)
