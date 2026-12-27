# Selection tools

Adds a right-click menu over text selected in a conversation: **解释含义 / Explain selection** and **Edge TTS 播放 / Read aloud (Edge TTS)**, plus **复制文本 / Copy text** so the browser's own menu is not lost.

Drag-select any conversation text, then right-click inside the selection. The menu opens below the pointer.

- **解释含义** sends the selection to the current session as one prompt that asks for a short summary followed by the key concepts, background, and any code or terms worth explaining. Your draft in the composer is left untouched.
- **Edge TTS 播放** synthesizes the selection with Microsoft Edge's read-aloud service and plays the MP3 through the page. Selecting another passage replaces the current playback; reopening the menu while audio plays shows **停止播放 / Stop playback**.
- **复制文本** copies the selection to the clipboard.

## How it is wired

| Half | File | Role |
| --- | --- | --- |
| Host | `index.js` | Registers `POST /selection-tools/tts` on the GUI's own web server and returns `audio/mpeg`. |
| Host | `edge-tts.js` | Dependency-free RFC 6455 client for `wss://speech.platform.bing.com`, with SSML and turn parsing. |
| Host | `drm.js`, `tables.js` | The `Sec-MS-GEC` v2 request signature the service requires. |
| Client | `client.js` | Registers a `contextmenu` consumer on `conversation.chat.text-interaction` and the menu surface for it. |

The browser never contacts Microsoft directly: the service needs handshake headers a page cannot set, so the host performs the exchange and the page fetches from its own origin.

## Configuration

All keys are optional; edit the inserted entry in the profile's patch to set them.

```yaml
- insert:
    - id: selection-tools
      name: '@local/dsh-selection-tools'
      config:
        voice: zh-CN-XiaoxiaoNeural   # default: chosen from the selection's script
        rate: '+0%'                   # e.g. '+20%' or '-10%'
        pitch: '+0Hz'
        volume: '+0%'
```

The default voice is `zh-CN-XiaoxiaoNeural` for text containing CJK characters and `en-US-EmmaMultilingualNeural` otherwise.

## Limitations

- Synthesis needs outbound network access to `speech.platform.bing.com`. Offline, the menu reports the failure inline instead of playing audio.
- The selected text (up to 1500 characters) is sent to that service for synthesis; nothing is written to disk, and the host keeps only a small in-memory cache of recent clips.
- The menu is a web-GUI feature. The Electron shell, which loads the interface from `file://`, cannot reach the host route and shows the browser's own menu.
- A selection longer than 1500 characters is refused rather than truncated; select less text.
